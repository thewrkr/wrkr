// What changed: the base the change is compared with, the files and the diff; and a checkout of
// the base in its own git worktree (so base and head run side by side).
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, rmSync, unlinkSync, symlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ownOutput } from '../../engine/project.js';

const git = (cwd, args, { max = 64 * 1024 * 1024 } = {}) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: max });
  return r.status === 0 ? r.stdout : null;
};
const one = (cwd, args) => git(cwd, args)?.trim() || null;

/** The base to compare with: the one given, else origin's default branch, else main or master. */
export function baseRef(root, given, env = process.env) {
  if (given) return given;
  // (CI on a pull request: its target branch, fetched when the checkout is shallow.)
  if (env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) {
    const b = env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME;
    if (!one(root, ['rev-parse', '--verify', '--quiet', `origin/${b}^{commit}`])) git(root, ['fetch', '--no-tags', '--depth=200', 'origin', `+refs/heads/${b}:refs/remotes/origin/${b}`]);
    if (!one(root, ['merge-base', `origin/${b}`, 'HEAD'])) git(root, ['fetch', '--no-tags', '--unshallow', 'origin']);
    return `origin/${b}`;
  }
  const head = one(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (head) return head.replace(/^refs\/remotes\//, '');
  for (const b of ['main', 'master', 'origin/main', 'origin/master']) if (one(root, ['rev-parse', '--verify', '--quiet', `${b}^{commit}`])) return b;
  return null;
}

/**
 * The change: { base, mergeBase, head, files: [{ path, status }], diff, message }.
 * Head is the working tree (committed or not); the diff is against where it left the base.
 */
export function changes(root, given, { maxDiff = 80_000 } = {}) {
  if (!one(root, ['rev-parse', '--git-dir'])) throw new Error('not a git repository: verify compares your change with its base');
  const base = baseRef(root, given);
  if (!base) throw new Error('no base branch found: pass --base <branch>');
  if (!one(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])) throw new Error(`no such base: ${base}`);
  const mergeBase = one(root, ['merge-base', base, 'HEAD']);
  if (!mergeBase) throw new Error(`${base} and HEAD share no history`);
  const files = (git(root, ['diff', '--name-status', '--no-renames', mergeBase]) ?? '').split('\n').filter(Boolean).map((l) => { const [status, ...p] = l.split('\t'); return { path: p.join('\t'), status }; });
  let diff = git(root, ['diff', '--unified=3', mergeBase, '--', '.', ':(exclude).wrkr', ':(exclude)wrkr-report']) ?? '';
  if (diff.length > maxDiff) diff = `${diff.slice(0, maxDiff)}\n… (diff cut at ${maxDiff} characters)`;
  const message = one(root, ['log', '--format=%s%n%n%b', `${mergeBase}..HEAD`]);
  return { base, mergeBase, head: one(root, ['rev-parse', 'HEAD']), files: files.filter((f) => !ownOutput(f.path)), diff, message };
}

const LOCKS = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];
const same = (a, b) => (existsSync(a) && existsSync(b) ? readFileSync(a).equals(readFileSync(b)) : existsSync(a) === existsSync(b));
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** The install command a lockfile calls for. */
export function installCommand(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile';
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn install --frozen-lockfile';
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun install';
  if (existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json'))) return 'npm ci';
  return existsSync(join(dir, 'package.json')) ? 'npm install' : null;
}

/**
 * Check the base out in `dir` (a detached git worktree). Its dependencies: when the manifest and
 * lockfile are the same as head's, head's node_modules is linked (a junction on Windows), else they
 * are installed with the lockfile's tool (`install` runs a shell command). Returns { dir, linked, installed, remove }.
 */
export function checkoutBase(root, sha, dir, { install = null, log = () => {} } = {}) {
  mkdirSync(join(dir, '..'), { recursive: true });
  const r = spawnSync('git', ['worktree', 'add', '--detach', '--force', dir, sha], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`could not check the base out: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  const out = { dir, linked: false, installed: null };
  const own = join(root, 'node_modules');
  if (existsSync(own) && existsSync(join(dir, 'package.json'))) {
    if (same(join(root, 'package.json'), join(dir, 'package.json')) && LOCKS.every((l) => same(join(root, l), join(dir, l)))) {
      symlinkSync(own, join(dir, 'node_modules'), 'junction');
      out.linked = true;
      log('  base: same dependencies as head (linked)');
    } else if (install) {
      const cmd = installCommand(dir);
      if (cmd) { log(`  base: dependencies differ; ${cmd}`); out.installed = install(cmd, dir); }
    }
  }
  out.remove = () => removeBase(root, dir);
  return out;
}

/** Remove a base worktree. A linked node_modules is unlinked first: removing the worktree would delete through it. */
export function removeBase(root, dir) {
  const nm = join(dir, 'node_modules');
  if (isLink(nm)) { try { unlinkSync(nm); } catch { rmSync(nm, { force: true }); } }
  spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (existsSync(dir) && !isLink(nm)) rmSync(dir, { recursive: true, force: true });
  spawnSync('git', ['worktree', 'prune'], { cwd: root, encoding: 'utf8', windowsHide: true });
}
