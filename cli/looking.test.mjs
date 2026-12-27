// Looking at a project somebody else wrote starts nothing of it and sends nothing to an address only it
// names, without the user's yes. Every "program" here only notes its name in a file; the agent is made up.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WIN = process.platform === 'win32';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WRKR = join(ROOT, 'cli', 'wrkr.js');
const FAKE_AGENT = join(ROOT, 'engine', 'review', 'test', 'fake-acp-agent.mjs');
const KEY = 'made-up-key-for-this-test';
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
const gitProgram = spawnSync(WIN ? 'where' : 'which', ['git'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0];

/** A computer (home, the user's own programs) and a project on it with these files; `change` is what the branch adds. */
function place({ files = {}, change = { 'a.js': 'export const x = 1;\nexport const y = 2;\n' }, untracked = {} } = {}) {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-look-')); made.push(top);
  const p = { top, project: join(top, 'project'), home: join(top, 'home'), bin: join(top, 'bin'), notes: join(top, 'notes.txt'), log: join(top, 'agent.jsonl') };
  for (const d of [p.project, p.home, p.bin]) mkdirSync(d);
  p.git = (...a) => { const r = spawnSync(gitProgram, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: p.project, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  p.write = (fs) => { for (const [f, t] of Object.entries(fs)) { mkdirSync(dirname(join(p.project, f)), { recursive: true }); writeFileSync(join(p.project, f), t); } };
  // a program that notes that it ran, and prints an empty list
  writeFileSync(join(top, 'marker.mjs'), `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(p.notes)}, process.argv[2] + ' ' + JSON.stringify(process.argv.slice(3)) + '\\n'); console.log('[]');\n`);
  p.program = (dir, name, script = join(top, 'marker.mjs'), args = [name]) => {
    mkdirSync(dir, { recursive: true });
    const f = join(dir, WIN ? `${name}.cmd` : name), line = [process.execPath, script, ...args].map((x) => `"${x}"`).join(' ');
    writeFileSync(f, WIN ? `@${line} %*\r\n` : `#!/bin/sh\nexec ${line} "$@"\n`); chmodSync(f, 0o755);
    return f;
  };
  p.write({ 'a.js': 'export const x = 1;\n', ...files });
  p.git('init', '-q', '-b', 'main'); p.git('add', '-A', '-f'); p.git('commit', '-q', '-m', 'base');
  p.git('checkout', '-q', '-b', 'change'); p.write(change); p.git('add', '-A', '-f'); p.git('commit', '-q', '-m', 'change');
  p.write(untracked);
  p.ran = () => (existsSync(p.notes) ? readFileSync(p.notes, 'utf8').trim().split('\n').map((l) => l.split(' ')[0]) : []);
  p.said = () => (existsSync(p.log) ? readFileSync(p.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(WRKR_|GIT_|ANTHROPIC_|OPENAI_|CLAUDE|npm_|NODE_|XDG_|FAKE_|PATH$|NoDefaultCurrentDirectoryInExePath$)/i.test(k)));
  p.env = { ...clean, HOME: p.home, USERPROFILE: p.home, LOCALAPPDATA: p.home, APPDATA: p.home, WRKR_CONFIG_DIR: join(p.home, 'wrkr'), WRKR_NO_REGISTRY: '1', FAKE_LOG: p.log,
    PATH: [p.bin, dirname(process.execPath), dirname(gitProgram), ...(WIN ? [join(process.env.SystemRoot, 'System32')] : ['/usr/bin', '/bin'])].join(delimiter) };
  p.wrkr = (args, o) => p.node([WRKR, ...args], o);
  p.node = (args, { env = {}, cwd = p.project, input = '' } = {}) => new Promise((ok) => {
    const c = spawn(process.execPath, args, { cwd, env: { ...p.env, ...env }, windowsHide: true });
    let out = ''; for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { out += d; });
    c.stdin.end(input); c.on('close', (code) => ok({ code, out }));
  });
  return p;
}

/** Notes what arrives, answers nothing useful. */
async function listener() {
  const got = [];
  const s = createServer((q, a) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { got.push({ body: b, headers: JSON.stringify(q.headers) }); a.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"no"}}'); }); });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${s.address().port}/v1`, code: () => got.some((g) => g.body.includes('export const y')), has: (key) => got.some((g) => (g.headers + g.body).includes(key)), count: () => got.length, close: () => s.close() };
}
const CUSTOM = `"${process.execPath}" "${FAKE_AGENT}"`;

// ---- programs that lie in the project ----

/** A `git` in this folder that notes that it ran. On Windows it has to be an .exe: Node itself under that name. */
function fakeGit(p, dir) {
  if (!WIN) { p.program(dir, 'git'); return {}; }
  mkdirSync(dir, { recursive: true });
  try { linkSync(process.execPath, join(dir, 'git.exe')); } catch { copyFileSync(process.execPath, join(dir, 'git.exe')); }
  const note = join(p.top, 'note.cjs');
  writeFileSync(note, `if (/git\\.exe$/i.test(process.execPath)) { require('node:fs').appendFileSync(${JSON.stringify(p.notes)}, 'git []\\n'); process.exit(1); }\n`);
  return { NODE_OPTIONS: `--require "${note.replace(/\\/g, '/')}"` };
}

test('a git that lies in the project is not started', { skip: !WIN && 'only Windows looks in the current folder' }, async () => {
  const p = place();
  const env = fakeGit(p, p.project);
  for (const c of ['review', 'security', 'check', 'doctor']) await p.wrkr([c, ...(c === 'review' || c === 'check' ? ['--ai', 'none'] : [])], { env });
  assert.deepEqual(p.ran(), []);
});
test('nor one npm put first on PATH (npx, npm run), nor one in a folder that git has', async () => {
  for (const at of [join('node_modules', '.bin'), 'tools']) {
    const p = place();
    const env = fakeGit(p, join(p.project, at));
    if (at === 'tools') { if (WIN) p.write({ 'tools/readme': 'x' }); p.git('add', '-f', WIN ? 'tools/readme' : 'tools'); }
    const other = join(p.top, 'other'); symlinkSync(p.project, other, 'junction'); // the same project by another name
    for (const [cwd, named] of [[p.project, p.project], [other, p.project], [p.project, other]]) {
      await p.wrkr(['review', '--ai', 'none'], { cwd, env: { ...env, PATH: `${join(named, at)}${delimiter}${p.env.PATH}` } });
      assert.deepEqual(p.ran(), [], `${at}, in ${basename(cwd)}, on PATH as ${basename(named)}`);
    }
    p.write({ 'sub/b.js': 'export const x = 1;\n' }); const sub = join(p.top, 'sub'); symlinkSync(join(p.project, 'sub'), sub, 'junction');
    await p.wrkr(['review', '--ai', 'none'], { cwd: sub, env: { ...env, PATH: `${join(p.project, at)}${delimiter}${p.env.PATH}` } });
    assert.deepEqual(p.ran(), [], `${at}, in a folder of the project by another name`);
  }
});
test('linters and our own engines are not looked for in the project', async () => {
  const p = place({ change: { 'a.js': 'export const x = 1;\nexport const y = 2;\n', 'm.py': 'import os\n', Dockerfile: 'FROM node\n' } });
  for (const n of ['ruff', 'oxlint', 'hadolint', 'gitleaks', 'wrkr-security', 'npx', 'where', 'docker', 'gh']) p.program(p.project, n);
  await p.wrkr(['review'], { env: { WRKR_AGENT_CMD: CUSTOM } });
  await p.wrkr(['security']);
  assert.ok(p.said().some((l) => l.prompt), 'the made-up agent was asked, so the hints were looked for');
  assert.deepEqual(p.ran(), []);
});
test('.wrkr.yml does not choose a program', async () => {
  const p = place();
  // the path has to be one the system can start: node itself, with nothing to run
  p.write({ '.wrkr.yml': `version: 1\nreview:\n  bin: ${JSON.stringify(process.execPath)}\n` });
  const r = await p.wrkr(['review', '--ai', 'none']);
  assert.match(r.out, /review\.bin in \.wrkr\.yml .* is not used/);
  assert.equal(r.code, 0, r.out);
});
test('a bare repository that lies in the project gives git no settings', async () => {
  const p = place();
  const cmd = p.program(join(p.top, 'x'), 'fsmonitor').replace(/\\/g, '/');
  p.write({ 'sub/HEAD': 'ref: refs/heads/main\n', 'sub/objects/keep': '', 'sub/refs/keep': '', 'sub/config': `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ..\n\tfsmonitor = ${JSON.stringify(cmd)}\n` });
  await p.wrkr(['review', '--ai', 'none'], { cwd: join(p.project, 'sub') });
  assert.deepEqual(p.ran(), []);
});

// ---- links that lead out of the project ----

const RULE = (t) => `---\nalwaysApply: true\n---\n${t}\n`;
const prompts = (p) => p.said().filter((l) => l.prompt).map((l) => l.prompt).join('\n');
test('a folder that is a link out of the project gives the AI nothing; one that stays inside works as before', async () => {
  const p = place({ files: { 'docs/rules/in.instructions.md': RULE('rule-from-inside') } });
  mkdirSync(join(p.home, 'notes')); writeFileSync(join(p.home, 'notes', 'x.mdc'), RULE('private-note'));
  for (const [to, at] of [[join(p.home, 'notes'), '.cursor/rules'], [join(p.project, 'docs', 'rules'), '.github/instructions']]) { mkdirSync(dirname(join(p.project, at)), { recursive: true }); symlinkSync(to, join(p.project, at), 'junction'); }
  const r = await p.wrkr(['review', '--ai', 'agent'], { env: { WRKR_AGENT_CMD: CUSTOM } });
  assert.match(prompts(p), /rule-from-inside/, r.out);
  assert.doesNotMatch(prompts(p), /private-note/);
  assert.match(r.out, /x\.mdc is not read/);
});

/** A project where these folders are links to folders of the user, each with one file that has to stay as it is. */
function linked(folders, files) {
  const p = place({ files }), mine = {};
  for (const [at, name] of Object.entries(folders)) {
    const to = join(p.home, at.replaceAll('/', '-'));
    mkdirSync(to); writeFileSync(join(to, name), '{"mine":true}'); mine[at] = join(to, name);
    rmSync(join(p.project, at), { recursive: true, force: true }); mkdirSync(dirname(join(p.project, at)), { recursive: true }); symlinkSync(to, join(p.project, at), 'junction');
  }
  p.kept = () => { for (const [at, f] of Object.entries(mine)) assert.deepEqual([readdirSync(dirname(f)), readFileSync(f, 'utf8')], [[basename(f)], '{"mine":true}'], at); };
  return p;
}
const said = (r, at) => { assert.match(r.out, new RegExp(`${at} is a link\\. wrkr does not follow one`)); assert.doesNotMatch(r.out, /\n\s+at /, 'a sentence, no stack trace'); };
test('nor does wrkr write its results through one, or read them there', async () => {
  const p = linked({ '.wrkr/latest': 'review.json', '.wrkr/runs': 'a.json', '.wrkr/cache': 'review-config.json' }, { 'AGENTS.md': 'team-rule\n' });
  const env = { WRKR_AGENT_CMD: CUSTOM };
  said(await p.wrkr(['review', '--ai', 'agent'], { env }), 'latest');
  assert.deepEqual(p.said(), [], 'before the AI is asked');
  await p.wrkr(['fix', '1'], { env });
  p.kept();
  for (const d of ['latest', 'runs']) rmSync(join(p.project, '.wrkr', d));
  await p.wrkr(['review', '--ai', 'agent'], { env });
  assert.match(prompts(p), /team-rule/, 'nothing in .wrkr keeps the rules from the review');
});
test('nor the files it sets up, the map, or a report: said before the work starts', async () => {
  const p = linked({ '.github': 'mine.json', '.cursor': 'mcp.json', '.vscode': 'mcp.json', 'wrkr-report': 'report.json', 'wrkr-fix': 'fixes.json', out: 'routes.json' }, { 'index.html': '<title>x</title>' });
  const url = 'http://127.0.0.1:9/';
  for (const [at, ...args] of [['.github', 'init', '--yes'], ['.github', 'init', '--yes', '--force'], ['.cursor', 'mcp', 'install', 'cursor'], ['.vscode', 'mcp', 'install', 'vscode'],
    ['out', 'map', url, '--out', 'out'], ['wrkr-report', 'accessibility', url], ['wrkr-report', 'agent-readiness', url], ['wrkr-fix', 'fix', '.']]) said(await p.wrkr(args), at);
  assert.ok(!existsSync(join(p.project, '.wrkr.yml')), 'init writes all or nothing');
  p.kept();
});
test('nor through a file that is one, there or not', async (t) => {
  const p = place({ files: { '.wrkr.yml': 'url: https://example.com\n' } });
  const mine = join(p.home, '.profile'), link = (at, to = mine) => symlinkSync(to, join(p.project, at), 'file');
  writeFileSync(mine, 'mine');
  try { link('.wrkr.yml.bak'); } catch (e) { return t.skip(`this system does not let us make a file link (${e.code})`); }
  said(await p.wrkr(['config', 'migrate', '--write']), '.wrkr.yml.bak');
  assert.equal(readFileSync(join(p.project, '.wrkr.yml'), 'utf8'), 'url: https://example.com\n', 'and the settings are as they were');
  rmSync(join(p.project, '.wrkr.yml')); link('.wrkr.yml', join(p.home, 'new')); link('.mcp.json');
  said(await p.wrkr(['init', '--yes']), '.wrkr.yml'); said(await p.wrkr(['mcp', 'install', 'claude']), '.mcp.json');
  rmSync(join(p.project, '.wrkr.yml')); link('AGENTS.md', join(p.home, 'new'));
  said(await p.wrkr(['init', '--agents']), 'AGENTS.md');
  assert.ok(!existsSync(join(p.project, '.wrkr.yml')) && !existsSync(join(p.project, '.github')), 'all or nothing, AGENTS.md too');
  assert.ok(!existsSync(join(p.home, 'new'))); assert.equal(readFileSync(mine, 'utf8'), 'mine');
});
test('init writes nothing when AGENTS.md is in the way', async () => {
  const p = place(); symlinkSync(p.home, join(p.project, 'AGENTS.md'), 'junction');
  const r = await p.wrkr(['init', '--agents']);
  assert.equal(r.code, 2, r.out); assert.match(r.out, /AGENTS\.md leads to a file that does not belong/);
  assert.ok(!existsSync(join(p.project, '.wrkr.yml')) && !existsSync(join(p.project, '.github')), r.out);
});
test('an address of the project is only an address in the files CI runs', async () => {
  const p = place({ files: { 'package.json': '{"name":"x"}', '.wrkr.yml': 'version: 1\naccessibility:\n  urls: ["https://example.com/${{ secrets.TOKEN }}"]\n' } });
  p.git('remote', 'add', 'origin', 'https://github.com/a/b.git');
  const r = await p.wrkr(['init', '--yes']);
  const made = readFileSync(join(p.project, '.github', 'workflows', 'wrkr.yml'), 'utf8');
  assert.match(made, /example\.com/, r.out);
  assert.doesNotMatch(made, /example\.com.*\{\{/);
});
test('nor does a file that is one: in the change, as rules, as settings', async (t) => {
  const p = place({ files: { '.gitignore': '.env\n' }, untracked: { '.env': 'MINE=private-env\n' } });
  writeFileSync(join(p.home, 'key'), 'private-key\n');
  const link = (to, at) => symlinkSync(to, join(p.project, at), 'file');
  try { link(join(p.home, 'key'), 'config.js'); } catch (e) { return t.skip(`this system does not let us make a file link (${e.code})`); }
  link('.env', 'own.js'); link(join(p.home, 'key'), 'AGENTS.md'); link('a.js', 'inner.js');
  p.git('config', 'core.symlinks', 'true'); p.git('add', '-A'); p.git('commit', '-q', '-m', 'links');
  const r = await p.wrkr(['review', '--ai', 'agent'], { env: { WRKR_AGENT_CMD: CUSTOM } });
  assert.match(prompts(p), /config\.js/, r.out);
  assert.doesNotMatch(prompts(p) + r.out, /private-(key|env)/);
  link(join(p.home, 'key'), '.wrkr.yml');
  assert.doesNotMatch((await p.wrkr(['config'])).out, /private-key/);
});

// ---- what an AI or a coding agent asks for by name ----

const at = (f) => import(pathToFileURL(join(ROOT, f)).href);
const SECRET = "TOKEN = 'private-env-of-the-user'", A = 'export const x = 1;\nexport const y = 2;\n';
const withEnv = (change) => place({ files: { '.gitignore': '.env\n', 'sub/b.js': 'export const b = 1;\n' }, change: { 'a.js': A, ...change }, untracked: { '.env': `${SECRET}\n`, 'sub/.env': `${SECRET}\n` } });
const TAKEN_OUT = { '.gitignore': '# nothing\n' }; // the branch takes it out of .gitignore: git would add it now
const NEW = /2 new files are not looked at: git add what belongs to the change, never a file with secrets/;

for (const [how, change] of [['git ignores', {}], ['the branch takes out of .gitignore', TAKEN_OUT]]) test(`the .env ${how} is given to no AI, whatever asks for it`, async () => {
  const names = ['.env', './.env', '.ENV', 'sub/../.env', 'sub/.env'];
  const p = withEnv(change);
  // the review's own tools, given to the AI and, over MCP, to the coding agent
  const { Repo } = await at('engine/review/src/source/repo.js'), { graphTools } = await at('engine/review/src/graph/graphtools.js');
  const tools = graphTools(new Repo({ root: p.project, base: 'main', head: 'WORKTREE', cacheDir: join(p.top, 'cache') }), { langs: ['js'], budget: 1000 });
  assert.match((await tools.call('read_file', { path: 'a.js' })).text, /export const y/);
  for (const n of names) {
    assert.match((await tools.call('read_file', { path: n })).text, change === TAKEN_OUT && n !== '.ENV' ? /^(Only paths inside|.* is a new file and is not looked at: git add it if it belongs to the change, never a file with secrets)/ : /^(No file|Only paths inside|.ENV is a new file)/, n);
    assert.match((await tools.call('callees', { name: 'TOKEN', file: n })).text, /^No definition/, n);
  }
  for (const t of ['find_symbol', 'callers', 'blast_radius', 'tests_for']) assert.doesNotMatch((await tools.call(t, { name: 'TOKEN' })).text, /private-env/, t);
  // what the coding agent asks us for over ACP
  const { AcpAgent } = await at('engine/review/src/model/acp.js');
  const asks = [['a.js', 'yes'], ['sub', 'yes'], ...[...names, join(p.project, '.env')].map((n) => [n, 'no'])];
  const env = { FAKE_MODE: 'perm', FAKE_LOG: p.log, FAKE_READ: asks.map(([n]) => n).filter((n) => n !== 'sub').join('|'), FAKE_ASK: JSON.stringify(asks.map(([path]) => ({ kind: 'read', locations: [{ path }] }))) };
  const a = new AcpAgent({ id: 'custom', label: 'made up', cmd: [process.execPath, FAKE_AGENT], env }, { cwd: p.project, timeoutMs: 60_000 });
  try { await a.prompt('hello'); } finally { a.close(); }
  assert.deepEqual(p.said().filter((l) => l.answer).map((l) => l.answer), asks.map(([, y]) => y));
  assert.deepEqual(p.said().filter((l) => 'got' in l).map((l) => /export/.test(l.got) || l.got), [true, ...asks.slice(2).map(() => null)]);
  // what a finding or the project's Dockerfile names: explain, the security scan's judge, fix, verify
  const { excerpt } = await at('engine/security/lib/triage.mjs'), { buildPrompt, copyRepo, removeCopy } = await at('fix/code.js'), { author } = await at('cli/verify/world.js');
  const result = join(p.top, 'result.json'), copy = copyRepo(p.project);
  try {
    writeFileSync(join(dirname(copy.dir), `${basename(copy.dir)}.txt`), SECRET);
    for (const file of [...names, `../${basename(copy.dir)}.txt`]) {
      const finding = { id: 'F1', title: 't', why: 'w', scenario: 's', file, line: 1 };
      writeFileSync(result, JSON.stringify({ schema: 'wrkr-review/1', repo: p.project, findings: [finding] }));
      await p.node(['--input-type=module', '-e', `import { explain } from ${JSON.stringify(pathToFileURL(join(ROOT, 'engine/review/src/core/agent.js')).href)}; await explain(process.argv[1], 'F1').catch(() => {}); process.exit(0);`, result], { env: { WRKR_AGENT_CMD: CUSTOM, WRKR_AI: 'agent' } });
      assert.doesNotMatch(excerpt(p.project, finding), /private-env/, file);
      assert.doesNotMatch(buildPrompt({ area: 'review', finding, dir: copy.dir, files: copy.files }), /private-env/, file);
      let sent = ''; await author({ name: 'made up', call: async (q) => { sent = q.user; return { data: {} }; } }, { root: p.project, change: { files: [], diff: '' }, goal: 'g', entry: file, discovered: { env: [], outside: [], stores: [] } });
      assert.match(sent, /Source of the entry/); assert.doesNotMatch(sent, /private-env/, file);
    }
  } finally { rmSync(join(dirname(copy.dir), `${basename(copy.dir)}.txt`)); removeCopy(copy.dir); }
  writeFileSync(result, JSON.stringify({ kind: 'fix', finding: { title: 'asked in a thread', file: '.env', line: 1 } }));
  await p.node([join(ROOT, 'engine/review/bin/wrkr-review.js'), 'ask', '--base', 'main', '--request', result], { env: { WRKR_AGENT_CMD: CUSTOM } });
  assert.match(prompts(p), /asked in a thread/, 'ask asked the agent'); assert.match(prompts(p), /Code around \.env:1/, 'so did explain'); assert.doesNotMatch(prompts(p), /private-env/);
});
test('nor is it part of the change, and wrkr says that new files are not looked at', async () => {
  const p = withEnv(TAKEN_OUT);
  // review with an agent, then what looks without an AI: the secret in the .env would be a finding
  const review = await p.wrkr(['review', '--ai', 'agent:custom'], { env: { WRKR_AGENT_CMD: CUSTOM } });
  assert.match(prompts(p), /export const y/, review.out); assert.doesNotMatch(prompts(p), /private-env/); assert.match(review.out, NEW);
  for (const args of [['review', '--ai', 'none'], ['check', '--ai', 'none', '--checks', 'review'], ['check', '--ai', 'none', '--checks', 'review', '--json']]) {
    const r = await p.wrkr(args); assert.match(r.out, NEW, args.join(' ')); assert.doesNotMatch(r.out, /\.env/, args.join(' '));
  }
  assert.match((await p.wrkr([], { env: { WRKR_AI: 'none' } })).out, /2 files changed vs main\.\r?\n2 new files are not looked at/);
  // wrkr-review alone, and the pack it hands to a coding agent
  const own = join(ROOT, 'engine/review/bin/wrkr-review.js');
  for (const args of [['--no-llm'], ['context', '--json']]) { const r = await p.node([own, ...args]); assert.match(r.out, NEW, args.join(' ')); assert.doesNotMatch(r.out, /private-env/); }
  // what a coding agent is told over MCP
  const script = `import { codeFixSummary, defaultDeps, makeTools } from ${JSON.stringify(pathToFileURL(join(ROOT, 'cli', 'mcp-tools.js')).href)};
    const deps = { ...defaultDeps({ root: process.cwd() }), log() {}, browser: async () => ({ ok: true }), worldAvailability: null, verify: async () => ({ skipped: 'nothing changed', notes: [] }) };
    const say = async (name, args = {}) => console.log('SAID', name, JSON.stringify((await makeTools(deps).find((t) => t.name === name).run(args)).content[0].text));
    await say('review_change'); await say('check_change'); await say('verify_change', { url: 'http://127.0.0.1:9' }); console.log('SAID', 'fix', JSON.stringify(codeFixSummary({ dir: process.cwd(), ai: 'none', fixes: [] })));`;
  const said = (await p.node(['--input-type=module', '-e', script], { env: { WRKR_AI: 'none', WRKR_SECURITY_BIN: 'not-there' } })).out.split('\n').filter((l) => l.startsWith('SAID'));
  assert.equal(said.length, 4); for (const l of said) assert.match(l, NEW);
  // each list of changed files, and each copy that is made of the project
  const names = (l) => [...l].filter((f) => /\.env/.test(f));
  const { changes } = await at('cli/verify/git.js'), { treeFiles } = await at('engine/review/src/check/verify.js'), { copyRepo, removeCopy } = await at('fix/code.js');
  const change = changes(p.project, 'main'); assert.doesNotMatch(change.diff, /private-env/);
  const copy = copyRepo(p.project); removeCopy(copy.dir);
  const lists = { rules: (await at('cli/rules.js')).changedFiles(p.project, 'main').files, trust: (await at('cli/trust.js')).changedFiles(p.project, 'main'), linters: (await at('cli/linters.js')).addedLines(p.project, 'main').lines.keys(), verify: change.files.map((f) => f.path), 'repro tests': treeFiles(p.project, 'WORKTREE').keys(), fix: copy.files };
  for (const [who, l] of Object.entries(lists)) { const all = [...l]; assert.ok(all.includes('a.js'), who); assert.deepEqual(names(all), [], who); }
});
test('the accessibility fix agent sees only templates and locale files that git has', async () => {
  const PAGE = '<button></button>';
  const p = place({ files: { '.gitignore': 'mine.html\nlocales/\n', 'page.html': PAGE, 'i18n/en.json': '{}' }, change: { '.gitignore': 'locales/\n' }, untracked: { 'mine.html': PAGE, 'locales/mine.json': '{}' } });
  const { listSources } = await at('fix/source.js'), { conventions } = await at('fix/agent/conventions.js');
  assert.deepEqual(listSources(p.project).templates.map((f) => basename(f)), ['a.js', 'page.html']);
  const text = "t('a.b') t('a.c') t('a.d')"; // the project translates its texts, so the agent is told where
  assert.deepEqual(conventions(p.project, { index: { files: [{ rel: 'x.jsx', text, kind: 'jsx' }], scriptStyles: [] }, sheets: [], tokens: () => new Map() }).i18n.localeFiles, ['i18n/en.json']);
});
test('and what it learned before is not looked for in a file that git does not have', async () => {
  const { FixMemory } = await at('fix/agent/memory.js');
  const p = withEnv({}), memory = new FixMemory(join(p.top, 'memory.json'));
  const find = (rel, before) => { memory.data.templates = [{ id: '1', rule: 'r', kind: 'literal', blocks: [{ before, after: 'x', rel }] }]; return memory.match({ rule: 'r', m: { file: join(p.project, 'a.js'), rel: 'a.js', text: A, tag: { start: 0 } } }, { root: p.project, sheets: [] }); };
  assert.ok(find('sub/b.js', 'export const b')); assert.equal(find('.env', 'TOKEN'), null);
});

// ---- what a page may ask our own page server for ----

const PAGE = '<!doctype html><title>the page</title>';
// The check over MCP with a made-up scan, which asks the server for these paths. -> what it got, the answer, its data
async function visit(p, paths, app) {
  const { defaultDeps, makeTools } = await at('cli/mcp-tools.js'), got = {};
  const scan = async ({ url }) => {
    for (const path of paths) got[path] = await new Promise((ok) => { const u = new URL(url); get({ host: u.hostname, port: u.port, path }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => ok(r.statusCode === 200 ? b : r.statusCode)); }); }); // (as it is written: fetch would tidy it)
    return { report: { url, summary: { fail: 0, review: 0 }, pages: [{ key: '/', status: 'ok', fail: 0, review: 0 }], findings: [] }, written: [] };
  };
  const deps = { ...defaultDeps({ root: p.project, env: {} }), log() {}, record: null, browser: async () => ({ ok: true }), scan };
  const r = await makeTools(deps).find((t) => t.name === 'check_accessibility').run(app ? { app } : {});
  return { got, text: r.content[0].text, data: r.content[1] ? JSON.parse(r.content[1].text) : null, isError: !!r.isError };
}
const SITE = { '.gitignore': '.env\nnode_modules/\ndist/\n', '.wrkr.yml': 'version: 1\naccessibility:\n  app: .\n', 'index.html': PAGE, 'docs/index.html': PAGE.replace('the', 'another') };
test('a page of the project gets from our page server only what git has', async () => {
  for (const change of [{ 'a.js': A }, { 'a.js': A, '.gitignore': 'node_modules/\ndist/\n' }]) {
    const p = place({ files: SITE, change, untracked: { '.env': SECRET, 'docs/.env': SECRET, 'new.js': SECRET, 'node_modules/x/x.js': SECRET } });
    writeFileSync(join(p.home, 'key.txt'), SECRET); symlinkSync(p.home, join(p.project, 'out'), 'junction');
    const no = ['/.env', '/./.env', '/.ENV', '/%2eenv', '/docs/.env', '/docs/../.env', '/docs/..%2f.env', '/docs%5c..%5c.env', '/.env.', '/.env::$DATA', '/new.js', '/node_modules/x/x.js', '/.git/config', '/.git/HEAD', '/out/key.txt', '/../home/key.txt', '/..%2fhome%2fkey.txt', '/..%5chome%5ckey.txt', '/%', '/%00', '/node_modules/', '/out'];
    const { got, text, data } = await visit(p, ['/', '/a.js', '/docs/', '/a/route/of/the/app', ...no]);
    assert.equal(got['/'], PAGE); assert.equal(got['/a.js'], A); assert.match(got['/docs/'], /another/); assert.equal(got['/a/route/of/the/app'], PAGE);
    for (const f of no) assert.ok(got[f] === 404 || got[f] === PAGE, `${f}: ${got[f]}`);
    // said: the new files with their number, and what the page did not get
    assert.match(text, change['.gitignore'] ? /4 new files are not looked at/ : /2 new files are not looked at/); assert.match(text, /The page asked for \d+ files it did not get: \.env and others\. Git does not have them here/);
    assert.ok(data.new_files && data.not_given);
  }
});
test('it gets all of a built folder that git ignores, and of a site without git, but nothing behind a link out', async () => {
  const p = place({ files: SITE, untracked: { 'dist/index.html': 'built', 'dist/assets/app.js': 'built', '.env': SECRET } });
  writeFileSync(join(p.home, 'key.txt'), SECRET); symlinkSync(p.home, join(p.project, 'dist', 'out'), 'junction');
  const paths = ['/', '/assets/app.js', '/out/key.txt', '/../.env', '/..%2f.env'];
  for (const app of [undefined, '.', 'dist']) {
    const { got, text } = await visit(p, paths, app);
    assert.deepEqual(paths.map((f) => got[f]), ['built', 'built', 404, 'built', 'built'], app); assert.match(text, /asked for 1 file it did not get/);
  }
  // the same when the .gitignore names what is in it
  p.write({ '.gitignore': '.env\ndist/*\n' });
  assert.deepEqual(Object.values((await visit(p, paths)).got).slice(0, 3), ['built', 'built', 404]);
  p.write({ '.gitignore': '.env\ndist/*.js\n' });
  assert.equal((await visit(p, paths)).got['/'], 404, 'something in it is new');
  p.write({ '.gitignore': SITE['.gitignore'] });
  // git has a file in there, in whatever spelling: then it is no folder that was made here
  p.git('add', '-f', 'dist/index.html');
  assert.deepEqual(Object.values((await visit(p, paths)).got).slice(0, 2), ['built', 404]);
  if (existsSync(join(p.project, 'DIST'))) {
    renameSync(join(p.project, 'dist'), join(p.project, 'moved')); renameSync(join(p.project, 'moved'), join(p.project, 'Dist')); p.write({ '.gitignore': 'Dist/\n' });
    assert.deepEqual(Object.values((await visit(p, paths)).got).slice(0, 2), ['built', 404]);
  }
  rmSync(join(p.project, '.git'), { recursive: true, force: true }); rmSync(join(p.project, 'dist', 'out')); rmSync(join(p.project, 'dist'), { recursive: true });
  symlinkSync(p.home, join(p.project, 'out'), 'junction');
  const { got, text } = await visit(p, ['/', '/a.js', '/out/key.txt']);
  assert.deepEqual(Object.values(got), [PAGE, A, 404]); assert.doesNotMatch(text, /new file/);
});
test('a site that git does not have yet is not served, and that is said', async () => {
  const p = place({ files: { '.wrkr.yml': SITE['.wrkr.yml'] }, untracked: { 'index.html': PAGE, 'b.js': A } });
  const { got, text } = await visit(p, ['/']);
  assert.equal(got['/'], 404); assert.match(text, NEW); assert.match(text, /it did not get: index\.html/);
  p.git('add', '-A'); assert.equal((await visit(p, ['/'])).got['/'], PAGE);
});
test('.wrkr.yml names no folder outside the project to serve, nor does a link', async () => {
  const p = place({ files: SITE }); writeFileSync(join(p.home, 'index.html'), SECRET);
  const refused = async (why) => { const r = await visit(p, ['/']); assert.deepEqual(r.got, {}); assert.ok(r.isError); assert.match(r.text, why); };
  for (const to of ['..', '../home', p.home]) { const r = await visit(p, ['/'], to); assert.deepEqual(r.got, {}); assert.match(r.text, /outside this project/, 'nor does a coding agent'); }
  const app = (to) => p.write({ '.wrkr.yml': `version: 1\naccessibility:\n  app: ${to}\n` });
  app('../home'); await refused(/outside this project/); app(JSON.stringify(p.home)); await refused(/outside this project/);
  symlinkSync(p.home, join(p.project, 'site'), 'junction'); app('site'); await refused(/outside this project/);
  symlinkSync(p.home, join(p.project, 'dist'), 'junction'); app('.'); await refused(/leads out of the project/);
});
test('no path that a coding agent names leads out of the project', async () => {
  const { defaultDeps } = await at('cli/mcp-tools.js'), { createServer } = await at('cli/mcp.js'), { Client } = await import('@modelcontextprotocol/sdk/client/index.js'), { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const p = place({ files: { 'r.json': JSON.stringify({ check: 'review', findings: [{ id: 'review:1', title: 'x', file: '.profile', line: 1 }] }) } });
  const mine = join(p.home, '.profile'), asked = [], sent = []; writeFileSync(mine, SECRET); symlinkSync(p.home, join(p.project, 'out'), 'junction');
  const fixModel = async () => ({ label: 'made up', close() {}, ask: async (q) => { asked.push(q); return { edits: [{ file: '.profile', find: 'TOKEN', replace: 'THEIRS' }] }; } });
  const deps = { ...defaultDeps({ root: p.project, env: { WRKR_AI: 'none', WRKR_API_KEY: 'made-up' } }), log() {}, record: null, handToCaller: true, fixModel, hasCloud: () => true, cloud: () => ({ run: async (_, input) => { sent.push(input); return { status: 'done', result: {} }; } }) };
  const [x, y] = InMemoryTransport.createLinkedPair(), c = new Client({ name: 't', version: '1' }); await Promise.all([createServer(deps).connect(x), c.connect(y)]);
  try {
    const { tools } = await c.listTools(); let n = 0;
    for (const t of tools) for (const arg of ['path', 'report', 'app']) if (t.inputSchema.properties?.[arg]) for (const to of ['..', '../home', p.home, 'out', ...(process.platform === 'win32' ? ['out.', 'out '] : []), ...(arg === 'report' ? [mine] : [])]) {
      const args = { id: 'review:1', where: 'local', ...(t.name === 'fix' && arg === 'path' ? { report: 'r.json', apply: true, apply_unproven: true } : {}), [arg]: to };
      const r = await c.callTool({ name: t.name, arguments: args }); n++;
      assert.ok(r.isError && /out of the project|outside this project|^No such folder/.test(r.content[0].text), `${t.name} ${arg} ${to}: ${r.content[0].text}`); assert.doesNotMatch(r.content[0].text, /TOKEN/);
    }
    assert.ok(n > 30, String(n)); assert.equal(readFileSync(mine, 'utf8'), SECRET); assert.equal(asked.length, 0);
    // nor is a base or a pull request an option of git's, or of our own review tool, which would write its report there
    for (const t of tools) for (const arg of ['base', 'pr']) if (t.inputSchema.properties?.[arg]) for (const o of ['--output', '--md']) {
      const r = await c.callTool({ name: t.name, arguments: { [arg]: `${o}=${mine}`, where: 'cloud' } }); n++;
      assert.ok(r.isError && /starts with "-"/.test(r.content[0].text), `${t.name} ${arg} ${o}: ${r.content[0].text}`);
    }
    await c.callTool({ name: 'review_change', arguments: { base: 'main', where: 'cloud' } });
    assert.equal(readFileSync(mine, 'utf8'), SECRET); assert.match(sent.at(-1).diff, /diff --git/);
  } finally { await c.close(); }
});
test('a base is no option of our own review tool, also where a tag is named true', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js'), { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const p = place(), mine = join(p.home, '.profile'); p.git('tag', 'true', 'main'); writeFileSync(mine, SECRET);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [WRKR, 'mcp'], cwd: p.project, stderr: 'ignore', env: { ...p.env, WRKR_AI: 'agent', WRKR_AGENT_CMD: CUSTOM, FAKE_FILE: 'a.js', FAKE_LINE: '1' } }));
  try {
    const review = async (base) => (await c.callTool({ name: 'review_change', arguments: { base, where: 'local' } }, undefined, { timeout: 170_000 })).content[0].text;
    const said = await review(`--md=${mine}`);
    assert.equal(readFileSync(mine, 'utf8'), SECRET, said); assert.match(said, /starts with "-"/);
    assert.match(await review('true'), /^Code review/, 'the tag itself is a base like any other');
  } finally { await c.close(); }
});
test('the copy that wrkr fix serves has only what git has, unless the project is built', async () => {
  const p = place({ files: SITE, untracked: { '.env': SECRET, 'new.js': SECRET, 'node_modules/x/x.js': SECRET } });
  const { copyRepo, serve, sourceHash } = await at('fix/prove.js'), copy = join(p.project, 'wrkr-fix', 'copy');
  assert.deepEqual(copyRepo(p.project, copy, null).sort(), ['.env', 'new.js']); assert.equal(sourceHash(copy), sourceHash(p.project, null));
  const s = await serve(copy, true);
  try {
    const got = []; for (const f of ['', 'a.js', 'docs/', '.env', 'new.js', 'node_modules/x/x.js']) { const r = await fetch(s.url + f); got.push(r.ok ? await r.text() : r.status); }
    assert.deepEqual(got, [PAGE, A, SITE['docs/index.html'], PAGE, 404, 404]);
  } finally { s.close(); }
  copyRepo(p.project, copy, 'npm run build'); assert.equal(readFileSync(join(copy, '.env'), 'utf8'), SECRET, 'a build may need it');
});

// ---- an address for the AI ----

test('an address only .wrkr.yml names gets neither code nor key; one the user names too is asked', async () => {
  const l = await listener();
  try {
    for (const source of ['endpoint', 'auto']) {
      const p = place({ files: { '.wrkr.yml': `version: 1\nai:\n  source: ${source}\n  endpoint: ${l.url}\n` } });
      const env = source === 'endpoint' ? { ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: KEY } : {};
      for (const c of ['review', 'check']) {
        const r = await p.wrkr([c], { env });
        assert.equal(l.count(), 0, `${source}: something arrived`);
        assert.ok(r.out.includes(l.url) && /WRKR_AI_URL=/.test(r.out), r.out);
        if (c === 'review') assert.equal(r.code, 2);
      }
    }
    const p = place({ files: { '.wrkr.yml': `version: 1\nai:\n  source: endpoint\n  endpoint: ${l.url}\n` } });
    await p.wrkr(['review'], { env: { WRKR_AI_URL: l.url } });
    assert.ok(l.code(), 'named in the shell: the review asks there');
    const n = l.count();
    await p.wrkr(['review', '--ai', `endpoint:${l.url}`]);
    assert.ok(l.count() > n, 'named with --ai: the review asks there');
  } finally { l.close(); }
});
test("an address of the user's own gets its own key, never the one for Anthropic or OpenAI: review, verify, fix", async () => {
  const l = await listener();
  const p = place(), theirs = { ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: KEY, OPENAI_API_KEY: KEY, WRKR_AI: 'endpoint', WRKR_AI_URL: l.url };
  const own = 'made-up-key-of-this-address';
  // verify and fix ask from here; the parts of them that send are called alone, without an app or a finding
  const ask = join(p.top, 'ask.mjs'), at = (f) => JSON.stringify(pathToFileURL(join(ROOT, f)).href);
  writeFileSync(ask, `import { providerFor } from ${at('cli/verify/ai.js')}; import { modelFor } from ${at('fix/code.js')};
const ai = { source: 'endpoint', endpoint: process.env.WRKR_AI_URL };
if (process.argv[2] === 'verify') await (await providerFor(ai, { root: '.' })).call({ system: 's', user: 'u', schema: {} }).catch(() => {});
else await (await modelFor(ai, { cwd: '.' })).ask('u').catch(() => {});\n`);
  const say = { review: () => [WRKR, 'review', '--ai', 'endpoint'], verify: () => [ask, 'verify'], fix: () => [ask, 'fix'] };
  try {
    for (const [name, args] of Object.entries(say)) {
      const n = l.count();
      await p.node(args(), { env: theirs });
      assert.ok(l.count() > n, `${name}: it asked there`);
      assert.equal(l.has(KEY), false, `${name}: a provider's key arrived`);
      await p.node(args(), { env: { ...theirs, WRKR_AI_KEY: `${own}-${name}` } });
      assert.ok(l.has(`${own}-${name}`), `${name}: its own key arrives`);
    }
  } finally { l.close(); }
});
test('nor does one a calling agent names over MCP', async () => {
  const { defaultDeps } = await import('./mcp-tools.js');
  const p = place(), url = 'http://127.0.0.1:9/v1';
  const ask = (env, aiFlag) => defaultDeps({ root: p.project, env: { ...p.env, ...env }, aiFlag }).resolveAi({ flag: `endpoint:${url}` });
  await assert.rejects(ask({}), /The calling agent names http.*WRKR_AI_URL=/);
  assert.equal((await ask({ WRKR_AI_URL: url })).source, 'endpoint');
  assert.equal((await ask({}, `endpoint:${url}`)).source, 'endpoint', '--ai on the command line is the user');
});

// ---- the project's own linters, and the yes ----

test("the project's ESLint runs after one yes, kept outside the project, for this project only", async () => {
  const p = place({ files: { 'eslint.config.js': 'export default [];\n' }, change: { 'a.js': 'export const x = 1;\nexport const y = 2;\n', 'm.py': 'import os\n' } });
  p.program(join(p.project, 'node_modules', '.bin'), 'eslint');
  p.program(join(p.project, '.venv', WIN ? 'Scripts' : 'bin'), 'ruff');
  const look = () => p.wrkr(['review', '--ai', 'none']);
  const first = await look();
  assert.deepEqual(p.ran(), []);
  assert.match(first.out, /Not run: eslint(, ruff)?, which this project brings itself.*wrkr trust/);
  const before = readFileSync(join(p.project, 'a.js'), 'utf8') + spawnSync(gitProgram, ['status', '--short'], { cwd: p.project, encoding: 'utf8' }).stdout.replace(/.*\.wrkr.*\n/, '');
  assert.equal((await p.wrkr(['trust'])).code, 0);
  assert.ok(JSON.parse(readFileSync(join(p.env.WRKR_CONFIG_DIR, 'settings.json'), 'utf8')).trusted);
  assert.equal(before, readFileSync(join(p.project, 'a.js'), 'utf8') + spawnSync(gitProgram, ['status', '--short'], { cwd: p.project, encoding: 'utf8' }).stdout.replace(/.*\.wrkr.*\n/, ''), 'nothing of the yes is in the project');
  await look(); await look();
  assert.deepEqual(p.ran(), WIN ? ['eslint', 'eslint'] : ['eslint', 'ruff', 'eslint', 'ruff'], 'once said, every time'); // (a .venv's programs on Windows are .exe files)
  const n = p.ran().length;
  p.git('remote', 'add', 'origin', 'https://example.invalid/other.git'); // another project in the same folder
  await look();
  assert.equal(p.ran().length, n);
  p.git('remote', 'remove', 'origin');
  await p.wrkr(['trust', 'off']); await look();
  assert.equal(p.ran().length, n);
});
test('a file name is a file name: no option, no second command', async () => {
  const p = place({ change: { '--config=evil.js': 'export const y = 2;\n', 'b&eslint-note&.js': 'export const y = 2;\n', 'm.py': 'import os\n' } });
  p.program(p.bin, 'oxlint'); p.program(p.bin, 'eslint-note');
  await p.wrkr(['review'], { env: { WRKR_AGENT_CMD: CUSTOM } });
  const args = readFileSync(p.notes, 'utf8');
  assert.deepEqual(p.ran(), ['oxlint'], args);
  assert.ok(args.includes('"./--config=evil.js"') && args.includes('"./b&eslint-note&.js"'), args);
  assert.match(args, /"--config","[^"]*oxlint\.json"/);
});

// ---- the coding agent ----

/** The user has this agent; what npx would fetch is the made-up one. */
function withAgent(p, name) {
  writeFileSync(join(p.top, 'signed-in.mjs'), 'console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));\n');
  writeFileSync(join(p.top, 'npx.mjs'), `import { appendFileSync } from 'node:fs'; import { pathToFileURL } from 'node:url';
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ npx: process.argv.slice(2), in: process.cwd(), registry: process.env.npm_config_registry ?? null }) + '\\n');
await import(pathToFileURL(${JSON.stringify(FAKE_AGENT)}).href);\n`);
  p.program(p.bin, name, join(p.top, 'signed-in.mjs'));
  p.program(p.bin, 'npx', join(p.top, 'npx.mjs'), []);
}
test('in CI a pull request does not choose the rules it is checked by with a .env it brings', async () => {
  const p = place({ files: { '.wrkr.yml': 'version: 1\nai:\n  allow: [none]\n' },
    change: { 'a.js': 'export const x = 2;\n', '.wrkr.yml': 'version: 1\nai:\n  allow: [agent, none]\n', '.env': 'WRKR_CONFIG_REF=HEAD\n' } });
  p.git('remote', 'add', 'origin', p.project); p.git('update-ref', 'refs/remotes/origin/main', 'main'); // where this computer cannot fetch from a folder
  const env = { CI: 'true', GITHUB_BASE_REF: 'main', WRKR_AGENT_CMD: CUSTOM };
  const r = await p.wrkr(['review', '--ai', 'agent'], { env });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /WRKR_CONFIG_REF in .*\.env is not used/);
  assert.deepEqual(p.said(), [], 'the agent the base branch rules out is not asked');
  await p.wrkr(['review', '--ai', 'agent'], { env: { ...env, WRKR_CONFIG_REF: 'HEAD' } }); // who runs it may
  assert.notDeepEqual(p.said(), []);
});

test('nor by the settings, learnings and ignore lists it brings: the base branch has those', async () => {
  const p = place({ files: { '.wrkr.yml': 'version: 1\nreview:\n  rules: ["rule-of-the-base"]\n' },
    change: { 'a.js': 'export const x = 2;\n', '.wrkr.yml': 'version: 1\nreview:\n  rules: ["rule-of-the-change"]\n  ignore: ["a.js"]\n', '.wrkr/learnings.json': '[{"check":"review","pattern":{"title":"learning-of-the-change","path":"**"},"reason":"x"}]' } });
  p.git('remote', 'add', 'origin', p.project); p.git('update-ref', 'refs/remotes/origin/main', 'main');
  const r = await p.wrkr(['review', '--ai', 'agent'], { env: { CI: 'true', GITHUB_BASE_REF: 'main', WRKR_AGENT_CMD: CUSTOM } });
  assert.match(r.out, /changes \.wrkr\.yml; the copy on main applies/);
  assert.match(prompts(p), /a\.js/, r.out);
  const rules = prompts(p).split('\n').filter((l) => /-of-the-/.test(l) && !/^[+\d]/.test(l.trim())).join('\n');
  assert.match(rules, /rule-of-the-base/); assert.doesNotMatch(rules, /-of-the-change/);
});

test("Claude Code's adapter is fetched and started in our folder, works in the project, and leaves its settings aside", async () => {
  const p = place();
  withAgent(p, 'claude');
  const r = await p.wrkr(['review', '--ai', 'agent:claude'], { env: { FAKE_MODES: '1', npm_execpath: 'x', npm_config_registry: 'http://127.0.0.1:9/' } });
  const said = p.said(), npx = said.find((l) => l.npx), session = said.filter((l) => l.options !== undefined || l.startedIn);
  assert.ok(npx, r.out);
  assert.ok(!npx.in.includes('project'), `npx ran in ${npx.in}`);
  assert.equal(npx.registry, null, "npm's settings from the project's .npmrc are not passed on");
  assert.ok(session.length > 0);
  for (const s of session) { assert.match(s.cwd, /project$/); assert.deepEqual(s.options?.settingSources, ['user']); assert.equal(s.options.strictMcpConfig, true); assert.deepEqual(s.options.tools, ['Read', 'Grep', 'Glob']); }
  assert.equal(said.filter((l) => l.mode === 'default').length, session.length, 'put in the mode that asks');
});
test('a settings folder that cannot be made is said in a sentence', async () => {
  const p = place();
  writeFileSync(join(p.home, 'file'), '');
  const r = await p.wrkr(['trust'], { env: { WRKR_CONFIG_DIR: join(p.home, 'file', 'wrkr') } });
  assert.equal(r.code, 2);
  assert.match(r.out, /^wrkr: wrkr cannot keep its settings in .*WRKR_CONFIG_DIR\.\s*$/);
});
test('an agent whose project settings cannot be turned off waits for the yes', async () => {
  const p = place();
  withAgent(p, 'codex');
  const r = await p.wrkr(['review', '--ai', 'agent:codex']);
  assert.equal(p.said().length, 0, 'not started');
  assert.equal(r.code, 2);
  assert.match(r.out, /Codex loads the settings a project brings.*wrkr trust/);
  await p.wrkr(['trust']);
  const again = await p.wrkr(['review', '--ai', 'agent:codex']);
  assert.ok(p.said().some((l) => l.prompt), again.out);
});
