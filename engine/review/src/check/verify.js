// Verification by execution (opt-in: --verify or `verify:` in .wrkr.yml), for high and critical findings.
//
// A finding that comes with a repro test is run in a sandbox, never on this machine directly: the base and the head
// trees are each built into a container image (dependencies installed with network during the build), and the test
// runs in a container with no network, no capabilities and bounded memory, CPU and processes.
//
//   fails on head with an assertion, passes on base  -> status "verified": the change introduced it, proved by running
//   passes on head                                   -> the finding is dropped: the code behaves correctly
//   fails on both                                    -> unchanged ("pre-existing"): real perhaps, but not this change's
//   anything else (setup errors, timeouts, the base  -> unchanged ("inconclusive"): an import error proves nothing
//   cannot run the test because the code is new)
//
// The sandbox is Docker (WRKR_DOCKER picks the command, e.g. "wsl -d Ubuntu -- docker"). Without Docker nothing runs.
// A container is not a security boundary against a determined attacker; it keeps the PR's code off this machine's
// files, network and credentials. Hostile code belongs on the wrkr cloud's VMs.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import { projectFile, readProject } from '../../../project.js';

const NOT_A_VERDICT = /ModuleNotFoundError|ImportError|SyntaxError|Cannot find module|ERR_MODULE_NOT_FOUND|command not found|No such file|fixture '.*' not found|collected 0 items|no tests ran|No tests found|undefined: |cannot find package|LoadError|NameError: uninitialized constant|is not exported|has no exported member|does not provide an export/i;
const ASSERTION = /AssertionError|assert |Expected|expected|toBe|toEqual|FAIL|--- FAIL|Failure|AssertionFailedError/;
export const VERIFY_SEVERITIES = new Set(['critical', 'high']);

/** The test command for a tree; `files` ({ has, get }) reads a revision instead of the checkout. */
export function detectCommand(root, files = null) {
  const has = (f) => (files ? files.has(f) : fs.existsSync(path.join(root, f)));
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.cfg') || has('setup.py') || has('requirements.txt')) return 'python -m pytest -x -q -p no:cacheprovider {file}';
  if (has('package.json')) {
    const p = files ? JSON.parse(files.get('package.json') || '{}') : JSON.parse(readProject(root, 'package.json'));
    const deps = { ...p.dependencies, ...p.devDependencies };
    if (deps.vitest) return 'npx vitest run {file}';
    if (deps.jest) return 'npx jest {file}';
    return 'node --test {file}';
  }
  if (has('go.mod')) return 'go test ./{dir}/ -run {name}';
  if (has('Gemfile')) return 'bundle exec rspec {file}';
  return null;
}

/** Classify one run of a repro test from its exit status and output. */
export function classify({ status, output, timedOut }) {
  if (timedOut) return { verdict: 'inconclusive', reason: 'timeout' };
  if (status === 0) return { verdict: 'passes' };
  if (NOT_A_VERDICT.test(output) || !ASSERTION.test(output)) return { verdict: 'inconclusive', reason: 'test did not reach an assertion' };
  return { verdict: 'fails' };
}

/** Base and head verdicts make the finding's verdict. Only "fails on head, passes on base" is verified. */
export function combine(head, base) {
  if (head.verdict === 'passes') return { verdict: 'refuted', reason: 'the repro passes on the head: the code behaves correctly' };
  if (head.verdict !== 'fails') return { verdict: 'inconclusive', reason: `head: ${head.reason}` };
  if (!base) return { verdict: 'inconclusive', reason: 'the base was not run' };
  if (base.verdict === 'passes') return { verdict: 'verified', reason: 'fails on the head, passes on the base' };
  if (base.verdict === 'fails') return { verdict: 'pre-existing', reason: 'fails on the base too: not introduced by this change' };
  return { verdict: 'inconclusive', reason: `fails on the head; the base could not run it (${base.reason})` };
}

// ---- the sandbox ---------------------------------------------------------------------------------------------------

/** The Docker command and engine version, asked twice; null without an engine. */
export function findDocker({ env = process.env, run = spawnSync } = {}) {
  const words = (env.WRKR_DOCKER ?? 'docker').trim().split(/\s+/);
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = run(words[0], [...words.slice(1), 'version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    const version = String(r.stdout ?? '').replace(/\0/g, '').trim();
    if (r.status === 0 && /^\d+\./.test(version)) return { cmd: words[0], args: words.slice(1), version };
  }
  return null;
}

function dockerExec(docker, args, { input = null, timeoutMs = 600_000, name = null } = {}) {
  return new Promise((resolve) => {
    const p = spawn(docker.cmd, [...docker.args, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (name) spawnSync(docker.cmd, [...docker.args, 'kill', name], { windowsHide: true, timeout: 30_000 });
      p.kill();
    }, timeoutMs);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => { clearTimeout(timer); resolve({ status: 127, stdout: '', stderr: e.message, timedOut }); });
    p.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut }); });
    p.stdin.on('error', () => {});
    if (input) {
      if (typeof input === 'string' && fs.existsSync(input)) fs.createReadStream(input).pipe(p.stdin);
      else p.stdin.end(input);
    } else p.stdin.end();
  });
}

/** The files of `rev` (a commit, or WORKTREE for the working tree): Map path -> { mode, data } (data: Buffer, or link target). */
export function treeFiles(root, rev, { maxFileBytes = 20 << 20 } = {}) {
  const files = new Map();
  if (rev === 'WORKTREE') {
    const list = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 }).stdout.split('\0').filter(Boolean);
    for (const p of list) {
      const abs = path.join(root, p);
      let st; try { st = fs.lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) files.set(p, { mode: '120000', link: fs.readlinkSync(abs) });
      else if (st.isFile() && st.size <= maxFileBytes && projectFile(root, p)) files.set(p, { mode: st.mode & 0o111 ? '100755' : '100644', data: fs.readFileSync(abs) });
    }
    return files;
  }
  const entries = spawnSync('git', ['-C', root, 'ls-tree', '-r', '-z', rev], { encoding: 'utf8', maxBuffer: 256 << 20 }).stdout.split('\0').filter(Boolean)
    .map((l) => { const [meta, p] = l.split('\t'); const [mode, type, sha] = meta.trim().split(/\s+/); return { mode, type, sha, path: p }; })
    .filter((e) => e.type === 'blob');
  if (!entries.length) return files;
  // One batch read. In a partial clone a missing blob answers "<sha> missing" (fetch it first, e.g. by a checkout).
  const r = spawnSync('git', ['-C', root, '-c', 'core.precomposeunicode=false', 'cat-file', '--batch'], { input: entries.map((e) => e.sha).join('\n') + '\n', maxBuffer: 2 ** 31 - 1, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
  const buf = r.stdout;
  let at = 0;
  for (const e of entries) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const head = buf.subarray(at, nl).toString().split(' ');
    if (head[1] === 'missing') { at = nl + 1; files.missing = (files.missing ?? 0) + 1; continue; }
    const size = +head[2];
    const data = buf.subarray(nl + 1, nl + 1 + size);
    at = nl + 1 + size + 1;
    if (size > maxFileBytes) continue;
    if (e.mode === '120000') files.set(e.path, { mode: e.mode, link: data.toString() });
    else files.set(e.path, { mode: e.mode, data });
  }
  return files;
}

/** A ustar archive of { name, data | link, mode }. */
export function tar(entries) {
  const blocks = [];
  const octal = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  for (const e of entries) {
    let name = e.name, prefix = '';
    if (Buffer.byteLength(name) > 100) {
      let i = name.indexOf('/');
      while (i !== -1 && Buffer.byteLength(name.slice(i + 1)) > 100) i = name.indexOf('/', i + 1);
      if (i === -1 || Buffer.byteLength(name.slice(0, i)) > 155 ) continue; // too long for ustar: skip it
      prefix = name.slice(0, i); name = name.slice(i + 1);
    }
    const data = e.link != null ? Buffer.alloc(0) : e.data;
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write(octal(e.mode === '100755' ? 0o755 : 0o644, 8), 100);
    h.write(octal(0, 8), 108); h.write(octal(0, 8), 116);
    h.write(octal(data.length, 12), 124);
    h.write(octal(0, 12), 136);
    h.fill(' ', 148, 156);
    h.write(e.link != null ? '2' : '0', 156);
    if (e.link != null) h.write(e.link.slice(0, 100), 157, 100);
    h.write('ustar\0', 257); h.write('00', 263);
    h.write(prefix, 345, 155);
    let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
    h.write(octal(sum, 7) + ' ', 148, 8);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const MANIFEST = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.yarnrc\.yml|requirements[^/]*\.txt|requirements\/[^/]+\.txt|constraints[^/]*\.txt|go\.mod|go\.sum|Gemfile|Gemfile\.lock|\.ruby-version|\.nvmrc)$/;

/** How a tree's image is made: the base image, its dependency manifests, the install step. */
export function recipe(files, cfg = {}) {
  const v = cfg.verify || {};
  const has = (f) => files.has(f);
  let image, install;
  if (has('go.mod')) {
    const ver = /^go (\d+\.\d+)/m.exec(files.get('go.mod').data?.toString() ?? '')?.[1];
    image = `golang:${ver && +ver.split('.')[1] >= 21 ? ver : '1.24'}-bookworm`;
    install = 'go mod download';
  } else if (has('package.json')) {
    image = 'node:22-bookworm';
    install = 'corepack enable >/dev/null 2>&1; if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile --ignore-scripts; elif [ -f yarn.lock ]; then yarn install --immutable --mode=skip-build || yarn install --frozen-lockfile --ignore-scripts; elif [ -f package-lock.json ]; then npm ci --ignore-scripts --no-audit --no-fund; else npm install --ignore-scripts --no-audit --no-fund; fi';
  } else if (has('requirements.txt') || has('pyproject.toml') || has('setup.py') || has('setup.cfg') || has('pytest.ini')) {
    image = 'python:3.12-bookworm';
    install = 'pip install -q pytest; for f in requirements*.txt requirements/*.txt; do [ -f "$f" ] && { pip install -q -r "$f" || echo "wrkr: $f did not install fully"; }; done; true';
  } else if (has('Gemfile')) {
    image = 'ruby:3.3-bookworm';
    install = 'bundle install --jobs 4';
  } else return null;
  return { image: v.image || image, install: v.install || install, after: v.setup || null };
}

/** Build (once) the image of a tree; returns { tag, seconds, cached } or { error }. */
export async function buildImage(docker, files, rcp, { exec = dockerExec, log = () => {}, timeoutMs = 30 * 60_000 } = {}) {
  const manifests = [...files.entries()].filter(([p]) => MANIFEST.test(p));
  const hash = createHash('sha256').update(JSON.stringify(rcp));
  for (const [p, f] of [...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) hash.update(`${p}\0${f.mode}\0`).update(f.link ?? f.data);
  const tag = `wrkr-repro:${hash.digest('hex').slice(0, 16)}`;
  if ((await exec(docker, ['image', 'inspect', '--format', '{{.Id}}', tag], { timeoutMs: 60_000 })).status === 0) return { tag, seconds: 0, cached: true };
  const dockerfile = [
    `FROM ${rcp.image}`,
    'WORKDIR /w',
    'ENV CI=1 PYTHONPATH=/w PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore NO_COLOR=1',
    'COPY m/ ./',
    `RUN ${rcp.install}`,
    'COPY s/ ./',
    ...(rcp.after ? [`RUN ${rcp.after}`] : []),
  ].join('\n') + '\n';
  const entries = [{ name: 'Dockerfile', data: Buffer.from(dockerfile), mode: '100644' }];
  for (const [p, f] of manifests) entries.push({ name: `m/${p}`, ...f });
  for (const [p, f] of files) entries.push({ name: `s/${p}`, ...f });
  const ctx = path.join(os.tmpdir(), `wrkr-repro-${randomBytes(6).toString('hex')}.tar.gz`);
  fs.writeFileSync(ctx, gzipSync(tar(entries)));
  const t0 = Date.now();
  log(`verify: building ${tag} from ${rcp.image} (${files.size} files)`);
  try {
    const r = await exec(docker, ['build', '-q', '-t', tag, '-'], { input: ctx, timeoutMs });
    if (r.status !== 0) return { error: `the image did not build: ${(r.stderr || r.stdout).trim().split('\n').slice(-6).join('\n')}`.slice(0, 1500) };
    return { tag, seconds: Math.round((Date.now() - t0) / 1000), cached: false };
  } finally { fs.rmSync(ctx, { force: true }); }
}

/** Run one repro test in a fresh, offline container of `tag`. */
export async function runInSandbox(docker, tag, repro, command, { exec = dockerExec, timeoutMs = 120_000 } = {}) {
  const rel = String(repro.path).replace(/^\/+/, '').replace(/\\/g, '/');
  if (!rel || rel.split('/').includes('..')) return { verdict: 'inconclusive', reason: 'repro path outside the repository' };
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const cmd = command.replace('{file}', rel).replace('{dir}', path.posix.dirname(rel)).replace('{name}', repro.test_name || '.');
  const name = `wrkr-repro-${randomBytes(6).toString('hex')}`;
  const script = `mkdir -p ${q(path.posix.dirname(rel))} && cat > ${q(rel)} && ${cmd}`;
  const r = await exec(docker, ['run', '--rm', '-i', '--name', name, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '2g', '--cpus', '2', '--pids-limit', '1024', tag, 'sh', '-c', script], { input: repro.code, timeoutMs, name });
  const output = `${r.stdout || ''}\n${r.stderr || ''}`;
  return { ...classify({ status: r.status, output, timedOut: r.timedOut }), output: output.trim().split('\n').slice(-25).join('\n') };
}

/**
 * Verify the high and critical findings that carry a repro test. `base` and `head` are revisions of `root` (head may be
 * WORKTREE). Sets `status: "verified"` or `drop`, and `verification` on each finding it ran.
 */
export async function verifyFindings(root, findings, cfg, { base, head, docker = undefined, exec = dockerExec, log = () => {} } = {}) {
  const eligible = findings.filter((f) => VERIFY_SEVERITIES.has(f.severity) && f.repro?.code && f.repro?.path);
  if (!eligible.length) return { ran: 0, eligible: 0 };
  if (!base || !head) return { ran: 0, eligible: eligible.length, note: 'no base and head revisions to compare' };
  const engine = docker === undefined ? findDocker() : docker;
  if (!engine) return { ran: 0, eligible: eligible.length, note: 'repro tests were not run: they run only in a sandbox, and Docker did not answer (set WRKR_DOCKER to a docker command that reaches an engine)' };
  const t0 = Date.now();
  const timeoutMs = (cfg.verify?.timeoutSec || 120) * 1000;
  const sides = {};
  const side = async (name, rev) => {
    if (sides[name]) return sides[name];
    const files = treeFiles(root, rev);
    const rcp = recipe(files, cfg);
    const command = cfg.verify?.command || detectCommand(root, { has: (p) => files.has(p), get: (p) => files.get(p)?.data?.toString('utf8') });
    if (!rcp || !command) return (sides[name] = { error: 'no test command or image recipe for this stack; set verify.command and verify.image in .wrkr.yml' });
    const built = await buildImage(engine, files, rcp, { exec, log });
    return (sides[name] = { ...built, command, image: rcp.image, missing: files.missing ?? 0 });
  };
  const counts = { verified: 0, refuted: 0, 'pre-existing': 0, inconclusive: 0 };
  for (const f of eligible) {
    const h = await side('head', head);
    if (h.error) { f.verification = { sandbox: 'docker', verdict: 'inconclusive', reason: h.error }; counts.inconclusive++; continue; }
    const headRun = await runInSandbox(engine, h.tag, f.repro, h.command, { exec, timeoutMs });
    let baseRun = null;
    if (headRun.verdict === 'fails') {
      const b = await side('base', base);
      baseRun = b.error ? { verdict: 'inconclusive', reason: b.error } : await runInSandbox(engine, b.tag, f.repro, b.command, { exec, timeoutMs });
    }
    const v = combine(headRun, baseRun);
    counts[v.verdict]++;
    f.verification = { sandbox: 'docker', command: h.command, ...v, head: headRun, ...(baseRun ? { base: baseRun } : {}) };
    if (v.verdict === 'verified') f.status = 'verified';
    if (v.verdict === 'refuted') f.drop = true;
  }
  return {
    ran: eligible.length, eligible: eligible.length, ...counts, sandbox: { kind: 'docker', version: engine.version, network: 'none during tests' },
    builds: Object.fromEntries(Object.entries(sides).map(([k, s]) => [k, s.error ? { error: s.error } : { image: s.image, seconds: s.seconds, cached: s.cached, ...(s.missing ? { missingFiles: s.missing } : {}) }])),
    seconds: Math.round((Date.now() - t0) / 1000),
  };
}
