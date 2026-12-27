// Acceptance for `wrkr fix` on code review and security findings, end to end with the real tools:
// for each fixture (off-by-one, SQL injection, vulnerable dependency) a git repository with the
// problem on a branch, the real check (wrkr review / wrkr security --json), then
// `wrkr fix <report.json> [id] --yes --json`, then an independent check of the working tree
// (the repository's tests; a fresh security scan).
//
//   node fix/code-accept.mjs --ai agent:claude|key [--only a,b] --out <dir> [--security-bin <exe>]
//
// Spend on the API key is logged to WRKR_SPEND_FILE (one JSON line per fixture: {t, ws, what, usd}).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import '../engine/env.js'; // the settings (.env from this checkout up): the fixtures live elsewhere
import { FIXTURES, writeFixture } from './code-fixtures.js';
import { findingsOf, newerVersion } from './code.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wrkr = path.join(here, '..', 'cli', 'wrkr.js');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const ai = arg('ai', 'agent:claude');
const out = path.resolve(arg('out', path.join(here, '..', 'out', 'fix-code-accept')));
const only = arg('only', Object.keys(FIXTURES).join(',')).split(',').filter((n) => FIXTURES[n]);
const secBin = arg('security-bin', process.env.WRKR_SECURITY_BIN);
const spendFile = process.env.WRKR_SPEND_FILE;
fs.mkdirSync(out, { recursive: true });

const env = { ...process.env, ...(secBin ? { WRKR_SECURITY_BIN: secBin } : {}), WRKR_API_KEY: '', WRKR_CLOUD_URL: '' };
delete env.NODE_TEST_CONTEXT;
const aiArgs = ai.startsWith('agent:') ? ['--agent', ai.slice(6)] : ['--ai', ai];

function sh(cmd, args, cwd) {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: 40 * 60_000 });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', s: Math.round((Date.now() - t0) / 1000) };
}

const results = [];
for (const name of only) {
  const fx = FIXTURES[name];
  const dir = path.join(out, name);
  fs.rmSync(dir, { recursive: true, force: true });
  writeFixture(name, dir, { git: true });
  const row = { fixture: name, ai };
  // 1. The real check.
  const checkArgs = fx.check === 'review' ? ['review', '--base', 'main', '--json', ...aiArgs] : ['security', '--json'];
  const c = sh(process.execPath, [wrkr, ...checkArgs], dir);
  row.check = { cmd: `wrkr ${checkArgs.join(' ')}`, exit: c.code, s: c.s };
  let report;
  try { report = JSON.parse(c.stdout); } catch { row.error = `the check gave no JSON: ${c.stderr.slice(-800)}`; results.push(row); continue; }
  const reportFile = path.join(out, `${name}.${fx.check}.json`);
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 1));
  const runs = report.runs ?? [report];
  const raw = runs.flatMap((r) => r.result?.findings ?? r.findings ?? []);
  row.check.findings = raw.map((f) => `${f.id} ${f.rule ?? ''} ${f.file ?? ''}:${f.line ?? ''} ${f.title ?? ''}`.trim());
  row.check.usd = runs.reduce((s, r) => s + (r.cost?.usd ?? r.result?.cost?.usd ?? 0), 0);
  // For the review fixture: the finding about the planted bug (a review may report more).
  let id;
  if (fx.check === 'review') {
    const hit = raw.find((f) => /lastN|off.?by.?one|length - 1|newest|last (value|element|item)/i.test(`${f.title} ${f.message} ${f.rule}`));
    if (!hit) { row.error = 'the review did not report the planted off-by-one'; results.push(row); continue; }
    id = hit.id;
  }
  // 2. wrkr fix, applied with --yes (proven fixes only).
  const f = sh(process.execPath, [wrkr, 'fix', reportFile, ...(id ? [id] : []), '--yes', '--json', ...aiArgs], dir);
  row.fix = { cmd: `wrkr fix ${path.basename(reportFile)}${id ? ` ${id}` : ''} --yes --json ${aiArgs.join(' ')}`, exit: f.code, s: f.s };
  let fr;
  try { fr = JSON.parse(f.stdout); } catch { row.error = `wrkr fix gave no JSON (exit ${f.code}): ${(f.stderr || f.stdout).slice(-1200)}`; results.push(row); continue; }
  row.fix.ai = fr.ai; row.fix.usd = fr.cost;
  row.fix.fixes = fr.fixes.map((x) => ({ id: x.id, title: x.title, label: x.label, why: x.why ?? null, applied: !!x.applied, attempts: x.attempts, steps: x.steps.map((s) => `${s.name}: ${s.result}`), diff: x.diff }));
  // 3. Independent check of the working tree.
  const diff = sh('git', ['diff', '--stat'], dir).stdout.trim();
  const untracked = sh('git', ['ls-files', '-o', '--exclude-standard'], dir).stdout.trim();
  row.tree = { diff, untracked };
  if (fx.check === 'review') {
    const t = sh(process.execPath, ['--test'], dir);
    row.tree.tests = t.code === 0 ? 'pass' : `FAIL ${t.stdout.slice(-600)}`;
  } else if (secBin) {
    const s = sh(secBin, ['--json', '--path', '.'], dir);
    let after = [];
    try { const j = JSON.parse(s.stdout); after = [...(j.findings ?? []), ...(j.details?.unreachable ?? [])]; } catch { row.tree.rescan = `could not parse: ${s.stderr.slice(-300)}`; }
    const before = new Set(raw.map((x) => x.id));
    row.tree.rescan = row.tree.rescan ?? `${after.filter((x) => before.has(x.id)).length} of ${before.size} original finding(s) still reported; ${after.length} in all`;
  }
  row.pass = fr.fixes.length > 0 && fr.fixes.every((x) => x.label === 'proven' && x.applied) && (row.tree.tests ? row.tree.tests === 'pass' : /^0 of/.test(row.tree.rescan ?? ''));
  const usd = (row.check.usd ?? 0) + (row.fix.usd ?? 0);
  if (spendFile && usd > 0) fs.appendFileSync(spendFile, `${JSON.stringify({ t: new Date().toISOString(), ws: 'fix-all', what: `wrkr fix acceptance ${name} (${ai})`, usd: Math.round(usd * 1e4) / 1e4 })}\n`);
  results.push(row);
  console.log(`${name}: ${row.pass ? 'PASS' : 'FAIL'} check ${row.check.s}s, fix ${row.fix.s}s, ${fr.fixes.map((x) => x.label).join(', ')}, $${usd.toFixed(4)}`);
}

// --deliver: the fixes as git changes, through the CLI, against a bare repository as origin and a
// local stand-in for the GitHub API (no real host): `wrkr fix --deps --pr` (one pull request per
// ecosystem, no AI) and `wrkr fix --commit` (the pull request's branch, pushed).
if (process.argv.includes('--deliver')) {
  const shAsync = (cmd, args, cwd, extra) => new Promise((ok) => {
    const t0 = Date.now();
    const p = spawn(cmd, args, { cwd, env: { ...env, ...extra }, windowsHide: true });
    let so = '', se = '';
    p.stdout.on('data', (d) => { so += d; }); p.stderr.on('data', (d) => { se += d; });
    p.on('close', (code) => ok({ code, stdout: so, stderr: se, s: Math.round((Date.now() - t0) / 1000) }));
  });
  const calls = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => { calls.push({ method: req.method, url: req.url, body: b ? JSON.parse(b) : null }); res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ number: 40 + calls.length, html_url: `http://github.local/o/r/pull/${40 + calls.length}` })); });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const hostEnv = { WRKR_GIT_HOST: 'github', WRKR_GIT_URL: `http://127.0.0.1:${server.address().port}`, WRKR_GIT_REPO: 'o/r', WRKR_GIT_TOKEN: 'fake-token-not-a-secret' };
  const g = (cwd, ...a) => sh('git', a, cwd).stdout.trim();
  const withRemote = (name) => {
    const dir = path.join(out, `${name}-deliver`), bare = `${dir}.git`;
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(bare, { recursive: true, force: true });
    writeFixture(name, dir, { git: true });
    g(out, 'init', '-q', '--bare', bare); g(dir, 'remote', 'add', 'origin', bare); g(dir, 'push', '-q', 'origin', 'main', 'change');
    const rep = path.join(out, `${name}-deliver.security.json`);
    fs.writeFileSync(rep, sh(process.execPath, [wrkr, 'security', '--json'], dir).stdout);
    return { dir, bare, rep };
  };
  // 1. Dependency-upgrade pull request.
  {
    const { dir, bare, rep } = withRemote('vulnerable-dependency');
    const r = await shAsync(process.execPath, [wrkr, 'fix', '--deps', rep, '--yes', '--pr', '--json'], dir, hostEnv);
    const row = { fixture: 'vulnerable-dependency', stage: 'wrkr fix --deps --pr', s: r.s, exit: r.code };
    let j = null; try { j = JSON.parse(r.stdout); } catch { row.error = (r.stderr || r.stdout).slice(-800); }
    const pr = calls.find((c) => c.url === '/api/v3/repos/o/r/pulls');
    const branch = pr?.body?.head;
    // The nearest safe version: the lowest that fixes every advisory the scan reported.
    row.expected = findingsOf(JSON.parse(fs.readFileSync(rep, 'utf8'))).map((x) => x.finding.dependency?.fixed_in).reduce((a, b) => newerVersion(a, b), null);
    row.labels = j?.fixes.map((f) => `${f.ecosystem}: ${f.label}`);
    row.pr = pr ? { base: pr.body.base, head: branch, title: pr.body.title } : null;
    row.remoteManifest = branch ? sh('git', ['--git-dir=.', 'show', `${branch}:package.json`], bare).stdout.match(/"lodash": "[^"]*"/)?.[0] : null;
    row.treeClean = g(dir, 'status', '--porcelain', '--untracked-files=no') === '';
    row.pass = !!(j && j.fixes.length === 1 && j.fixes[0].label === 'proven' && pr && pr.body.base === 'change' && row.remoteManifest === `"lodash": "${row.expected}"` && row.treeClean);
    results.push(row);
    console.log(`deliver deps --pr: ${row.pass ? 'PASS' : 'FAIL'} ${r.s}s, ${JSON.stringify(row.pr)}, remote ${row.remoteManifest}`);
  }
  // 2. @wrkr fix on a pull request: commit on its branch, pushed (the AI writes the patch).
  {
    const { dir, bare, rep } = withRemote('sql-injection');
    const r = await shAsync(process.execPath, [wrkr, 'fix', rep, '--yes', '--commit', '--json', ...aiArgs], dir, hostEnv);
    const row = { fixture: 'sql-injection', stage: 'wrkr fix --commit', s: r.s, exit: r.code };
    let j = null; try { j = JSON.parse(r.stdout); } catch { row.error = (r.stderr || r.stdout).slice(-800); }
    row.labels = j?.fixes.map((f) => f.label);
    row.delivered = j?.fixes[0]?.delivered ?? null;
    const remote = sh('git', ['--git-dir=.', 'show', 'change:src/users.js'], bare).stdout;
    row.remoteHasConcat = /\+\s*req\.query\.name/.test(remote);
    row.pass = !!(j && j.fixes[0]?.label === 'proven' && row.delivered?.pushed && !row.remoteHasConcat && g(bare, '--git-dir=.', 'rev-parse', 'change') === row.delivered.commit);
    const usd = j?.cost ?? 0;
    if (spendFile && usd > 0) fs.appendFileSync(spendFile, `${JSON.stringify({ t: new Date().toISOString(), ws: 'fix-all', what: `wrkr fix --commit acceptance (${ai})`, usd: Math.round(usd * 1e4) / 1e4 })}\n`);
    results.push(row);
    console.log(`deliver --commit: ${row.pass ? 'PASS' : 'FAIL'} ${r.s}s, ${row.labels}, pushed ${row.delivered?.pushed}, ${usd.toFixed(4)}`);
  }
  server.close();
}
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 1));
console.log(`results: ${path.join(out, 'results.json')}`);
process.exitCode = results.every((r) => r.pass) ? 0 : 1;
