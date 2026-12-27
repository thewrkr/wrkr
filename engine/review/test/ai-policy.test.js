// ai.allow / ai.agents: the review never uses an AI source the policy rules out, and never falls
// back to one on its own. The wrkr CLI passes the rules as WRKR_AI_ALLOW / WRKR_AI_AGENTS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRepo } from './helpers.js';
import { aiPolicy, allows, agentAllowed, allowedText, applyAiPolicy, requireAllowed, PolicyError } from '../src/model/ai-policy.js';
import { hasKey, agentMode, hasAI, getClient } from '../src/model/llm.js';
import { review } from '../src/core/library.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'bin', 'wrkr-review.js');
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' });

const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_BASE_URL', 'WRKR_AI_URL', 'WRKR_AGENT', 'WRKR_AGENT_CMD', 'WRKR_AI', 'WRKR_AI_ALLOW', 'WRKR_AI_AGENTS', 'WRKR_API_KEY'];
function withEnv(env, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('no policy set: everything is allowed, as before', () => {
  withEnv({ ANTHROPIC_API_KEY: 'sk-x', WRKR_AGENT: 'claude' }, () => {
    assert.deepEqual(aiPolicy(), { sources: null, agents: null });
    assert.ok(allows('key') && allows('agent') && allows('credits') && agentAllowed('codex'));
    assert.equal(allowedText(), 'any AI source');
    assert.ok(hasKey() && agentMode() && hasAI());
  });
});

test('agent-only: a key in the environment is not a key; asking for one by name is an error naming what is allowed', () => {
  withEnv({ WRKR_AI_ALLOW: 'agent', ANTHROPIC_API_KEY: 'sk-x', WRKR_API_KEY: 'k' }, () => {
    assert.equal(hasKey(), false);
    assert.throws(() => getClient(), (e) => e instanceof PolicyError && e.exitCode === 2 && e.message === 'The AI policy for this repository does not allow your own API key. Allowed: your coding agent, or no AI.');
    assert.throws(() => requireAllowed('credits'), /does not allow the wrkr Cloud credits/);
    const env = { WRKR_AI_ALLOW: 'agent', ANTHROPIC_API_KEY: 'sk-x', OPENAI_API_KEY: 'sk-y', WRKR_AI_URL: 'https://x.test/v1' };
    applyAiPolicy(env);
    assert.deepEqual(env, { WRKR_AI_ALLOW: 'agent' }, 'auto: what is ruled out is taken out of the environment');
  });
});

test('ai.agents: only the listed agents run; another one is refused, in the environment and by name', () => {
  withEnv({ WRKR_AI_ALLOW: 'agent', WRKR_AI_AGENTS: 'claude,codex' }, () => {
    assert.ok(agentAllowed('claude') && agentAllowed('codex'));
    assert.equal(agentAllowed('gemini'), false);
    assert.equal(allowedText(), 'your coding agent (claude, codex), or no AI');
    process.env.WRKR_AGENT = 'gemini';
    assert.equal(agentMode(), false, 'auto never picks an agent the list leaves out');
    assert.throws(() => applyAiPolicy({ ...process.env, WRKR_AI: 'agent' }), /does not allow the agent gemini\. Allowed: your coding agent \(claude, codex\), or no AI\./);
    // A custom ACP command is the agent "custom": not in a list of names.
    delete process.env.WRKR_AGENT; process.env.WRKR_AGENT_CMD = 'my-agent --acp';
    assert.equal(agentMode(), false);
  });
});

test('the CLI named a source (WRKR_AI): it must be allowed, and only it stays', () => {
  const env = { WRKR_AI: 'endpoint', WRKR_AI_URL: 'https://llm.acme.internal/v1', ANTHROPIC_API_KEY: 'sk-secret', WRKR_AGENT: 'claude', WRKR_AI_ALLOW: 'endpoint' };
  applyAiPolicy(env);
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://llm.acme.internal/v1');
  assert.equal(env.WRKR_AGENT, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, 'none');
  const own = { WRKR_AI: 'endpoint', WRKR_AI_URL: 'https://llm.acme.internal/v1', WRKR_AI_KEY: 'k-acme', ANTHROPIC_API_KEY: 'sk-secret', ANTHROPIC_AUTH_TOKEN: 't-secret', OPENAI_API_KEY: 'sk-other' };
  applyAiPolicy(own);
  assert.deepEqual([own.ANTHROPIC_API_KEY, own.ANTHROPIC_AUTH_TOKEN, own.OPENAI_API_KEY], ['k-acme', undefined, undefined], 'keys allowed or not: an endpoint gets its own key');
  assert.throws(() => applyAiPolicy({ WRKR_AI: 'key', WRKR_AI_ALLOW: 'endpoint', ANTHROPIC_API_KEY: 'sk' }), /does not allow your own API key/);
  assert.throws(() => applyAiPolicy({ WRKR_AI: 'cloud', WRKR_AI_ALLOW: 'agent' }), /does not allow the wrkr Cloud credits/);
  const none = { WRKR_AI: 'none', ANTHROPIC_API_KEY: 'sk', WRKR_AGENT: 'claude', WRKR_AI_ALLOW: 'agent' };
  applyAiPolicy(none);
  assert.deepEqual(none, { WRKR_AI: 'none', WRKR_AI_ALLOW: 'agent' }, 'no AI is always allowed and takes everything out');
});

test('library: an allowed list on top of auto never falls back to a key it rules out (no network)', async () => {
  const repo = makeRepo({ 'm.py': 'def a():\n    return 1\n' }, { 'm.py': 'from m2 import nothing_here\n\ndef a():\n    return 2\n', 'm2.py': 'X = 1\n' });
  const diff = g(repo, 'diff', 'main', 'feature');
  await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-not-a-real-key', WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')) }, async () => {
    const r = await review({ diff, allow: ['agent'] });
    assert.equal(r.ai.source, 'none', 'the key is there but not allowed: static checks only');
    assert.equal(r.cost.usd, 0);
    await assert.rejects(review({ diff, ai: 'key', allow: ['agent'] }), /does not allow your own API key\. Allowed: your coding agent, or no AI\./);
    await assert.rejects(review({ diff, ai: 'agent:codex', allow: ['agent'], agents: ['claude'] }), /does not allow the agent codex/);
    assert.equal(process.env.WRKR_AI_ALLOW, undefined, 'the library puts the environment back');
  });
});

function cli(args, env) {
  const base = {};
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) if (process.env[k]) base[k] = process.env[k];
  const repo = makeRepo({ 'm.py': 'def a():\n    return 1\n' }, { 'm.py': 'def a():\n    return 2\n' });
  g(repo, 'checkout', '-q', 'feature');
  return spawnSync(process.execPath, [CLI, ...args, '--base', 'main', '--json'], { cwd: repo, encoding: 'utf8', env: { ...base, WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')), ...env }, timeout: 120000 });
}

test('wrkr-review CLI: --agent outside the policy and WRKR_AI=key outside it are exit 2; the policy rules out a saved key', () => {
  const a = cli(['--agent', 'claude'], { WRKR_AI_ALLOW: 'key' });
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.match(a.stderr, /does not allow your coding agent\. Allowed: your own API key, or no AI\./);
  const b = cli([], { WRKR_AI: 'key', WRKR_AI_ALLOW: 'agent', ANTHROPIC_API_KEY: 'sk-ant-not-real' });
  assert.equal(b.status, 2, b.stdout + b.stderr);
  assert.match(b.stderr, /does not allow your own API key/);
  const c = cli(['--cloud'], { WRKR_AI_ALLOW: 'agent' });
  assert.equal(c.status, 2, c.stdout + c.stderr);
  assert.match(c.stderr, /does not allow the wrkr Cloud credits/);
  // Auto with only a disallowed key in the environment: runs, with no AI and no network.
  const d = cli([], { WRKR_AI_ALLOW: 'agent', ANTHROPIC_API_KEY: 'sk-ant-not-real', WRKR_API_KEY: 'k' });
  assert.equal(d.status, 0, d.stdout + d.stderr);
  assert.equal(JSON.parse(d.stdout).ai.source, 'none');
});
