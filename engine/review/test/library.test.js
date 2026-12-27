// Row 4.1 of the launch plan: require('@thewrkr/review').review({ diff, ai }) returns a valid
// wrkr.report/v1; the CLI's --json prints the same envelope; --agent runs end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(here, '..');
const CLI = path.join(PKG, 'bin', 'wrkr-review.js');
const FAKE = path.join(here, 'fake-acp-agent.mjs');
const require = createRequire(import.meta.url);
const lib = require('@thewrkr/review'); // the package by name (self-reference through "exports"), loaded with require()

const BASE = { 'm.py': 'def a():\n    return 1\n' };
const HEAD = { 'm.py': 'from os import path\nfrom m2 import nothing_here\n\ndef a():\n    return 2\n', 'm2.py': 'X = 1\n' };
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' });

function diffOf(repo) { return g(repo, 'diff', 'main', 'feature'); }

function noAiEnv() {
  const saved = {};
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_API_KEY', 'WRKR_AGENT', 'WRKR_AGENT_CMD', 'WRKR_AI']) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.WRKR_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-'));
  return () => { for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v; };
}

test('require() loads the package and review({ diff }) returns a valid wrkr.report/v1', async () => {
  const restore = noAiEnv();
  try {
    assert.equal(typeof lib.review, 'function');
    const diff = diffOf(makeRepo(BASE, HEAD));
    const r = await lib.review({ diff, ai: 'none' });
    assert.deepEqual(lib.validateReport(r), []);
    assert.equal(r.schema, 'wrkr.report/v1');
    assert.equal(r.check, 'review');
    assert.equal(r.ai.source, 'none');
    assert.equal(r.cost.usd, 0);
    const f = r.findings.find((x) => /nothing_here/.test(x.title));
    assert.ok(f, JSON.stringify(r.findings));
    assert.equal(f.file, 'm.py');
    assert.match(f.id, /^review:/);
    assert.equal(r.summary.findings, r.findings.length);
    assert.equal(r.target.path, null, 'a diff-only review names no folder');
  } finally { restore(); }
});

test('review({ diff, root }) sees the whole repository and never touches its working tree', async () => {
  const restore = noAiEnv();
  try {
    const repo = makeRepo(BASE, HEAD);
    const diff = diffOf(repo);
    g(repo, 'checkout', '-q', 'main');
    const before = { head: g(repo, 'rev-parse', 'HEAD'), status: g(repo, 'status', '--porcelain'), branches: g(repo, 'branch', '--list') };
    const r = await lib.review({ diff, root: repo, ai: 'none' });
    assert.deepEqual(lib.validateReport(r), []);
    assert.ok(r.findings.some((x) => /nothing_here/.test(x.title)));
    assert.equal(r.target.base, before.head.trim());
    assert.deepEqual({ head: g(repo, 'rev-parse', 'HEAD'), status: g(repo, 'status', '--porcelain'), branches: g(repo, 'branch', '--list') }, before);
    await assert.rejects(lib.review({ diff: diff.replace(/def a\(\)/g, 'def zzz()'), root: repo, ai: 'none' }), /does not apply to HEAD/);
  } finally { restore(); }
});

test('review({ root, base }) reviews the branch, as the CLI does', async () => {
  const restore = noAiEnv();
  try {
    const repo = makeRepo(BASE, HEAD);
    const r = await lib.review({ root: repo, base: 'main', ai: 'none' });
    assert.deepEqual(lib.validateReport(r), []);
    assert.ok(r.findings.some((x) => /nothing_here/.test(x.title)));
    const raw = await lib.review({ root: repo, base: 'main', ai: 'none', format: 'raw' });
    assert.equal(raw.schema, 'wrkr-review/1');
  } finally { restore(); }
});

test('ai option: agent, key, endpoint, none; credits and nonsense are refused in plain words', () => {
  assert.deepEqual(lib.aiEnv('agent:claude'), { env: { WRKR_AGENT: 'claude' } });
  assert.deepEqual(lib.aiEnv({ agent: 'codex' }), { env: { WRKR_AGENT: 'codex' } });
  assert.equal(lib.aiEnv({ key: 'k' }).env.ANTHROPIC_API_KEY, 'k');
  assert.equal(lib.aiEnv('endpoint:http://x/v1').env.ANTHROPIC_BASE_URL, 'http://x/v1');
  process.env.ANTHROPIC_API_KEY = 'made-up';
  try { for (const ai of ['endpoint:http://x/v1', { endpoint: 'http://x/v1' }]) assert.equal(lib.aiEnv(ai).env.ANTHROPIC_API_KEY, 'none', "an address of one's own does not get Anthropic's key"); } finally { delete process.env.ANTHROPIC_API_KEY; }
  assert.equal(lib.aiEnv('none').noLlm, true);
  assert.equal(lib.aiEnv('auto'), null);
  assert.throws(() => lib.aiEnv('credits'), /Cloud/);
  assert.throws(() => lib.aiEnv('magic'), /unknown/);
});

test('review({ diff, ai: { agentCmd } }) runs the AI on an ACP agent end to end: finding, $0, your plan pays', async () => {
  const restore = noAiEnv();
  const BASE2 = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs)):\n        s += xs[i]\n    return s\n' };
  const HEAD2 = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs) - 1):\n        s += xs[i]\n    return s\n' };
  Object.assign(process.env, { FAKE_MODE: 'ok', FAKE_FILE: 'a.py', FAKE_LINE: '3' });
  try {
    const diff = diffOf(makeRepo(BASE2, HEAD2));
    const r = await lib.review({ diff, ai: { agentCmd: `"${process.execPath}" "${FAKE}"` } });
    assert.deepEqual(lib.validateReport(r), []);
    assert.equal(r.ai.source, 'agent');
    assert.equal(r.cost.usd, 0);
    assert.equal(r.cost.paid_by, 'your plan');
    assert.ok(r.findings.some((f) => f.file === 'a.py' && f.line === 3 && /Off-by-one/.test(f.title)), JSON.stringify(r.findings));
    assert.equal(process.env.WRKR_AGENT_CMD, undefined, 'the caller\'s environment is restored');
  } finally { for (const k of ['FAKE_MODE', 'FAKE_FILE', 'FAKE_LINE']) delete process.env[k]; restore(); }
});

test('CLI --json prints wrkr.report/v1 (the wrkr CLI contract: --json --path --base)', () => {
  const repo = makeRepo(BASE, HEAD);
  const env = { ...process.env, WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')) };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_API_KEY', 'WRKR_AGENT', 'WRKR_AGENT_CMD', 'WRKR_AI']) delete env[k];
  const r = spawnSync(process.execPath, [CLI, '--json', '--path', repo, '--base', 'main', '--no-llm'], { cwd: os.tmpdir(), env, encoding: 'utf8', input: '' });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(lib.validateReport(j), []);
  assert.ok(j.findings.some((f) => /nothing_here/.test(f.title) && f.id && f.severity));
  assert.equal(j.target.base.length >= 7, true);
});

test('the validator refuses what is not a report, with reasons', () => {
  assert.ok(lib.validateReport({}).some((e) => /schema is missing/.test(e)));
  const bad = { schema: 'wrkr.report/v1', check: 'review', tool: { name: 'x', version: '1' }, target: {}, created_at: 'now', summary: { findings: 1, bySeverity: { huge: 1 } }, findings: [{ id: 'nope', severity: 'bad', title: '' }] };
  const errs = lib.validateReport(bad);
  for (const re of [/huge/, /findings\[0\]\.id/, /findings\[0\]\.severity/, /findings\[0\]\.title/]) assert.ok(errs.some((e) => re.test(e)), `${re} in ${errs.join('; ')}`);
});

test('one schema: the package copy equals the repository schema; report.js equals the security package copy', () => {
  const read = (p) => fs.readFileSync(path.join(PKG, p), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(read('schema/wrkr-report-v1.json'), read('../config/schema/wrkr-report-v1.json'));
  const sec = path.join(PKG, '../security');
  if (fs.existsSync(sec)) {
    assert.equal(read('../security/schema/wrkr-report-v1.json'), read('../config/schema/wrkr-report-v1.json'));
    assert.equal(read('../security/lib/report.mjs'), read('src/report.js'));
  }
});

// Real Claude Code over ACP (`--agent claude`): runs only when asked, because it needs a signed-in
// Claude Code on this machine and spends from that plan. WRKR_E2E_CLAUDE=1 npm test
test('--agent claude reviews a real change end to end', { skip: !process.env.WRKR_E2E_CLAUDE && 'set WRKR_E2E_CLAUDE=1 (needs a signed-in Claude Code)' }, async () => {
  const BASE2 = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs)):\n        s += xs[i]\n    return s\n' };
  const HEAD2 = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs) - 1):\n        s += xs[i]\n    return s\n' };
  const r = await lib.review({ diff: diffOf(makeRepo(BASE2, HEAD2)), ai: 'agent:claude' });
  assert.deepEqual(lib.validateReport(r), []);
  assert.equal(r.ai.source, 'agent');
  assert.ok(r.findings.some((f) => f.file === 'a.py'), JSON.stringify(r.findings, null, 1));
});
