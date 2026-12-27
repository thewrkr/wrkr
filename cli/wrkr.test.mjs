// Rows 5.1, 5.3, 5.4, 5.5 (docs/flows.md section 5) as tests of the real `wrkr` command against a
// fake wrkr Cloud on 127.0.0.1 (device login, policy, uploads). No AI is spent: --ai none.
//   node --test cli/wrkr.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, COMMANDS } from './wrkr.js';
import { makeRun, saveRun, listRuns } from './runs.js';
import { validateReport } from '#config/report.js';

const CLI = fileURLToPath(new URL('./wrkr.js', import.meta.url));
const tmp = (p = 'wrkr-cli-') => mkdtempSync(join(tmpdir(), p));

// Only node and git on PATH: no wrkr-review, no wrkr-security, nothing else.
const gitDir = (() => { const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }); return dirname(r.stdout.split(/\r?\n/)[0].trim()); })();
const BARE_PATH = [dirname(process.execPath), gitDir].join(process.platform === 'win32' ? ';' : ':');

function cleanEnv(extra = {}) {
  const e = {};
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT']) if (process.env[k]) e[k] = process.env[k];
  return { ...e, PATH: BARE_PATH, Path: BARE_PATH, WRKR_NO_REGISTRY: '1', WRKR_TOKEN_STORE: 'file', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', WRKR_API_KEY: '', WRKR_AI_URL: '', ...extra };
}

function wrkr(args, { cwd, env, bin = CLI, timeout = 120000 } = {}) {
  return new Promise((ok) => execFile(process.execPath, [bin, ...args], { cwd, env, timeout, windowsHide: true, maxBuffer: 32 << 20 }, (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

function gitRepo() {
  const d = tmp('wrkr-repo-');
  const g = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.test'); g('config', 'user.name', 't');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  g('add', '.'); g('commit', '-qm', 'one');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n\nexport function query(db, name) {\n  return db.run(`select * from users where name = \'${name}\'`);\n}\n');
  return d;
}

// A fake wrkr Cloud: device login, policy, uploads (deduplicated by Idempotency-Key).
function fakeCloud({ policy = null } = {}) {
  const st = { uploads: new Map(), polls: 0, policy, requests: [] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      st.requests.push(`${req.method} ${req.url}`);
      const auth = req.headers.authorization;
      if (req.url === '/v1/device/code') return send(200, { device_code: 'dc-1', user_code: 'WRKR-1234', verification_uri: 'http://127.0.0.1/device', verification_uri_complete: 'http://127.0.0.1/device?code=WRKR-1234', interval: 1, expires_in: 60 });
      if (req.url === '/v1/device/token') return ++st.polls < 2 ? send(400, { error: 'authorization_pending' }) : send(200, { access_token: 'tok-acme', org: { id: 'o1', name: 'Acme' }, user: { email: 'dev@acme.test' } });
      if (auth !== 'Bearer tok-acme') return send(401, { type: 'about:blank', title: 'Unauthorized', status: 401, detail: 'no key' });
      if (req.url === '/v1/policy') return st.policy ? send(200, st.policy) : send(404, { title: 'Not found' });
      if (req.url === '/v1/uploads' && req.method === 'POST') {
        const key = req.headers['idempotency-key'];
        const r = JSON.parse(body);
        if (!r.ai?.source) return send(422, { title: 'ai.source is required' });
        if (st.uploads.has(key)) return send(200, { id: st.uploads.get(key).rid });
        st.uploads.set(key, { rid: `up-${st.uploads.size + 1}`, at: Date.now(), report: r });
        return send(201, { id: `up-${st.uploads.size}` });
      }
      return send(404, { title: 'Not found' });
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ st, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

test('5.1 wrkr --help lists exactly the commands of section 4.4', () => {
  const usage = HELP.split('\nFlags')[0];
  const listed = new Set();
  for (const line of usage.split('\n')) {
    const m = line.match(/^ {2}wrkr( [a-z-]+(?: \| [a-z-]+)*)?/);
    if (!m) continue;
    for (const c of (m[1] ?? '').split('|').map((s) => s.trim()).filter(Boolean)) listed.add(c);
  }
  const spec = ['init', 'check', 'review', 'security', 'accessibility', 'verify', 'fix', 'explain', 'dismiss', 'report', 'learnings', 'address-rate', 'ai', 'login', 'logout', 'sync', 'mcp', 'config', 'doctor', 'hook', 'trust']; // agent-readiness folds into `accessibility --agents` (alias kept); ui removed (headless)
  assert.deepEqual([...listed].sort(), [...spec].sort());
  assert.deepEqual([...COMMANDS].sort(), [...spec].sort());
  assert.match(HELP, /alias a11y/);
  assert.match(HELP, /alias agents/);
  assert.match(HELP, /--ai auto\|agent\[:name\]\|key\|endpoint\[:url\]\|credits\|none/);
  assert.match(HELP, /Exit codes: 0 pass, 1 blocking findings, 2 could not run/);
});

test('wrkr scan produces an accessibility report (wrkr.report/v1)', async () => {
  // scan on a real page (a browser is needed; skipped without one).
  const { resolveBrowser } = await import('../engine/browser.js');
  if (!resolveBrowser({ install: false }).ok) return;
  const site = createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><img src="x.png"></main></body></html>'); });
  await new Promise((ok) => site.listen(0, '127.0.0.1', ok));
  const dir = tmp();
  try {
    const s = await wrkr(['scan', `http://127.0.0.1:${site.address().port}/`, '--out', join(dir, 'rep'), '--store', join(dir, 'st'), '--fail-on', 'none', '--quiet'], { bin: CLI, cwd: dir, env: { ...process.env, WRKR_CONFIG_DIR: dir } });
    assert.equal(s.code, 0, s.stderr);
    assert.match(s.stdout, /1\/1 pages, \d+ failures/);
    assert.ok(existsSync(join(dir, 'rep', 'report.json')));
    // The run is also kept as wrkr.report/v1.
    const runs = listRuns(dir);
    assert.equal(runs[0]?.check, 'accessibility');
    assert.deepEqual(validateReport(runs[0]), []);
    assert.ok(runs[0].findings.some((f) => /image-alt|alt/i.test(f.rule ?? f.title)));
  } finally { site.close(); }
});

test('5.1 wrkr review works with nothing on PATH (the @thewrkr/review npm dependency), and writes wrkr.report/v1', async () => {
  const repo = gitRepo();
  const cfg = tmp();
  const r = await wrkr(['review', '--ai', 'none', '--json'], { cwd: repo, env: cleanEnv({ WRKR_CONFIG_DIR: cfg }) });
  assert.ok(r.code === 0 || r.code === 1, `exit ${r.code}: ${r.stderr}${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.runs.length, 1);
  const run = out.runs[0];
  assert.equal(run.check, 'review');
  assert.equal(['pass', 'fail', 'skipped'].includes(run.summary.status), true, JSON.stringify(run.summary));
  assert.equal(run.ai.source, 'none');
  assert.equal(run.summary.status, 'skipped', 'with no AI the review did not run: that is not a pass');
  assert.deepEqual(validateReport(run), []);
  assert.ok(existsSync(join(repo, '.wrkr', 'runs', `${run.id}.json`)));
});

test('5.3 a source the org policy rules out: exit 2 with the admin\'s message', async () => {
  const cloud = await fakeCloud({ policy: { version: 2, local: { sources: ['endpoint', 'none'] }, message: 'Acme policy: only llm.acme.internal.' } });
  try {
    const repo = gitRepo();
    const env = cleanEnv({ WRKR_CONFIG_DIR: tmp(), WRKR_API_URL: cloud.url, WRKR_API_KEY: 'tok-acme' });
    const r = await wrkr(['review', '--ai', 'credits'], { cwd: repo, env });
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /Acme policy: only llm\.acme\.internal\. Your org's AI policy does not allow the wrkr Cloud credits/);
    const k = await wrkr(['review', '--ai', 'key'], { cwd: repo, env: { ...env, ANTHROPIC_API_KEY: 'sk-test-not-used' } });
    assert.equal(k.code, 2);
    assert.match(k.stderr, /does not allow your own API key/);
    assert.ok(cloud.st.requests.includes('GET /v1/policy'));
    assert.equal(cloud.st.uploads.size, 0);
  } finally { cloud.close(); }
});

test('5.4 wrkr login (device code), then a run is in the org history within 10 s, labelled; sync of 40 old runs is idempotent', async () => {
  const cloud = await fakeCloud();
  try {
    const repo = gitRepo();
    const cfg = tmp();
    const env = cleanEnv({ WRKR_CONFIG_DIR: cfg, WRKR_API_URL: cloud.url });
    const l = await wrkr(['login', '--no-open'], { cwd: repo, env });
    assert.equal(l.code, 0, l.stderr);
    assert.match(l.stderr, /enter the code WRKR-1234/);
    assert.match(l.stdout, /Logged in to .* \(org Acme\)/);
    const cred = JSON.parse(readFileSync(join(cfg, 'credentials.json'), 'utf8'));
    assert.equal(cred.org.name, 'Acme');
    // A check after login: synced on its own.
    const r = await wrkr(['review', '--ai', 'none', '--json'], { cwd: repo, env });
    assert.ok(r.code === 0 || r.code === 1, r.stderr);
    const run = JSON.parse(r.stdout).runs[0];
    assert.ok(cloud.st.uploads.has(run.id), 'uploaded with its run id as the Idempotency-Key');
    assert.ok(cloud.st.uploads.get(run.id).at - Date.parse(run.created_at) < 10000, 'in the history within 10 s of the run');
    const up = cloud.st.uploads.get(run.id).report;
    assert.equal(up.ai.source, 'none');
    assert.equal(up.ai.label, 'no AI: the checks that need none, and a hand-off pack');
    assert.equal(up.provenance.where, 'laptop');
    assert.equal(up.raw, undefined);
    // 40 older runs, then sync twice: 41 in the history, never more.
    for (let i = 0; i < 40; i++) saveRun(repo, makeRun({ root: repo, check: 'security', raw: { findings: [] } }));
    const s1 = await wrkr(['sync'], { cwd: repo, env });
    assert.equal(s1.code, 0, s1.stderr);
    assert.match(s1.stdout, /Synced 40 runs; 1 already there/);
    assert.equal(cloud.st.uploads.size, 41);
    const s2 = await wrkr(['sync'], { cwd: repo, env });
    assert.match(s2.stdout, /Synced 0 runs; 41 already there/);
    const s3 = await wrkr(['sync', '--force'], { cwd: repo, env });
    assert.equal(s3.code, 0);
    assert.equal(cloud.st.uploads.size, 41);
    // sync: false in .wrkr.yml: nothing goes up on its own.
    writeFileSync(join(repo, '.wrkr.yml'), 'version: 1\nsync: false\n');
    const before = cloud.st.uploads.size;
    await wrkr(['review', '--ai', 'none', '--json'], { cwd: repo, env });
    assert.equal(cloud.st.uploads.size, before);
    // logout forgets the token.
    const o = await wrkr(['logout'], { cwd: repo, env });
    assert.match(o.stdout, /Logged out/);
    assert.equal(existsSync(join(cfg, 'credentials.json')), false);
  } finally { cloud.close(); }
});

test('5.2 wrkr config check and migrate', async () => {
  const d = tmp();
  writeFileSync(join(d, '.wrkr.yml'), 'url: http://localhost:3000\nfail_on: review\nsecurity:\n  fail_on: high\n  dependencies: false\n');
  const c = await wrkr(['config', 'check'], { cwd: d, env: cleanEnv({ WRKR_CONFIG_DIR: d }) });
  assert.match(c.stdout, /old flat\+security format: wrkr config migrate/);
  const m = await wrkr(['config', 'migrate'], { cwd: d, env: cleanEnv({ WRKR_CONFIG_DIR: d }) });
  assert.equal(m.code, 0, m.stderr);
  assert.match(m.stdout, /Rewrote .wrkr.yml as version 1/);
  const text = readFileSync(join(d, '.wrkr.yml'), 'utf8');
  assert.match(text, /^version: 1$/m);
  assert.ok(existsSync(join(d, '.wrkr.yml.bak')));
  const c2 = await wrkr(['config', 'check'], { cwd: d, env: cleanEnv({ WRKR_CONFIG_DIR: d }) });
  assert.match(c2.stdout, /ok \(version 1\)/);
});

test('5.5 check_change returns findings with file and line; with no AI the review is a hand-off pack', async () => {
  const { makeTools } = await import('./mcp-tools.js');
  const root = tmp();
  let found = [{ severity: 'high', title: 'SQL built from input', file: 'app.js', line: 6, fix: { description: 'Use a parameter.' } }];
  const report = (check) => ({ schema: 'wrkr.report/v1', check, findings: found.map((f) => ({ id: `${check}:1`, ...f })) });
  let source = 'agent';
  const deps = {
    root, env: {},
    resolveAi: async () => (source === 'none' ? { source: 'none', label: 'no AI', env: { WRKR_AI: 'none' } } : { source: 'agent', agent: 'claude', label: 'Claude Code', env: { WRKR_AI: 'agent', WRKR_AGENT: 'claude' } }),
    exec: async (bin, args) => (args[1] === 'context' || args[0] === 'context' ? { code: 0, stdout: JSON.stringify({ prompt: 'the diff', instructions: 'review it', output_schema: {} }), stderr: '' } : { code: 0, stdout: JSON.stringify(report(bin.includes('security') ? 'security' : 'review')), stderr: '' }),
    findBin: (n) => `/bin/${n}`, handToCaller: true, log: () => {},
  };
  const t = makeTools(deps).find((x) => x.name === 'check_change');
  const r = await t.run({});
  const data = JSON.parse(r.content[1].text);
  assert.equal(data.findings.length, 2);
  for (const f of data.findings) { assert.equal(f.file, 'app.js'); assert.equal(f.line, 6); assert.ok(f.id && f.severity && f.how_checked); }
  assert.equal(data.clean, false);
  source = 'none';
  const h = await t.run({});
  const hd = JSON.parse(h.content[1].text);
  assert.equal(hd.handoff.prompt, 'the diff');
  assert.equal(hd.checks.review.status, 'handed to you');
  // nothing found is clean only when there are no new files, which are not looked at
  source = 'agent'; found = [];
  const again = async () => { const c = await t.run({}); return { text: c.content[0].text, data: JSON.parse(c.content[1].text) }; };
  assert.equal((await again()).data.clean, true);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0); writeFileSync(join(root, 'new.js'), 'x');
  const c = await again();
  assert.equal(c.data.clean, false); assert.match(c.text, /^1 new file is not looked at: git add what belongs to the change, never a file with secrets/); assert.match(c.text, /If no new file belongs to the change, you are done/); assert.doesNotMatch(c.text, /clean/i);
});

test('wrkr init --agents writes .wrkr.yml (version 1), the CI file and an AGENTS.md block', async () => {
  const repo = gitRepo();
  const r = await wrkr(['init', '--agents'], { cwd: repo, env: cleanEnv({ WRKR_CONFIG_DIR: tmp() }) });
  assert.equal(r.code, 0, r.stderr);
  assert.match(readFileSync(join(repo, '.wrkr.yml'), 'utf8'), /^version: 1$/m);
  assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /wrkr:start[\s\S]*check_change[\s\S]*wrkr:end/);
  assert.ok(readdirSync(join(repo, '.github', 'workflows')).includes('wrkr.yml'));
  const again = await wrkr(['init', '--agents'], { cwd: repo, env: cleanEnv({ WRKR_CONFIG_DIR: tmp() }) });
  assert.match(again.stdout, /kept AGENTS.md/);
});

test('5.4 wrkr login reads the wrkr Cloud\'s problem+json device-token answers (and RFC 8628 strings)', async () => {
  const { deviceLogin } = await import('./login.js');
  const cfg = tmp();
  const env = { ...cleanEnv({ WRKR_CONFIG_DIR: cfg }) };
  const json = (status, body) => ({ ok: status < 300, status, headers: new Map([['content-type', 'application/problem+json']]), text: async () => JSON.stringify(body), json: async () => body });
  const run = async (answers) => {
    let polls = 0;
    const fetchImpl = async (url) => {
      if (url.endsWith('/v1/device/code')) return json(200, { device_code: 'dc', user_code: 'U-1', verification_uri: 'http://x/device', interval: 1, expires_in: 60 });
      return answers[Math.min(polls++, answers.length - 1)];
    };
    return deviceLogin({ api: 'http://x', env, fetchImpl, sleep: async () => {}, open: () => false });
  };
  // The exact body thewrkr main (7e16a1b) sends while waiting, then the token.
  const pending = json(400, { status: 400, code: 'authorization_pending', error: { code: 'authorization_pending', message: 'Waiting for approval.' } });
  const slow = json(400, { status: 400, code: 'slow_down', error: { code: 'slow_down', message: 'Poll slower.' } });
  const ok = json(200, { access_token: 'tok', org: { id: 'o', name: 'Acme' } });
  const r = await run([pending, slow, pending, ok]);
  assert.equal(r.org.name, 'Acme');
  await assert.rejects(run([pending, json(400, { status: 400, code: 'access_denied', error: { code: 'access_denied', message: 'Denied.' } })]), /turned down/);
  await assert.rejects(run([json(400, { error: 'expired_token' })]), /expired/);
  await assert.rejects(run([json(500, { status: 500, error: { code: 'internal', message: 'Database down.' } })]), /500 \(internal: Database down\.\)/);
});

test('wrkr report: a conformance report that fails what failed, and never claims what only a person can confirm', () => {
  const root = tmp();
  const raw = { report: { findings: [
    { fingerprint: 'fp1', rule: 'color-contrast', kind: 'fail', impact: 'serious', sc: ['1.4.3'], locator: 'button.buy', occurrences: [{ page: 'https://shop.test/cart' }], explanation: { title: 'Text is too faint' } },
    { fingerprint: 'fp2', rule: 'label', kind: 'review', sc: ['1.3.1'], locator: 'input', occurrences: [{ page: 'https://shop.test/cart' }], explanation: { title: 'Check the label' } } ] } };
  saveRun(root, makeRun({ root, check: 'accessibility', raw }));
  const run = (args) => spawnSync(process.execPath, [CLI, 'report', ...args], { cwd: root, encoding: 'utf8', env: cleanEnv() });
  const md = run(['--format', 'md', '--product', 'Shop']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /# Accessibility Conformance Report: Shop/);
  assert.match(md.stdout, /\| 1\.4\.3 Contrast \(Minimum\) \| Does Not Support \|/);
  assert.match(md.stdout, /\| 1\.3\.1 .* \| Not Evaluated \|/, 'a review item needs a person');
  assert.match(md.stdout, /person who owns/);
  const file = join(root, 'acr.html');
  const html = run(['--format', 'html', '--out', file]);
  assert.match(html.stdout, /Wrote .*acr\.html: 1 criteria not supported/);
  assert.match(readFileSync(file, 'utf8'), /<th scope="col">Conformance level<\/th>/);
  assert.equal(JSON.parse(run(['--json']).stdout).schema, 'wrkr.acr/1');
  const empty = spawnSync(process.execPath, [CLI, 'report'], { cwd: tmp(), encoding: 'utf8', env: cleanEnv() });
  assert.equal(empty.status, 2, 'no run yet: say so, exit 2');
  assert.match(empty.stdout, /No accessibility run yet/);
});
