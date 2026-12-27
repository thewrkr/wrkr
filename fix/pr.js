// Proven fixes as commits and pull requests, on every git host the wrkr supports (GitHub, GitLab,
// Bitbucket Cloud and Data Center, Azure DevOps, Gitea/Forgejo), and dependency-upgrade pull
// requests (one per ecosystem). docs/flows.md, parity gap 6.
//
//   commitToBranch   `@wrkr fix` on a pull request, after the caller checked the commenter may
//                    write: the proven fixes become one commit pushed to the pull request's branch.
//   openFixPr        `wrkr fix --pr`: a new branch with the proven fixes and a pull request into the
//                    current branch (or into a pull request's branch).
//   dependencyFixes  the vulnerable dependencies of a security report, bumped to the nearest safe
//                    version (no AI: the advisories name it), proven by a re-scan and the project's
//                    tests on a copy; one fix per ecosystem, for openFixPr.
//
// Git runs as the user (their remote, their credentials); the host's REST API only opens the pull
// request. The user's working tree is never changed by a fix PR: the branch is made in a
// temporary worktree.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readProject } from '../engine/project.js';
import { applyFix, fixOne, findingsOf, groupDependencies, LABEL } from './code.js';

const enc = encodeURIComponent;

export function git(dir, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ')}`);
  return allowFail ? r : r.stdout.trim();
}

// A commit needs an author; CI runners often have none configured.
function authorArgs(dir) {
  const has = (k) => git(dir, ['config', k], { allowFail: true }).status === 0;
  return has('user.email') && has('user.name') ? [] : ['-c', 'user.name=the wrkr', '-c', 'user.email=fix@thewrkr.invalid'];
}

export function commitMessage(fixes, title = null) {
  const head = title ?? (fixes.length === 1 ? `fix: ${fixes[0].title}` : `fix: ${fixes.length} findings of the wrkr`);
  const lines = fixes.map((f) => `- ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}: ${f.label}${f.steps?.length ? `; ${f.steps.map((s) => `${s.name} ${s.result}`).join(', ')}` : ''}`);
  return `${head.slice(0, 72)}\n\n${lines.join('\n')}\n\nMade and proven by the wrkr (wrkr fix).`;
}

export function prBody(fixes, { note = '' } = {}) {
  const L = ['Fixes made by the wrkr and proven on a copy of this repository before this pull request was opened.', ''];
  for (const f of fixes) {
    L.push(`### ${f.label === LABEL.proven ? 'Proven' : 'Not proven'}: ${f.title}`);
    if (f.explanation) L.push(f.explanation);
    for (const s of f.steps ?? []) L.push(`- ${s.name}: ${s.result}`);
    if (f.why && f.label !== LABEL.proven) L.push(`- why not proven: ${String(f.why).split('\n')[0]}`);
    L.push('');
  }
  if (note) L.push(note);
  return L.join('\n').trim();
}

/** Open a pull request through the host's REST API (host from cli/githost createHost). */
export async function openPullRequest(host, { head, base, title, body }) {
  const r = host.repo;
  switch (host.kind) {
    case 'github': {
      const x = await host.req('POST', `/repos/${r}/pulls`, { title, head, base, body });
      return { number: x.number, url: x.html_url };
    }
    case 'gitlab': {
      const x = await host.req('POST', `/projects/${enc(r)}/merge_requests`, { source_branch: head, target_branch: base, title, description: body, remove_source_branch: true });
      return { number: x.iid, url: x.web_url };
    }
    case 'bitbucket': {
      const x = await host.req('POST', `/repositories/${r}/pullrequests`, { title, description: body, source: { branch: { name: head } }, destination: { branch: { name: base } }, close_source_branch: true });
      return { number: x.id, url: x.links?.html?.href ?? null };
    }
    case 'bitbucket-server': {
      const [p, s] = r.split('/');
      const x = await host.req('POST', `/rest/api/1.0/projects/${enc(p)}/repos/${enc(s)}/pull-requests`, { title, description: body, fromRef: { id: `refs/heads/${head}` }, toRef: { id: `refs/heads/${base}` } });
      return { number: x.id, url: x.links?.self?.[0]?.href ?? null };
    }
    case 'azure-devops': {
      const x = await host.req('POST', '/pullrequests?api-version=7.0', { sourceRefName: `refs/heads/${head}`, targetRefName: `refs/heads/${base}`, title, description: body.slice(0, 4000) });
      return { number: x.pullRequestId, url: x.repository?.webUrl ? `${x.repository.webUrl}/pullrequest/${x.pullRequestId}` : x.url ?? null };
    }
    case 'gitea': case 'forgejo': {
      const x = await host.req('POST', `/repos/${r}/pulls`, { title, head, base, body });
      return { number: x.number, url: x.html_url };
    }
    default: throw new Error(`opening a pull request on ${host.kind} is not supported`);
  }
}

/**
 * `@wrkr fix` on a pull request: commit the applied fixes on the checked-out pull request branch and
 * push it there. The caller (the PR surface) checks that the commenter may write to the branch.
 * Returns { commit, branch, pushed, error? }.
 */
export function commitToBranch(dir, fixes, { branch, remote = 'origin', push = true } = {}) {
  const files = [...new Set(fixes.flatMap((f) => Object.keys(f.changed ?? {})))];
  if (!files.length) return { error: 'no applied fix to commit' };
  const target = branch ?? git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (target === 'HEAD') return { error: 'the checkout has no branch (detached HEAD): pass the pull request branch' };
  git(dir, ['add', '--', ...files]);
  git(dir, [...authorArgs(dir), 'commit', '-q', '-m', commitMessage(fixes), '--', ...files]);
  const commit = git(dir, ['rev-parse', 'HEAD']);
  if (!push) return { commit, branch: target, pushed: false };
  const p = git(dir, ['push', remote, `HEAD:refs/heads/${target}`], { allowFail: true });
  if (p.status !== 0) return { commit, branch: target, pushed: false, error: `push to ${target} refused: ${(p.stderr || '').trim().split('\n').slice(-2).join(' ')}` };
  return { commit, branch: target, pushed: true };
}

/**
 * `wrkr fix --pr`: the fixes on a new branch made in a temporary worktree from `from` (default
 * HEAD), pushed, and a pull request into `base`. The user's working tree is not touched.
 * Returns { branch, commit, pr: {number, url}, error? }.
 */
export async function openFixPr({ dir, fixes, host, base, from = 'HEAD', branch, remote = 'origin', title, note = '' }) {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  const name = branch ?? `wrkr/fix-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`;
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-fixpr-'));
  fs.rmSync(wt, { recursive: true, force: true });
  git(top, ['worktree', 'add', '-q', '-b', name, wt, from]);
  try {
    // The fixes were made against the working tree; on a clean checkout of `from` the files must
    // read the same (else the fix depends on uncommitted changes).
    for (const f of fixes) {
      const a = applyFix(wt, f, { eol: true });
      if (!a.ok) return { error: `${f.title}: ${a.why.replace('changed since the fix was made; run wrkr fix again', `differs between ${from} and your working tree; commit or stash your changes first`)}` };
    }
    const files = [...new Set(fixes.flatMap((f) => Object.keys(f.changed)))];
    git(wt, ['add', '--', ...files]);
    git(wt, [...authorArgs(wt), 'commit', '-q', '-m', commitMessage(fixes, title)]);
    const commit = git(wt, ['rev-parse', 'HEAD']);
    const p = git(wt, ['push', '-q', remote, `${name}:refs/heads/${name}`], { allowFail: true });
    if (p.status !== 0) return { branch: name, commit, error: `push refused: ${(p.stderr || '').trim().split('\n').slice(-2).join(' ')}` };
    const pr = await openPullRequest(host, { head: name, base, title: (title ?? commitMessage(fixes).split('\n')[0]).slice(0, 250), body: prBody(fixes, { note }) });
    return { branch: name, commit, pr };
  } finally {
    git(top, ['worktree', 'remove', '--force', wt], { allowFail: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- dependency upgrades

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Deterministic edits that set each package to its fixed version in its manifest. */
export function bumpEdits(dir, pkgs) {
  const edits = [], skipped = [];
  for (const { manifest, ecosystem, package: name, version, fixed_in: to } of pkgs) {
    if (!to) { skipped.push(`${name}: no fixed version is published`); continue; }
    let text;
    try { text = readProject(dir, manifest); } catch { skipped.push(`${name}: ${manifest} not found`); continue; }
    const file = manifest.split('/').pop();
    let m = null, replace = null;
    if (ecosystem === 'npm' && file === 'package.json') {
      m = new RegExp(`"${esc(name)}"\\s*:\\s*"([~^>=<\\s]*)([^"]*)"`).exec(text);
      if (m) replace = m[0].replace(`"${m[1]}${m[2]}"`, `"${/^[~^]$/.test(m[1].trim()) ? m[1].trim() : ''}${to}"`);
    } else if (ecosystem === 'PyPI' && /requirements.*\.txt$/.test(file)) {
      m = new RegExp(`^${esc(name)}(\\[[^\\]]*\\])?\\s*==\\s*${esc(version)}`, 'mi').exec(text);
      if (m) replace = `${name}${m[1] ?? ''}==${to}`;
    } else if (ecosystem === 'crates.io' && file === 'Cargo.toml') {
      m = new RegExp(`^(${esc(name)}\\s*=\\s*(?:\\{[^}\\n]*version\\s*=\\s*)?")[=^~]?${esc(version)}"`, 'm').exec(text);
      if (m) replace = `${m[1]}${to}"`;
    } else if (ecosystem === 'Go' && file === 'go.mod') {
      m = new RegExp(`^(\\s*(?:require\\s+)?${esc(name)}\\s+)v?${esc(version)}`, 'm').exec(text);
      if (m) replace = `${m[1]}v${String(to).replace(/^v/, '')}`;
    }
    if (!m) { skipped.push(`${name}: its entry in ${manifest} could not be found to edit`); continue; }
    edits.push({ file: manifest, find: m[0], replace });
  }
  return { edits, skipped };
}

/** The project's test command for the proof of an upgrade. */
export function testCheck(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) return { name: 'tests', cmd: 'npm', args: ['test', '--silent'] };
  } catch { /* not node */ }
  if (fs.existsSync(path.join(dir, 'pytest.ini')) || fs.existsSync(path.join(dir, 'tests'))) return { name: 'tests', cmd: process.platform === 'win32' ? 'python' : 'python3', args: ['-m', 'pytest', '-q'] };
  return null;
}

/**
 * The vulnerable dependencies of a security report, one fix per ecosystem: every package of that
 * ecosystem bumped to the nearest version that fixes all its advisories, proven on a copy (the
 * scan no longer reports them; build, typecheck and tests green as before). No AI.
 */
export async function dependencyFixes({ root, report, scan, log = () => {} }) {
  const items = groupDependencies(findingsOf(report).filter((x) => x.area === 'security' && x.finding.dependency));
  const byEco = new Map();
  for (const it of items) {
    const e = it.finding.dependency.ecosystem ?? 'unknown';
    if (!byEco.has(e)) byEco.set(e, []);
    byEco.get(e).push(it.finding);
  }
  const out = [];
  for (const [eco, list] of byEco) {
    const pkgs = list.map((f) => f.dependency);
    const { edits, skipped } = bumpEdits(root, pkgs);
    const names = pkgs.filter((d) => edits.some((e) => e.file === d.manifest && e.find.includes(d.package))).map((d) => `${d.package} ${d.version} → ${d.fixed_in}`);
    const finding = {
      id: `security:deps-${eco}`, rule: 'vulnerable-dependency', severity: 'high', file: pkgs[0].manifest,
      title: `upgrade ${names.length || pkgs.length} ${eco} ${names.length === 1 ? 'dependency' : 'dependencies'}${names.length ? `: ${names.join(', ')}` : ''}`,
      group: list.flatMap((f) => f.group ?? [f]),
      dependency: pkgs[0],
      fix: { description: `Upgrade to the nearest safe versions: ${pkgs.map((d) => `${d.package} ${d.fixed_in ?? '(none published)'}`).join(', ')}.` },
    };
    const model = edits.length ? {
      label: 'the advisories (no AI)', cost: () => 0, close() {},
      async ask() { return { kind: 'patch', explanation: `${finding.fix.description}${skipped.length ? ` Not changed: ${skipped.join('; ')}.` : ''}`, edits, test: null }; },
    } : null;
    log(`Dependencies (${eco}): ${names.join(', ') || 'nothing editable'}`);
    const fx = await fixOne({ root, area: 'security', finding, model, scan, log, attempts: 1 }); // the whole test suite is a gate of every fix (fixOne)
    out.push({ ...fx, ecosystem: eco, skipped });
  }
  return out;
}
