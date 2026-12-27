// Claude calls with exact cost accounting. Every call records tokens (incl.
// cache reads/writes) and dollars, so each review reports what it cost.
import { allows, agentAllowed, requireAllowed } from './ai-policy.js';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import Anthropic from '@anthropic-ai/sdk';
import { AcpAgent, extractJSON, schemaErrors } from './acp.js';
import { agentChoice, KNOWN, loginCommand, showCmd } from './agents.js';

// $ per million tokens. cache_write = 5-minute cache write (1.25x input).
// Haiku 5.5 cache rates are not in our price sheet; 0.1x / 1.25x input assumed.
export const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  'claude-opus-4-5': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  'claude-opus-4-5-20251101': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
};

export const DEFAULT_MODELS = {
  deep: process.env.WRKR_DEEP_MODEL || 'claude-opus-5-5',
  triage: process.env.WRKR_TRIAGE_MODEL || 'claude-haiku-5-5',
  check: process.env.WRKR_CHECK_MODEL || 'claude-opus-5-5',
};

export function costOf(model, u) {
  const p = PRICES[model] || PRICES['claude-opus-5-5'];
  return ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output
    + (u.cache_read_input_tokens || 0) * p.cache_read + (u.cache_creation_input_tokens || 0) * p.cache_write) / 1e6;
}

export class Ledger {
  constructor() { this.calls = []; }
  add(entry) {
    this.calls.push(entry);
    const log = process.env.WRKR_SPEND_LOG;
    if (log) { try { fs.appendFileSync(log, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n'); } catch { /* best effort */ } }
  }
  get total() { return this.calls.reduce((s, c) => s + c.usd, 0); }
  summary() {
    const t = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    for (const c of this.calls) { t.input += c.input; t.output += c.output; t.cache_read += c.cache_read; t.cache_write += c.cache_write; }
    return { total_usd: round(this.total), tokens: t, calls: this.calls.map((c) => ({ ...c, usd: round(c.usd) })) };
  }
}

function round(x) { return Math.round(x * 1e5) / 1e5; }

let client = null;
/** Forget the cached client (the library calls this when it changes the key or endpoint). */
export function resetClient() { client = null; }
/** Calls go to this address, with its own key (WRKR_AI_KEY), until resetClient. */
export function useEndpoint(url) { client = new Anthropic({ baseURL: url, apiKey: process.env.WRKR_AI_KEY || 'none', maxRetries: 4, timeout: 15 * 60 * 1000 }); }
export function getClient() {
  // Never a key or endpoint the AI policy rules out, whatever path got here.
  requireAllowed(process.env.ANTHROPIC_BASE_URL ? 'endpoint' : 'key');
  if (!client) client = new Anthropic({ maxRetries: 4, timeout: 15 * 60 * 1000 });
  return client;
}

export function hasKey() {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) && allows(process.env.ANTHROPIC_BASE_URL ? 'endpoint' : 'key');
}

// ---- Who runs the AI: your own coding agent (ACP), your own key, or nobody.
// An agent named with --agent / WRKR_AGENT / WRKR_AGENT_CMD wins over a key,
// because the user asked for it by name.
export function agentMode() {
  const id = process.env.WRKR_AGENT || (process.env.WRKR_AGENT_CMD ? 'custom' : null);
  return !!id && agentAllowed(id);
}
export function hasAI() { return agentMode() || hasKey(); }

/** One line for people: what will run the AI for this review. */
export function aiSource() {
  if (agentMode()) { const c = agentChoice(); return { mode: 'agent', id: c.id, label: c.label, text: `${c.id === 'custom' ? 'Your agent' : c.label} on this computer (your own plan pays; no API key)` }; }
  if (hasKey()) return { mode: 'key', text: 'your Anthropic API key' };
  return { mode: 'none', text: 'no AI: static checks only (add --agent claude, or set ANTHROPIC_API_KEY or WRKR_API_KEY)' };
}

// One agent process per repository, so reviews of different repos can run at
// the same time. The repo of the review in progress travels with its async work.
const agentRepo = new AsyncLocalStorage();
const agents = new Map();
/** The repository the agent works in (it may read files there, nothing else). */
export function setAgentCwd(dir) { if (dir) agentRepo.enterWith(path.resolve(dir)); }
export function closeAgent() { for (const a of agents.values()) a.close(); agents.clear(); }
function theAgent() {
  const cwd = agentRepo.getStore() || process.cwd();
  requireAllowed('agent', process.env.WRKR_AGENT || (process.env.WRKR_AGENT_CMD ? 'custom' : null));
  if (!agents.has(cwd)) agents.set(cwd, new AcpAgent(agentChoice(), { cwd, timeoutMs: Number(process.env.WRKR_AGENT_TIMEOUT_MS) || 15 * 60 * 1000 }));
  return agents.get(cwd);
}

function asText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : '')).join('\n\n');
  return '';
}

/**
 * The same structured call, run on the user's own agent over ACP. The agent
 * gets the whole conversation as one prompt and must answer with JSON that
 * matches the schema; a bad answer gets one retry that names what was wrong.
 * Cost is 0 to us and recorded as "paid by your plan".
 */
export async function agentJSON({ ledger, stage, system, messages, schema, session }) {
  const a = theAgent();
  const answerRule = ['Answer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:', JSON.stringify(schema)].join('\n');
  // A kept session (one per review unit): the first turn opens it with the graph
  // tools; later turns send only what is new, and the agent keeps the context.
  const continuing = session?.id && session.sent > 0 && messages.length > session.sent;
  let base;
  if (continuing) {
    const fresh = messages.slice(session.sent).filter((m) => m.role === 'user').map((m) => asText(m.content)).join('\n\n');
    base = `${fresh}\n\n${answerRule}`;
  } else {
    const convo = messages.map((m, i) => (messages.length === 1 ? asText(m.content)
      : `### ${m.role === 'assistant' ? 'YOUR EARLIER ANSWER' : i === 0 ? 'TASK' : 'FOLLOW-UP'}\n${asText(m.content)}`)).join('\n\n');
    const tools = session?.mcp ? 'You may read files in the repository and call the wrkr-graph tools (find_symbol, callers, callees, blast_radius, tests_for, read_file); do not edit files or run commands.' : 'Everything you need is below; do not edit files or run commands.';
    base = [`You are running as a code reviewer for thewrkr. ${tools}`, '', ...system, '', convo, '', answerRule].join('\n');
  }
  let prompt = base;
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    let r;
    try {
      if (session) {
        if (!session.id) { session.id = await a.newSession({ mcpServers: session.mcp ? [session.mcp] : [], model: session.model });  session.agent = a; }
        r = await a.promptIn(session.id, prompt);
      } else r = await a.prompt(prompt);
    } catch (e) {
      const msg = friendlyAgentError(a, e);
      ledger.add({ stage, model: `agent:${a.choice.id}`, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0, paid_by: 'your plan', ms: Date.now() - t0, error: msg });
      throw Object.assign(new Error(msg), { agentFailed: true });
    }
    const json = extractJSON(r.text);
    const errs = json ? schemaErrors(json, schema) : ['the answer was not JSON'];
    ledger.add({ stage, model: `agent:${a.choice.id}`, input: r.usage?.inputTokens || 0, output: r.usage?.outputTokens || 0, cache_read: 0, cache_write: 0, usd: 0, paid_by: 'your plan', ms: r.ms, stop: r.stopReason, ...(r.model ? { agent_model: r.model } : {}), ...(r.tools ? { tool_calls: r.tools } : {}), ...(errs.length ? { problem: errs.slice(0, 3).join('; ') } : {}) });
    if (!errs.length) { if (session) session.sent = messages.length + 1; return { json, assistant: [{ type: 'text', text: JSON.stringify(json) }] }; }
    if (json === null && looksLikeAgentRefusal(r.text)) throw Object.assign(new Error(`${a.choice.label} said: ${r.text.trim().slice(0, 300)}`), { agentFailed: true });
    const again = `Your previous answer could not be used: ${errs.slice(0, 5).join('; ')}. Answer again with only the JSON object.`;
    prompt = session ? `${again}\n\n${answerRule}` : `${base}\n\n${again}`;
  }
  return { json: null, assistant: [] };
}

function looksLikeAgentRefusal(t) { return /not authori[sz]ed|log ?in|sign ?in|authenticat|quota|rate limit|subscription/i.test(t || ''); }

export function friendlyAgentError(a, e) {
  const m = String(e?.message || e);
  const label = a.choice.label;
  if (/auth/i.test(m)) {
    const k = KNOWN[a.choice.id];
    const cmd = k ? loginCommand({ id: a.choice.id, where: k.find() }) : null;
    return `${label} is installed but not signed in: run \`wrkr-review setup\` and pick Sign in${cmd ? ` (or run \`${showCmd(cmd)}\`)` : ''}, then try again.`;
  }
  if (/ENOENT|not recognized|not found/i.test(m)) return `${label} could not be started. Is it installed? (${m.slice(0, 160)})`;
  return `${label}: ${m.slice(0, 300)}`;
}

/**
 * One structured call. `system` is an array of text blocks; the last stable
 * block gets a cache breakpoint so repeated units in a PR reuse it.
 */
export async function callJSON({ ledger, stage, model, system, user, schema, effort = 'medium', maxTokens = 32000 }) {
  if (agentMode()) return agentJSON({ ledger, stage, system, messages: [{ role: 'user', content: user }], schema });
  const c = getClient();
  const sys = system.map((text, i) => ({ type: 'text', text, ...(i === system.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }));
  const params = {
    model,
    max_tokens: maxTokens,
    system: sys,
    messages: [{ role: 'user', content: user }],
    output_config: { effort, format: { type: 'json_schema', schema } },
  };
  // Haiku 5.5 does not take server-side fallbacks; the Opus/Sonnet 5.5 line does.
  const useFallback = /^claude-(opus|sonnet)-5-5/.test(model) && process.env.WRKR_NO_FALLBACK !== '1';
  const t0 = Date.now();
  let msg;
  if (useFallback) {
    msg = await c.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }).finalMessage();
  } else {
    msg = await c.messages.stream(params).finalMessage();
  }
  const u = msg.usage || {};
  const servedBy = msg.model || model;
  const usd = costOf(servedBy, u);
  ledger.add({ stage, model: servedBy, input: u.input_tokens || 0, output: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, usd, ms: Date.now() - t0, stop: msg.stop_reason });
  if (msg.stop_reason === 'refusal') return { json: null, refused: true };
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return { json: JSON.parse(text) }; } catch { return { json: null, raw: text }; }
}
