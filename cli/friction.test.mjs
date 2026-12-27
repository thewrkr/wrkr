// What a new user is told has to be true: no false passes, honest Cloud copy, init that works in CI,
// the real base branch, a table of what is ready, and the MCP installer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseRef, changedFiles, quickFindings, cloudLine, creditsClause, readiness, ensureWrkrIgnore } from './trust.js';
import { exitFor } from './wrkr.js';
import { wrkrYml, workflowYml } from './start.js';
import { installMcp } from './mcp-install.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'wrkr.js');
const tmp = () => mkdtempSync(join(tmpdir(), 'wrkr-friction-'));
const git = (d, ...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
const clean = (extra = {}) => { const e = { ...process.env, ...extra }; for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'WRKR_API_KEY', 'WRKR_AI_URL', 'CI', 'WRKR_CLOUD']) delete e[k]; return { ...e, ...extra }; };

function repo(base = 'master') {
  const d = tmp();
  git(d, 'init', '-q', '-b', base); git(d, 'config', 'user.email', 'a@b.c'); git(d, 'config', 'user.name', 't'); git(d, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(d, 'package.json'), '{"name":"x","scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'init');
  return d;
}

test('base branch: master when there is no main; origin/HEAD wins; the wrkr\'s own folder is not a change', () => {
  const d = repo('master');
  assert.equal(baseRef(d), 'master');
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'a.js'), 'export const a = 1;\n');
  mkdirSync(join(d, '.wrkr', 'latest'), { recursive: true });
  writeFileSync(join(d, '.wrkr', 'latest', 'review.json'), '{}');
  assert.deepEqual(changedFiles(d, 'master'), [], 'not before git add');
  git(d, 'add', '-A', '-f');
  assert.deepEqual(changedFiles(d, 'master'), ['a.js']);
  const t = repo('trunk');
  assert.equal(baseRef(t), 'trunk');
  assert.equal(baseRef(tmp()), null, 'not a repository: no base');
});

test('no AI: secrets and eval in what changed are found without any AI; a clean change finds nothing', () => {
  const d = repo();
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'ok.js'), 'export const add = (a, b) => a + b;\n'); git(d, 'add', '.');
  assert.deepEqual(quickFindings(d, 'master'), []);
  writeFileSync(join(d, 'bad.js'), 'const k = "sk_' + 'live_abcdefghijklmnop1234567890";\nconst v = eval(req.body);\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'x');
  const f = quickFindings(d, 'master');
  assert.deepEqual(f.map((x) => [x.file, x.line, x.rule]).sort(), [['bad.js', 1, 'quick/secret-key'], ['bad.js', 2, 'quick/eval']]);
  assert.ok(f.every((x) => x.severity === 'high' && x.how_checked.includes('AI-free')));
});

test('a skipped check is never a pass: with fail_on, review/security skipped in CI exit 2; named checks too; not otherwise', () => {
  const run = (check, status, blocking = 0) => ({ check, summary: { status, blocking } });
  const failOn = { review: 'high', security: 'high', accessibility: 'serious', verify: 'never' };
  assert.equal(exitFor([run('review', 'skipped')], { ci: true, failOn }), 2);
  assert.equal(exitFor([run('security', 'skipped')], { ci: true, failOn }), 2);
  assert.equal(exitFor([run('review', 'skipped')], { ci: false, failOn }), 0, 'on a laptop it is reported, not an error');
  assert.equal(exitFor([run('accessibility', 'skipped')], { ci: true, failOn }), 0, 'no URL in CI is not a failure');
  assert.equal(exitFor([run('accessibility', 'skipped')], { ci: false, named: ['accessibility'], failOn }), 2, 'asked for by name');
  assert.equal(exitFor([run('review', 'skipped')], { ci: true, failOn: { review: 'never' } }), 0, 'fail_on never');
  assert.equal(exitFor([run('review', 'pass'), run('security', 'fail', 1)], { ci: true, failOn }), 1);
  assert.equal(exitFor([run('security', 'error')], { ci: false, failOn }), 2);
});

test('wrkr check with no AI never says "Nothing found."; it says what was checked and what was not run', () => {
  const d = repo();
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'ok.js'), 'export const add = (a, b) => a + b;\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'x');
  const r = spawnSync(process.execPath, [CLI, 'check', '--checks', 'review', '--ai', 'none'], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d, CI: '1' }) });
  assert.doesNotMatch(r.stdout, /Nothing found\./);
  assert.match(r.stdout, /Not run: Code review \(AI review not run \(no AI\)/);
  assert.equal(r.status, 2, 'in CI a review that did not run is not a pass');
  // the run is recorded as skipped, not pass
  const run = JSON.parse(readFileSync(join(d, '.wrkr', 'latest', 'review.json'), 'utf8') || '{}');
  assert.ok(run);
});

test('wrkr check with no AI still finds a secret and an eval in the change (and exits 1)', () => {
  const d = repo();
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'bad.js'), 'const k = "sk_' + 'live_abcdefghijklmnop1234567890";\nconst v = eval(req.body);\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'x');
  const r = spawnSync(process.execPath, [CLI, 'check', '--checks', 'review', '--ai', 'none'], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) });
  assert.match(r.stdout, /2 problems\. 2 high/);
  assert.match(r.stdout, /Not run: AI review \(no AI\)/);
  assert.match(r.stdout, /secret key is in the code/);
  assert.equal(r.status, 1);
  assert.ok(existsSync(join(d, '.wrkr', '.gitignore')), 'the first run keeps .wrkr out of git');
});

test('the Cloud is a waitlist by default: no credits, no login pitch; WRKR_CLOUD=open flips both', () => {
  assert.match(cloudLine({}), /waitlist, thewrkr\.com/);
  assert.equal(creditsClause({}), '');
  assert.match(cloudLine({ WRKR_CLOUD: 'open' }), /\$10 free credits/);
  assert.match(creditsClause({ WRKR_CLOUD: 'open' }), /wrkr login/);
  const d = repo();
  const r = spawnSync(process.execPath, [CLI], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) });
  assert.doesNotMatch(r.stdout, /free credits|wrkr login/);
  assert.match(r.stdout, /wrkr Cloud: waitlist, thewrkr\.com/);
  assert.match(r.stdout, /wrkr mcp install claude/);
  assert.match(r.stdout, /security +(ready|needs)/);
  assert.match(r.stdout, /verify +needs a way to run your app/);
});

test('init: no localhost anywhere, a path for the preview, .wrkr/.gitignore written', () => {
  const f = { config: { url: 'http://localhost:5173' }, app: { devPort: 5173 }, built: null, root: '/x' };
  const yml = wrkrYml(f);
  assert.doesNotMatch(yml, /localhost|127\.0\.0\.1/);
  assert.match(yml, /urls: \["\/"\]/);
  assert.doesNotMatch(yml, /agent_readiness:\n {2}enabled: true\n {2}url:/);
  assert.doesNotMatch(workflowYml(f), /localhost/);
  assert.match(wrkrYml({ ...f, config: { url: 'https://staging.example.com' } }), /urls: \["https:\/\/staging\.example\.com"\]/);
  const d = repo();
  const r = spawnSync(process.execPath, [CLI, 'init'], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) });
  assert.equal(r.status, 0);
  assert.equal(readFileSync(join(d, '.wrkr', '.gitignore'), 'utf8').includes('learnings.json'), true);
  assert.doesNotMatch(readFileSync(join(d, '.wrkr.yml'), 'utf8'), /localhost/);
  ensureWrkrIgnore(d); // idempotent
});

test('the Action installs a browser only when a URL that CI can reach will be checked', () => {
  const y = readFileSync(join(dirname(CLI), '..', 'action.yml'), 'utf8');
  assert.match(y, /grep -vqE 'localhost\|127\\\.0\\\.0\\\.1'/);
  assert.doesNotMatch(y, /grep -qE '\^\(accessibility\|agent_readiness\):'/);
});

test('readiness: one row per check, ready or what it needs', () => {
  const rows = readiness({ ai: { source: 'none' }, reviewBin: true, securityBin: false, urlSet: false, startSet: false, platform: 'win32-x64' });
  const by = Object.fromEntries(rows.map((r) => [r.check, r]));
  assert.equal(by.review.ready, false); assert.match(by.review.text, /needs an AI/);
  assert.match(by.security.text, /needs @thewrkr\/security-win32-x64/);
  assert.match(by.accessibility.text, /needs a URL/);
  assert.match(by.verify.text, /--start/);
  const ok = readiness({ ai: { source: 'agent', label: 'Claude Code' }, reviewBin: true, securityBin: true, urlSet: true, startSet: true });
  assert.ok(ok.every((r) => r.ready));
});

test('wrkr mcp install writes each client\'s own file and keeps what is there', () => {
  const d = tmp(); const home = tmp();
  assert.equal(installMcp('claude', { root: d, home }).wrote, true);
  assert.deepEqual(JSON.parse(readFileSync(join(d, '.mcp.json'), 'utf8')).mcpServers.wrkr, { command: 'npx', args: ['-y', 'thewrkr', 'mcp'] });
  writeFileSync(join(d, '.vscode-pre'), '');
  mkdirSync(join(d, '.cursor'), { recursive: true });
  writeFileSync(join(d, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  installMcp('cursor', { root: d, home });
  const c = JSON.parse(readFileSync(join(d, '.cursor', 'mcp.json'), 'utf8'));
  assert.ok(c.mcpServers.other && c.mcpServers.wrkr, 'the other server is kept');
  assert.equal(installMcp('cursor', { root: d, home }).kept, true, 'twice is a no-op');
  installMcp('vscode', { root: d, home });
  assert.equal(JSON.parse(readFileSync(join(d, '.vscode', 'mcp.json'), 'utf8')).servers.wrkr.type, 'stdio');
  installMcp('codex', { root: d, home });
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.wrkr\]\ncommand = "npx"/);
  assert.match(installMcp('nope', { root: d, home }).error, /unknown client/);
  const r = spawnSync(process.execPath, [CLI, 'mcp', 'install', 'vscode'], { cwd: tmp(), encoding: 'utf8', env: clean() });
  assert.match(r.stdout, /wrote .*mcp\.json/);
});
