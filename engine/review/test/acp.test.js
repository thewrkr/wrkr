import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AcpAgent, extractJSON, schemaErrors } from '../src/model/acp.js';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-acp-agent.mjs');
const CLI = path.join(here, '..', 'bin', 'wrkr-review.js');
const fakeCmd = `"${process.execPath}" "${FAKE}"`;

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_API_KEY', 'WRKR_AGENT', 'WRKR_AI']) delete env[k];
  env.WRKR_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-'));
  return { ...env, ...extra };
}

function run(args, env, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const BASE = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs)):\n        s += xs[i]\n    return s\n' };
const HEAD = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs) - 1):\n        s += xs[i]\n    return s\n' };

test('extractJSON finds JSON in prose, fences and bare text', () => {
  assert.deepEqual(extractJSON('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJSON('Here you go:\n```json\n{"a":2}\n```\nThanks'), { a: 2 });
  assert.deepEqual(extractJSON('Result: {"a":{"b":3}} done'), { a: { b: 3 } });
  assert.equal(extractJSON('no json here'), null);
});

test('schemaErrors names what is wrong', () => {
  const s = { type: 'object', required: ['x', 'y'], properties: { x: { type: 'integer' }, y: { type: 'string', enum: ['a', 'b'] } } };
  assert.deepEqual(schemaErrors({ x: 1, y: 'a' }, s), []);
  assert.ok(schemaErrors({ x: 'no' }, s).some((e) => e.includes('$.x should be integer')));
  assert.ok(schemaErrors({ x: 1 }, s).some((e) => e.includes('$.y is missing')));
  assert.ok(schemaErrors({ x: 1, y: 'c' }, s).some((e) => e.includes('one of')));
});

test('ACP client: edits and commands are refused, reads stay inside the repo', async () => {
  const repo = makeRepo(BASE, HEAD);
  const logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-perm.jsonl`);
  fs.rmSync(logf, { force: true });
  process.env.FAKE_MODE = 'perm'; process.env.FAKE_LOG = logf;
  const a = new AcpAgent({ id: 'custom', label: 'Fake agent', cmd: [process.execPath, FAKE], env: {} }, { cwd: repo, timeoutMs: 20000 });
  try {
    const r = await a.prompt('Answer with exactly one JSON object. It must match this JSON Schema:\n{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}');
    assert.deepEqual(JSON.parse(r.text), { ok: false });
  } finally { a.close(); delete process.env.FAKE_MODE; delete process.env.FAKE_LOG; }
  const lines = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const p = lines.find((l) => l.edit);
  assert.equal(p.edit.optionId, 'no', 'edit permission is rejected');
  assert.equal(p.read.optionId, 'yes', 'read permission is allowed');
  assert.equal(p.inside, true, 'a file inside the repo can be read');
  assert.match(p.outside, /cannot be read: it is not there, or is not among the files git had/, 'a file outside the repo cannot be read');
});

test('yes only to a request that says it reads and names where, in the project: a folder beside it is outside, also behind a link', async () => {
  const repo = makeRepo(BASE, HEAD), beside = `${repo}-private`, logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-beside.jsonl`);
  fs.mkdirSync(beside); fs.writeFileSync(path.join(beside, 'x.txt'), 'private');
  fs.symlinkSync(beside, path.join(repo, 'link'), 'junction');
  fs.rmSync(logf, { force: true });
  const asked = [path.join(beside, 'x.txt'), 'link/x.txt', 'a.py'];
  const at = (...p) => ({ locations: p.map((x) => ({ path: x })) });
  const asks = [[{ kind: 'read', ...at('a.py') }, 'yes'], [{ kind: 'search', ...at(repo) }, 'yes'], [{ title: 'mcp__wrkr-graph__callers' }, 'yes'],
    [{ kind: 'read', ...at(asked[0]) }, 'no'], [{ kind: 'read', ...at('a.py', 'link/x.txt') }, 'no'], [{ kind: 'search', title: 'grep x' }, 'no'],
    [{ title: 'list, view and read', ...at('a.py') }, 'no'], [{ kind: 'execute', title: 'cat a.py', ...at('a.py') }, 'no'], [{ kind: 'execute', title: 'mcp__wrkr-graph__callers; whoami' }, 'no']];
  Object.assign(process.env, { FAKE_MODE: 'perm', FAKE_LOG: logf, FAKE_READ: asked.join('|'), FAKE_ASK: JSON.stringify(asks.map(([t]) => t)) });
  const a = new AcpAgent({ id: 'custom', label: 'Fake agent', cmd: [process.execPath, FAKE], env: {} }, { cwd: repo, timeoutMs: 20000 });
  try { await a.prompt('hello'); } finally { a.close(); for (const k of ['FAKE_MODE', 'FAKE_LOG', 'FAKE_READ', 'FAKE_ASK']) delete process.env[k]; fs.unlinkSync(path.join(repo, 'link')); fs.rmSync(beside, { recursive: true }); }
  const said = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(said.filter((l) => l.answer).map((l) => l.answer), asks.map(([, a]) => a));
  const got = said.filter((l) => 'got' in l).map((l) => l.got);
  assert.deepEqual(got.slice(0, 2), [null, null]);
  assert.match(got[2], /def total/);
});

test('review --agent runs the AI on the agent: findings, $0 cost, "paid by your plan"', () => {
  const repo = makeRepo(BASE, HEAD);
  const logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-ok.jsonl`);
  fs.rmSync(logf, { force: true });
  const env = cleanEnv({ WRKR_AGENT_CMD: fakeCmd, FAKE_MODE: 'ok', FAKE_FILE: 'a.py', FAKE_LINE: '3', FAKE_LOG: logf });
  const r = run(['--base', 'main', '--legacy-json'], env, repo);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.mode, 'llm');
  assert.equal(j.ai.mode, 'agent');
  assert.ok(j.findings.some((f) => f.file === 'a.py' && f.line === 3 && /Off-by-one/.test(f.title)), JSON.stringify(j.findings));
  assert.equal(j.cost.total_usd, 0);
  assert.ok(j.cost.calls.length >= 1 && j.cost.calls.every((c) => c.paid_by === 'your plan'));
  const log = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.some((l) => l.cwd && path.resolve(l.cwd) === fs.realpathSync(repo) || l.cwd && path.resolve(l.cwd).toLowerCase() === path.resolve(repo).toLowerCase()), 'the agent session runs in the repo');
  assert.ok(log.some((l) => l.prompt && l.prompt.includes('range(len(xs) - 1)')), 'the agent sees the change');
  const text = run(['--base', 'main'], env, repo);
  assert.match(text.err, /AI: Your agent on this computer \(your own plan pays; no API key\)/);
  assert.match(text.out, /AI: .*no API key/);
});

test('a bad answer gets one retry that names the problem', () => {
  const repo = makeRepo(BASE, HEAD);
  const logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-bad.jsonl`);
  fs.rmSync(logf, { force: true });
  const env = cleanEnv({ WRKR_AGENT_CMD: fakeCmd, FAKE_MODE: 'bad-once', FAKE_FILE: 'a.py', FAKE_LINE: '3', FAKE_LOG: logf });
  const r = run(['--base', 'main', '--legacy-json'], env, repo);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.ok(j.findings.some((f) => f.file === 'a.py'));
  assert.ok(j.cost.calls.some((c) => /not JSON/.test(c.problem || '')));
  const prompts = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.prompt);
  assert.ok(prompts.some((p) => p.prompt.includes('could not be used')), 'retry explains what was wrong');
});

test('an agent that is not signed in gives one plain instruction, not a stack trace', () => {
  const repo = makeRepo(BASE, HEAD);
  const env = cleanEnv({ WRKR_AGENT_CMD: fakeCmd, FAKE_MODE: 'auth' });
  const r = run(['--base', 'main'], env, repo);
  assert.equal(r.code, 2);
  assert.match(r.err, /not signed in: run `wrkr-review setup` and pick Sign in, then try again/);
  assert.doesNotMatch(r.err, /at .*\.js:\d+/);
});

test('setup --use saves the choice outside the repo; ai shows it in one line', () => {
  // a made-up Claude Code, signed in: the real one is not on every computer
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-bin-')), win = process.platform === 'win32';
  fs.writeFileSync(path.join(bin, 'in.mjs'), 'console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));');
  const start = `"${process.execPath}" "${path.join(bin, 'in.mjs')}"`;
  fs.writeFileSync(path.join(bin, win ? 'claude.cmd' : 'claude'), win ? `@${start}` : `#!/bin/sh\nexec ${start}\n`, { mode: 0o755 });
  const env = cleanEnv({});
  const name = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  env[name] = `${bin}${path.delimiter}${env[name]}`;
  const s = run(['setup', '--use', 'none'], env, os.tmpdir());
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /Who should run the AI/);
  assert.match(s.out, /Use my own API key/);
  assert.match(s.out, /Use thewrkr Cloud/);
  const saved = JSON.parse(fs.readFileSync(path.join(env.WRKR_CONFIG_DIR, 'settings.json'), 'utf8'));
  assert.deepEqual(saved.ai, { mode: 'none' });
  const g = run(['setup', '--use', 'claude'], env, os.tmpdir());
  assert.equal(g.code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.WRKR_CONFIG_DIR, 'settings.json'), 'utf8')).ai, { mode: 'agent', agent: 'claude' });
  const st = run(['ai'], env, os.tmpdir());
  assert.match(st.out, /^AI: Claude Code on this computer/);
});

test('MCP-style: with no AI at all, the context pack tells the calling agent to do the review', async () => {
  const { contextOnly } = await import('../src/core/agent.js');
  const repo = makeRepo(BASE, HEAD);
  const pack = await contextOnly({ repo, base: 'main' });
  assert.equal(pack.schema, 'wrkr.context/v1');
  assert.ok(pack.prompt.includes('range(len(xs) - 1)'));
  assert.ok(pack.output_schema.properties.findings);
  void execFileSync;
});
