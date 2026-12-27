#!/usr/bin/env node
// A tiny ACP agent for tests. Speaks JSON-RPC over stdio like Claude Code's or
// Gemini's ACP mode. Behaviour by FAKE_MODE:
//   ok        answer every prompt with valid JSON (one finding on FAKE_FILE:FAKE_LINE when asked for findings)
//   bad-once  first answer is prose, then valid JSON (tests the retry)
//   auth      every prompt fails with "Authentication required"
//   perm      before answering, ask permission to edit a file and to read one; log the outcomes
//   signin-acp       offers an agent-managed auth method; `authenticate` signs in
//   signin-terminal  offers a terminal auth method; running this file with --login signs in
//   policy           answers every prompt with an organization-policy refusal
// With FAKE_SIGNED=<file>, session/new needs that file to exist (the agent's own sign-in).
// Every prompt and permission outcome is appended to FAKE_LOG as JSON lines.
import fs from 'node:fs';

const SIGNED = process.env.FAKE_SIGNED;
if (process.argv.includes('--login')) { fs.writeFileSync(SIGNED, 'yes'); process.exit(0); }
const mode = process.env.FAKE_MODE || 'ok';
const log = (o) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n'); };
let n = 0; let answered = 0; const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const ask = (method, params) => new Promise((resolve) => { const id = `a${++n}`; waiting.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });

function sample(s) {
  if (!s) return null;
  if (s.anyOf) return sample(s.anyOf.find((x) => x.type !== 'null') || s.anyOf[0]);
  if (s.enum) return s.enum[0];
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : s.type;
  if (t === 'object') { const o = {}; for (const k of s.required || []) o[k] = sample(s.properties?.[k]); return o; }
  if (t === 'array') return [];
  if (t === 'string') return 'ok';
  if (t === 'integer' || t === 'number') return 1;
  if (t === 'boolean') return false;
  return null;
}

function answerFor(prompt) {
  const m = prompt.match(/It must match this JSON Schema:\n(\{.*\})/);
  const schema = m ? JSON.parse(m[1]) : { type: 'object' };
  const out = sample(schema);
  if (schema.properties?.findings && process.env.FAKE_FILE) {
    const item = sample(schema.properties.findings.items);
    Object.assign(item, { file: process.env.FAKE_FILE, line: Number(process.env.FAKE_LINE || 1), end_line: null, severity: 'high', category: 'bug', title: 'Off-by-one in the loop', why: 'The loop stops one item early.', scenario: 'A list of 3 items only handles 2.', confidence: 0.9, fix: null, evidence: [`${process.env.FAKE_FILE}:${process.env.FAKE_LINE || 1}`], verdict: 'new' });
    out.findings = [item]; out.summary = 'Changes the loop.';
  }
  if (schema.properties?.text) out.text = 'Plain explanation from the fake agent.';
  // FAKE_CRAFT=line: the craft turn answers one good suggestion at that line, plus two that must be filtered out
  if (schema.properties?.suggestions && process.env.FAKE_CRAFT) {
    const line = Number(process.env.FAKE_CRAFT);
    out.suggestions = [
      { kind: 'duplication', file: 'a.py', line, title: 'Re-implements money() from b.py', why: 'b.py already formats amounts the same way.', evidence: ['b.py:1'], rewrite: 'from b import money', confidence: 0.9 },
      { kind: 'naming', file: 'a.py', line, title: 'Vague name', why: 'Unclear.', evidence: [], rewrite: 'def fmt_amount(x):', confidence: 0.95 },
      { kind: 'dead-code', file: 'a.py', line: line + 1, title: 'Maybe unused', why: 'Might not run.', evidence: ['a.py:8'], rewrite: '', confidence: 0.4 },
    ];
  }
  return JSON.stringify(out);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && !m.method) { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m); continue; }
    handle(m).catch((e) => send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e) } }));
  }
});

async function handle(m) {
  if (m.method === 'initialize') {
    const authMethods = mode === 'signin-acp' ? [{ id: 'fake-login', name: 'Log in with Fake', description: 'Opens the browser' }]
      : mode === 'signin-terminal' ? [{ id: 'fake-terminal', name: 'Log in in a terminal', type: 'terminal', args: ['--login'] }]
      // Copilot CLI's shape: no type, the command in _meta["terminal-auth"]
      : mode === 'signin-meta' ? [{ id: 'fake-meta', name: 'Log in with Fake CLI', _meta: { 'terminal-auth': { command: process.execPath, args: [process.argv[1], '--login'], label: 'Fake Login' } } }] : [];
    log({ init: m.params.clientCapabilities });
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods } });
  }
  if (m.method === 'authenticate') {
    log({ authenticate: m.params.methodId });
    if (SIGNED) fs.writeFileSync(SIGNED, 'yes'); // the agent keeps its own sign-in; the client never sees it
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/new') {
    if (SIGNED && !fs.existsSync(SIGNED)) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    log({ cwd: m.params.cwd, startedIn: process.cwd(), options: m.params._meta?.claudeCode?.options });
    // FAKE_MODES: like Claude Code's adapter, which may start in the mode the user's settings name
    const modes = process.env.FAKE_MODES ? { modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Manual' }] } } : {};
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: `s${++n}`, ...modes } });
  }
  if (m.method === 'session/set_mode') { log({ mode: m.params.modeId }); return send({ jsonrpc: '2.0', id: m.id, result: {} }); }
  if (m.method === 'session/prompt') {
    const text = m.params.prompt.map((p) => p.text).join('');
    log({ prompt: text.slice(0, 200000) });
    if (mode === 'auth') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    if (mode === 'perm') {
      const edit = await ask('session/request_permission', { sessionId: m.params.sessionId, toolCall: { toolCallId: 't1', title: 'Edit a.py', kind: 'edit' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
      for (const toolCall of JSON.parse(process.env.FAKE_ASK ?? '[]')) log({ asked: toolCall, answer: (await ask('session/request_permission', { sessionId: m.params.sessionId, toolCall: { toolCallId: 't0', ...toolCall }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] })).result.outcome.optionId });
      const read = await ask('session/request_permission', { sessionId: m.params.sessionId, toolCall: { toolCallId: 't2', title: 'Read a.py', kind: 'read', locations: [{ path: 'a.py' }] }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
      const inside = await ask('fs/read_text_file', { sessionId: m.params.sessionId, path: 'a.py' });
      const outside = await ask('fs/read_text_file', { sessionId: m.params.sessionId, path: '../../../../etc/passwd' });
      for (const path of (process.env.FAKE_READ ?? '').split('|').filter(Boolean)) log({ asked: path, got: (await ask('fs/read_text_file', { sessionId: m.params.sessionId, path })).result?.content ?? null });
      log({ edit: edit.result?.outcome, read: read.result?.outcome, inside: !!inside.result, outside: outside.error?.message || 'allowed' });
    }
    const body = mode === 'policy' ? 'Error: You are not authorized to use this feature, it requires an enterprise or organization policy to be enabled.'
      : /exactly the word OK/.test(text) ? 'OK'
      : mode === 'bad-once' && answered++ === 0 ? 'Sure! Here is my review in prose.' : answerFor(text);
    // stream it in two chunks, like a real agent
    const half = Math.floor(body.length / 2);
    for (const part of [body.slice(0, half), body.slice(half)]) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } } } });
    return send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `no ${m.method}` } });
}
