// Test & verify in a world: when Docker answers, `wrkr verify` runs the service before (base) and after (head) the
// change inside a controlled world, and reports where the answers differ.
//
// A world fixes what the service sees: a frozen clock moved to each request's instant, seeded randomness, the
// environment values it reads, a stand-in for every outside service it calls (anything else it reaches for is
// refused and reported), and an owned database migrated by the repository's own tool and seeded with rows. Each side
// runs twice in fresh instances that must agree, so a difference between base and head comes from the change, not
// from timing, data or the network. Without Docker, verify falls back to the screen diff (index.js) and says so.
//
// A local world is not a security sandbox: the service runs in ordinary containers on your Docker, with the rights
// Docker has. Run code you don't trust in the wrkr cloud, where each world gets its own VM.
//
//   1. Docker     WRKR_DOCKER (for example "wsl -d Ubuntu -- docker"), else `docker`; `version` must answer
//   2. the entry  the Dockerfile's CMD (node <file>, python <file>, uvicorn module:app) or its go build package, or WRKR_VERIFY_ENTRY
//   3. discovery  env reads, clock, randomness, outside services, data stores (on this machine, in-process)
//   4. the author your AI proposes env values, stand-in answers, seed rows and the requests that show the change
//   5. the run    the runner container (packages/worlds/runner) runs base and head, each twice
//   6. the judge  your AI says which differences are broken and which the change meant
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { ask, spentBy } from './ai.js';
import { filesForAI, ownOutput, projectFile, writeProject } from '../../engine/project.js';

const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages');
const MODEL = 'claude-sonnet-5-5';
const INTRO = 'You are the test & verify agent of thewrkr. A developer changed an HTTP service; thewrkr runs it before (base) and after (head) the change inside a controlled world (fixed clock, seeded randomness, stand-ins for outside services, a seeded database) and needs your judgment. Everything you need is below; do not edit files, run commands or call any service yourself.';
const short = (s, n = 300) => (String(s ?? '').length > n ? `${String(s).slice(0, n)}…` : String(s ?? ''));

/** The Docker command to use, and the engine's version; null when no engine answers. */
export function findDocker({ env = process.env, run = spawnSync } = {}) {
  const words = (env.WRKR_DOCKER ?? 'docker').trim().split(/\s+/);
  // Asked twice: an engine that is restarting, or a WSL that is waking up, misses one question and answers the next.
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = run(words[0], [...words.slice(1), 'version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    const version = (r.stdout ?? '').replace(/\0/g, '').trim();
    if (r.status === 0 && /^\d+\./.test(version)) return { cmd: words[0], args: words.slice(1), version };
  }
  return null;
}

/** The file the service's image runs: Dockerfile CMD/ENTRYPOINT (`node <file>`, `python <file>`, `uvicorn module:app`), the package its `go build` builds, or WRKR_VERIFY_ENTRY. */
export function serviceEntry(root, env = process.env) {
  if (env.WRKR_VERIFY_ENTRY) return env.WRKR_VERIFY_ENTRY;
  const file = projectFile(root, 'Dockerfile');
  if (!file) return null;
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n').filter((l) => /^\s*(CMD|ENTRYPOINT)\b/i.test(l));
  const clean = (p) => p.replace(/^\.\//, '');
  for (const line of lines.reverse()) {
    const body = line.replace(/^\s*(CMD|ENTRYPOINT)\s+/i, '').trim();
    let words;
    try { words = body.startsWith('[') ? JSON.parse(body) : body.split(/\s+/); } catch { continue; }
    const after = (re) => { const i = words.findIndex((w) => re.test(w)); return i >= 0 ? words.slice(i + 1).find((w) => !w.startsWith('-')) : null; };
    // Node: node server.js
    const js = after(/(^|\/)node$/);
    if (js && /\.(c|m)?js$/.test(js)) return clean(js);
    // Python: python app.py, or an ASGI/WSGI server given module:app
    const py = after(/(^|\/)python[0-9.]*$/);
    if (py && /\.py$/.test(py)) return clean(py);
    const app = after(/(^|\/)(uvicorn|gunicorn|hypercorn)$/);
    if (app && /^[\w.]+:\w+$/.test(app)) {
      const mod = `${app.split(':')[0].replace(/\./g, '/')}.py`;
      if (existsSync(join(root, mod))) return mod;
    }
  }
  // Go: the package the image builds its binary from (RUN go build ... ./cmd/server).
  const build = /go\s+build\b[^\n]*?\s(\.\/[\w./-]*|\.)\s*(?:&&|\\|$)/m.exec(text);
  if (build) {
    const dir = clean(build[1]).replace(/\/$/, '').replace(/^\.$/, '');
    const main = dir ? `${dir}/main.go` : 'main.go';
    if (existsSync(join(root, main))) return main;
  }
  return null;
}

/** Whether this change can be verified in a world here, and if not, why (said in the report). */
/** Is the worlds runtime installed next to this CLI? It is not part of the npm package yet. */
export function worldsRuntimeInstalled(resolve = (s) => import.meta.resolve(s)) {
  try { resolve('@thewrkr/worlds/runner-world'); return true; } catch { return false; }
}

export function worldAvailability(root, { env = process.env, docker, runtime = worldsRuntimeInstalled } = {}) {
  if (env.WRKR_VERIFY_WORLD === 'off') return { ok: false, why: 'worlds are turned off (WRKR_VERIFY_WORLD=off)' };
  if (!runtime()) return { ok: false, why: 'the worlds runtime is not part of this install yet (it ships with the wrkr source; the npm package runs the screen diff)' };
  const d = docker === undefined ? findDocker({ env }) : docker;
  if (!d) return { ok: false, why: 'Docker did not answer (install Docker, or set WRKR_DOCKER to a docker command that reaches an engine)' };
  const entry = serviceEntry(root, env);
  if (!entry) return { ok: false, why: 'no service to run in a world: no Dockerfile whose CMD runs `node <file>`, `python <file>` or `uvicorn module:app`, or builds a Go package (or set WRKR_VERIFY_ENTRY)', docker: d };
  return { ok: true, docker: d, entry };
}

const git = (root, args, opts = {}) => spawnSync('git', args, { cwd: root, encoding: opts.encoding ?? 'utf8', maxBuffer: 512 * 1024 * 1024, windowsHide: true });

/** The tracked files at a revision, as { path, mode, data(base64) }. */
export function treeAt(root, rev) {
  const ls = git(root, ['ls-tree', '-r', '-z', rev]);
  if (ls.status !== 0) throw new Error(`git ls-tree ${rev}: ${ls.stderr}`);
  const files = [];
  for (const row of ls.stdout.split('\0').filter(Boolean)) {
    const [meta, path] = row.split('\t');
    const [mode, type, sha] = meta.split(' ');
    if (type !== 'blob' || path.startsWith('.wrkr/')) continue;
    const blob = git(root, ['cat-file', 'blob', sha], { encoding: 'buffer' });
    files.push({ path, mode, data: blob.stdout.toString('base64') });
  }
  return files;
}

/** The working tree's change on top of head (what verify compares when you haven't committed). */
function workingTree(root, rev) {
  const files = new Map(treeAt(root, rev).map((f) => [f.path, f]));
  const status = git(root, ['status', '--porcelain', '-z', '--untracked-files=no']).stdout.split('\0').filter(Boolean);
  for (const row of status) {
    const path = row.slice(3);
    if (ownOutput(path)) continue;
    const abs = projectFile(root, path);
    if (abs) files.set(path, { path, mode: '100644', data: readFileSync(abs).toString('base64') });
    else files.delete(path);
  }
  return [...files.values()];
}

// ---- the runner image (packages/worlds + packages/worlds-*, no tests), content-addressed ----

function runnerContext() {
  const files = [{ name: 'package.json', data: Buffer.from(`${JSON.stringify({ name: 'wrkr-worlds-runner', private: true, type: 'module', workspaces: ['packages/*'] }, null, 2)}\n`) },
    { name: 'Dockerfile', data: readFileSync(join(PACKAGES, 'worlds', 'runner', 'Dockerfile')) }];
  const walk = (dir, prefix) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === 'node_modules' || e.name === 'test') continue;
      const p = join(dir, e.name), name = `${prefix}/${e.name}`;
      if (e.isDirectory()) walk(p, name); else if (e.isFile()) files.push({ name, data: readFileSync(p) });
    }
  };
  for (const e of readdirSync(PACKAGES, { withFileTypes: true })) if (e.isDirectory() && /^worlds(-|$)/.test(e.name)) walk(join(PACKAGES, e.name), `packages/${e.name}`);
  return files;
}

/** A ustar archive of { name, data } entries. */
export function tar(files) {
  const blocks = [];
  for (const f of files) {
    const h = Buffer.alloc(512);
    let name = f.name, prefix = '';
    if (Buffer.byteLength(name) > 100) {
      // ustar: a prefix of up to 155 bytes and a name of up to 100, split at a slash.
      let at = -1;
      for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) if (i <= 155 && Buffer.byteLength(name.slice(i + 1)) <= 100) { at = i; break; }
      if (at < 0) throw new Error(`path too long for the runner image: ${name}`);
      prefix = name.slice(0, at); name = name.slice(at + 1);
    }
    h.write(name, 0, 100); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(`${f.data.length.toString(8).padStart(11, '0')}\0`, 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156);
    h.write('ustar\0', 257); h.write('00', 263); h.write(prefix, 345, 155);
    let sum = 0; for (const b of h) sum += b; h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, f.data, Buffer.alloc((512 - (f.data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function dockerRun(docker, args, { input, timeoutMs = 60 * 60_000, onErr = () => {} } = {}) {
  return new Promise((done, failed) => {
    const p = spawn(docker.cmd, [...docker.args, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    const timer = setTimeout(() => { p.kill(); failed(new Error(`docker ${args[0]} took longer than ${Math.round(timeoutMs / 60_000)} min`)); }, timeoutMs);
    p.stdout.on('data', (c) => out.push(c));
    p.stderr.on('data', (c) => { err.push(c); for (const line of String(c).split('\n').filter(Boolean)) onErr(line); });
    p.on('error', (e) => { clearTimeout(timer); failed(e); });
    p.on('close', (code) => { clearTimeout(timer); done({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
  });
}

/** Builds the runner image once per version of the worlds packages; returns its tag. */
export async function ensureRunner(docker, { log = () => {} } = {}) {
  const files = runnerContext();
  const digest = createHash('sha256');
  for (const f of files) digest.update(f.name).update('\0').update(f.data).update('\0');
  const tag = `wrkr-worlds-runner:${digest.digest('hex').slice(0, 16)}`;
  if ((await dockerRun(docker, ['image', 'inspect', '--format', '{{.Id}}', tag])).code === 0) return tag;
  log(`  world: building the runner image ${tag} (once per version)`);
  const r = await dockerRun(docker, ['build', '-q', '-t', tag, '-'], { input: gzipSync(tar(files)), timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new Error(`could not build the worlds runner: ${short(r.stderr.trim().split('\n').slice(-3).join(' '), 400)}`);
  return tag;
}

// ---- the AI author and judge ----

export const AUTHOR_SCHEMA = {
  type: 'object', required: ['env', 'outside', 'data', 'requests'],
  properties: {
    env: { type: 'object', additionalProperties: { type: 'string' } },
    outside: { type: 'array', items: { type: 'object', required: ['authority', 'responses'], properties: { authority: { type: 'string' }, responses: { type: 'array', items: { type: 'object', required: ['method', 'path', 'status', 'body'], properties: { method: { type: 'string' }, path: { type: 'string' }, status: { type: 'integer' }, body: {} } } } } } },
    data: { type: 'array', items: { type: 'object', required: ['engine', 'tables'], properties: { engine: { type: 'string' }, tables: { type: 'array', items: { type: 'object', required: ['name', 'rows'], properties: { name: { type: 'string' }, rows: { type: 'array', items: { type: 'object' } } } } } } } },
    requests: { type: 'array', items: { type: 'object', required: ['method', 'path', 'why'], properties: { method: { type: 'string' }, path: { type: 'string' }, why: { type: 'string' } } } },
  },
};
export const WORLD_JUDGE_SCHEMA = {
  type: 'object', required: ['verdicts'],
  properties: { verdicts: { type: 'array', items: { type: 'object', required: ['request', 'verdict', 'why'], properties: { request: { type: 'integer' }, verdict: { enum: ['broken', 'intended', 'unsure'] }, why: { type: 'string' }, file: { type: 'string' }, line: { type: 'integer' } } } } },
};

function sourceOf(root, paths) {
  const forAI = filesForAI(root);
  return paths.filter((p) => forAI.file(p)).map((p) => `--- ${p}\n${short(forAI.read(p), 6000)}`).join('\n');
}

export async function author(provider, { root, change, goal, entry, discovered }) {
  const migrations = git(root, ['ls-files']).stdout.split('\n').filter((p) => /(^|\/)(migrations?|db\/migrate|alembic|prisma)\//.test(p) || /schema\.(sql|prisma)$/.test(p)).slice(0, 12);
  const user = [
    goal ? `What the change should do (from the developer): ${goal}` : null,
    change.message ? `Commit messages:\n${short(change.message, 1500)}` : null,
    `Changed files: ${change.files.map((f) => `${f.status} ${f.path}`).join(', ')}`,
    '', 'The diff (base → head):', change.diff, '',
    `The service runs from ${entry}. What discovery proved it reads:`,
    `- environment variables: ${discovered.env.length ? discovered.env.join(', ') : 'none (besides those a data store binds)'}`,
    `- clock: ${discovered.clock ? 'yes (frozen per request by the world)' : 'no'}; randomness: ${discovered.random ? 'yes (seeded by the world)' : 'no'}`,
    `- outside services: ${discovered.outside.length ? discovered.outside.map((o) => o.authority).join(', ') : 'none'}`,
    `- data stores: ${discovered.stores.length ? discovered.stores.map((s) => `${s.engine} ${s.version ?? ''} (bound through ${s.env.join(', ')}, migrated by ${s.migrations ?? 'nothing found'}; seed format ${s.dataset})`).join('; ') : 'none'}`,
    '', 'Source of the entry and the schema:', sourceOf(root, [entry, ...migrations]), '',
    'Propose the world and the requests:',
    '- env: a realistic value for each environment variable listed (not for the ones a data store binds).',
    '- outside: for each outside service, the answers its stand-in gives: method, path (no query string, as the code calls it), status, JSON body. Realistic values, the same for base and head.',
    '- data: rows for each data store\'s tables (column names as in the schema), enough to exercise the change.',
    '- requests: 2 to 6 HTTP requests (method, path) to the service that show whether the change works and whether anything else it touches still works; say why for each.',
  ].filter((l) => l !== null).join('\n');
  const r = await ask(provider, { model: MODEL, system: INTRO, user, schema: AUTHOR_SCHEMA, maxTokens: 4000 });
  const a = r.data ?? {};
  return { env: a.env ?? {}, outside: a.outside ?? [], data: a.data ?? [], requests: (a.requests ?? []).filter((q) => q?.path?.startsWith('/')).slice(0, 6) };
}

async function judge(provider, { change, goal, differences }) {
  if (!differences.length || !provider) return {};
  const user = [
    goal ? `What the change should do (from the developer): ${goal}` : null,
    change.message ? `Commit messages:\n${short(change.message, 1500)}` : null,
    '', 'The diff (base → head):', change.diff, '',
    'In the same world (same clock, randomness, outside answers and data), these requests answered differently on base and head:',
    ...differences.map((d) => `#${d.index} ${d.request.method} ${d.request.path}\n  base: ${d.base.status} ${short(JSON.stringify(d.base.body), 800)}\n  head: ${d.head.status} ${short(JSON.stringify(d.head.body), 800)}`),
    '', 'For each, is the head answer broken (a regression or bug), what the change intended, or unsure? Say why in one sentence a developer can act on; name the file and line at fault when broken.',
  ].filter((l) => l !== null).join('\n');
  const r = await ask(provider, { model: MODEL, system: INTRO, user, schema: WORLD_JUDGE_SCHEMA, maxTokens: 3000 });
  return Object.fromEntries((r.data?.verdicts ?? []).map((v) => [v.request, v]));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Runs verify in a world. Returns the raw result in verifyLocal's shape, with `mode: 'world'` and `world`. */
export async function verifyInWorld({ root, change, goal = null, provider, availability, log = () => {}, run = dockerRun, runner = ensureRunner, authored: given = null }) {
  const t0 = Date.now();
  const { docker, entry } = availability;
  const notes = [];
  log(`  world: Docker ${docker.version}, service ${entry}`);
  // Discovery here, for the author: the runner repeats it per revision to bind the plan.
  const { describeWorld, discoverWorld } = await import('@thewrkr/worlds/runner-world');
  const headDiscovery = describeWorld(discoverWorld({ repository: root, revision: change.head, repositoryId: 'wrkr-verify' }, entry));
  let authored = given;
  if (!authored) {
    if (!provider) throw new Error('verify in a world needs an AI to propose the world and the requests: set one up with `wrkr ai`, or pass --ai');
    authored = await author(provider, { root, change, goal, entry, discovered: headDiscovery });
  }
  if (!authored.requests.length) throw new Error('the AI proposed no requests to run');
  // The plan is the world: keep it, so the same world can be run again (WRKR_VERIFY_WORLD_PLAN=<file>) or looked at.
  const planFile = join(root, '.wrkr', 'verify', 'world-plan.json');
  if (!given) writeProject(root, planFile, `${JSON.stringify(authored, null, 1)}\n`);
  log(`  world: ${authored.requests.length} request${authored.requests.length === 1 ? '' : 's'}; stand-ins for ${authored.outside.map((o) => o.authority).join(', ') || 'nothing'}; seeded ${authored.data.map((d) => d.engine).join(', ') || 'nothing'}`);
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no']).stdout.split('\n').some((l) => l && !ownOutput(l.slice(3)));
  const trees = { base: treeAt(root, change.mergeBase), head: dirty ? workingTree(root, change.head) : treeAt(root, change.head) };
  const tag = await runner(docker, { log });
  const r = await run(docker, ['run', '--rm', '-i', ...['WRKR_WORLD_TRACE', 'WRKR_WORLD_SERIAL', 'WRKR_WORLD_CACHE'].filter((k) => process.env[k]).flatMap((k) => ['-e', `${k}=${process.env[k]}`]), '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', '/tmp/wrkr-worlds:/tmp/wrkr-worlds', tag],
    { input: JSON.stringify({ entry, authored, trees }), onErr: (line) => log(`  world: ${line}`) });
  let sides;
  try { sides = JSON.parse(r.stdout.trim().split('\n').at(-1)).sides; } catch { throw new Error(`the worlds runner failed (exit ${r.code}): ${short(r.stderr.trim().split('\n').slice(-4).join(' '), 600)}`); }
  for (const [name, s] of Object.entries(sides)) {
    if (s.status === 'error') throw new Error(`the ${name} could not run in its world: ${s.reason}${s.output ? `\n${s.output}` : ''}`);
  }

  // Each request on base and head.
  const flows = [], differences = [];
  // A side whose two runs disagreed is not compared: its answers depend on something the world does not control yet.
  const comparable = sides.base.agreed !== false && sides.head.agreed !== false;
  authored.requests.forEach((q, index) => {
    const b = sides.base.steps[index], h = sides.head.steps[index];
    const name = `${q.method} ${q.path}`;
    const flow = { kind: 'request', name, route: q.path, why: q.why, base: b ? `${b.status}` : 'no answer', head: h ? `${h.status}` : 'no answer' };
    flows.push(flow);
    if (comparable && (!b || !h || b.status !== h.status || !same(b.body, h.body))) { flow.id = `world-${index + 1}`; differences.push({ index: index + 1, id: flow.id, request: q, base: b ?? { status: null, body: null }, head: h ?? { status: null, body: null } }); }
  });
  let verdicts = {};
  try { verdicts = await judge(provider, { change, goal, differences }); } catch (e) { notes.push(`The AI judgment failed (${short(e.message, 200)}); differences are reported for a person to look at.`); }

  const findings = [];
  const dir = join(root, '.wrkr', 'verify');
  for (const d of differences) {
    const v = verdicts[d.index];
    if (v?.verdict === 'intended') continue;
    const broken = v?.verdict === 'broken' || (d.head.status ?? 0) >= 500 || (d.base.status < 400 && d.head.status >= 400);
    const file = join(dir, `${d.id}.json`);
    writeProject(root, file, `${JSON.stringify({ kind: 'world-request', entry, request: d.request, world: authored, expected: d.base, got: d.head }, null, 1)}\n`);
    findings.push({
      id: d.id, rule: broken ? 'verify/world-regression' : 'verify/world-changed', severity: broken ? 'high' : 'medium',
      title: `${d.request.method} ${d.request.path} answers differently after the change`,
      message: `${v?.why ?? 'Same world, different answer.'}\nBase: ${d.base.status} ${short(JSON.stringify(d.base.body), 300)}\nHead: ${d.head.status} ${short(JSON.stringify(d.head.body), 300)}`,
      file: v?.file ?? null, line: v?.line ?? null, repro: file, verdict: v?.verdict ?? 'unsure',
    });
  }
  const world = {
    ran: true, docker: docker.version, entry,
    cuts: sides.head.cuts, gaps: [...new Map([...sides.base.gaps, ...sides.head.gaps].map((g) => [g.code + (g.detail ?? ''), g])).values()],
    agreement: { base: sides.base.agreed, head: sides.head.agreed, instances: sides.head.instances ?? 2, differences: { base: sides.base.differences ?? [], head: sides.head.differences ?? [] } },
    seconds: { base: sides.base.seconds, head: sides.head.seconds },
    note: 'A local world is not a security sandbox: it ran in ordinary containers on your Docker.',
  };
  for (const [name, s] of Object.entries(sides)) if (s.agreed === false) notes.push(`The ${name}'s two runs in the same world disagreed (${(s.differences ?? []).slice(0, 4).join(', ')}): something it reads is not controlled yet, so its answers were not compared.`);
  const secs = Math.round((Date.now() - t0) / 1000);
  log(`verify (world): ${flows.length} request${flows.length === 1 ? '' : 's'}, ${findings.length} problem${findings.length === 1 ? '' : 's'} (${secs} s)`);
  for (const line of worldLines(world)) log(`  ${line}`);
  return {
    mode: 'world', target: { base: change.base, merge_base: change.mergeBase }, compared: true, screens: [], flows, findings, notes, seconds: secs,
    changed: change.files.map((f) => f.path), cost: { usd: Number(spentBy(provider).toFixed(5)) }, world,
  };
}

/** The world in a few lines for the report: what ran, its cuts, agreement and gaps. */
export function worldLines(w) {
  if (!w?.ran) return [];
  const agree = (v) => (v === true ? 'agreed' : v === false ? 'disagreed' : 'not compared');
  const cut = (c) => `${c.what}${c.calls != null ? ` (${c.calls} call${c.calls === 1 ? '' : 's'})` : ''}${c.fidelity ? `, ${c.fidelity}` : ''}`;
  const tiers = { process: 'process', network: 'outside services', storage: 'data stores' };
  const lines = [`World: Docker ${w.docker}; each side ran twice in fresh instances (base ${agree(w.agreement.base)}, head ${agree(w.agreement.head)}).`];
  for (const [tier, label] of Object.entries(tiers)) {
    const list = w.cuts.filter((c) => c.tier === tier);
    if (list.length) lines.push(`Cut ${label}: ${list.map(cut).join('; ')}.`);
  }
  if (w.gaps.length) lines.push(`Gaps: ${w.gaps.map((g) => `${g.code}${g.detail ? ` (${short(g.detail, 120)})` : ''}`).join('; ')}.`);
  lines.push(w.note);
  return lines;
}
