// Git hooks: `wrkr hook install` (uninstall, status).
//   pre-commit  secrets in what is staged (fast, no AI): the commit stops on one
//   pre-push    secrets in every commit being pushed (push protection), then review + security of
//               the pushed range (blocking findings stop the push; `WRKR_HOOK_CHECKS=` skips them)
// A hook that is already there is kept and run first (renamed <hook>.pre-wrkr; uninstall puts it
// back). Skip once: git commit/push --no-verify. A line that must stay: add `wrkr:allow-secret`.
// Gitleaks, when installed, adds its rules to ours.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownPlace, startArgs, which } from '../engine/project.js';

export const MARK = '# wrkr hook v1';
export const HOOKS = ['pre-commit', 'pre-push'];
const ZERO = /^0+$/;

const git = (cwd, args, input) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, input }); return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' }; };

// ---- secrets ----

// Known token shapes (no entropy guessing: a hook that cries wolf gets --no-verify'd).
export const SECRET_RULES = [
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: 'openai-key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/ },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { id: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { id: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: 'stripe-key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/ },
  { id: 'wrkr-key', re: /\bwrkr_(?:live|sk)_[A-Za-z0-9]{16,}/ },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];
const ALLOW = /wrkr:allow-secret/;
// Files that hold secrets by design: committing one with values is the leak.
const SECRET_FILES = /(^|\/)\.env(\.[\w-]+)?$/;
const EXAMPLE = /(^|\/)\.env\.(example|sample|template|dist)$/;

const mask = (s) => (s.length <= 10 ? '****' : `${s.slice(0, 6)}…${s.slice(-2)}`);

/** Secrets in a unified diff's added lines: [{ rule, file, line, match (masked), commit? }]. */
export function secretsInDiff(diff, { commit = null } = {}) {
  const out = [];
  let file = null, line = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, '').trim(); if (file === '/dev/null') file = null; continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (h) { line = Number(h[1]); continue; }
    if (!file) continue;
    if (l.startsWith('+')) {
      const text = l.slice(1);
      if (!ALLOW.test(text)) {
        for (const r of SECRET_RULES) { const m = r.re.exec(text); if (m) { out.push({ rule: r.id, file, line, match: mask(m[0]), ...(commit ? { commit } : {}) }); break; } }
        if (SECRET_FILES.test(file) && !EXAMPLE.test(file) && /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*\S{8,}/.test(text) && !out.some((o) => o.file === file && o.line === line)) out.push({ rule: 'env-file-value', file, line, match: `${text.split('=')[0].trim()}=…`, ...(commit ? { commit } : {}) });
      }
      line++;
    } else if (!l.startsWith('-')) line++;
  }
  return out;
}

/** Gitleaks on the same content, when installed: extra findings in our shape, or [] (never required). */
function gitleaks(cwd, mode, range) {
  const bin = which('gitleaks');
  if (!bin) return [];
  const args = mode === 'staged' ? ['git', '--staged', '--no-banner', '--report-format', 'json', '--report-path', '-', '--exit-code', '0'] : ['git', '--log-opts', range, '--no-banner', '--report-format', 'json', '--report-path', '-', '--exit-code', '0'];
  const r = spawnSync(...startArgs(bin, args, { cwd, encoding: 'utf8', timeout: 60_000 }));
  try { return (JSON.parse(r.stdout || '[]') ?? []).map((x) => ({ rule: `gitleaks:${x.RuleID}`, file: x.File, line: x.StartLine, match: mask(String(x.Secret ?? x.Match ?? '')), ...(x.Commit ? { commit: x.Commit.slice(0, 12) } : {}) })); } catch { return []; }
}

const dedupe = (list) => { const seen = new Set(); return list.filter((s) => { const k = `${s.commit ?? ''}|${s.file}|${s.line}`; if (seen.has(k)) return false; seen.add(k); return true; }); };

export function stagedSecrets(cwd) {
  const d = git(cwd, ['diff', '--cached', '--unified=0', '--no-color', '--no-ext-diff']);
  return dedupe([...secretsInDiff(d.out), ...gitleaks(cwd, 'staged')]);
}

/** Commits a push sends: the range for each pushed ref (pre-push stdin lines). */
export function pushedCommits(cwd, stdin) {
  const out = [];
  for (const l of stdin.split('\n').map((x) => x.trim()).filter(Boolean)) {
    const [localRef, localSha, , remoteSha] = l.split(/\s+/);
    if (!localSha || ZERO.test(localSha)) continue; // a deletion sends nothing
    const range = remoteSha && !ZERO.test(remoteSha) ? [`${remoteSha}..${localSha}`] : [localSha, '--not', '--remotes'];
    const list = git(cwd, ['rev-list', '--max-count=500', ...range]).out.split('\n').filter(Boolean);
    out.push({ ref: localRef, localSha, remoteSha: remoteSha && !ZERO.test(remoteSha) ? remoteSha : null, commits: list });
  }
  return out;
}

export function pushedSecrets(cwd, pushes) {
  const found = [];
  for (const p of pushes) for (const c of p.commits) {
    const d = git(cwd, ['show', '--format=', '--unified=0', '--no-color', '--no-ext-diff', c]);
    found.push(...secretsInDiff(d.out, { commit: c.slice(0, 12) }));
  }
  for (const p of pushes) if (p.commits.length) found.push(...gitleaks(cwd, 'range', p.remoteSha ? `${p.remoteSha}..${p.localSha}` : `${p.localSha} --not --remotes`));
  return dedupe(found);
}

export function secretsText(list, where) {
  const L = [`wrkr: ${list.length} secret${list.length === 1 ? '' : 's'} ${where}:`];
  for (const s of list.slice(0, 20)) L.push(`  ${s.file}:${s.line}  ${s.rule}  ${s.match}${s.commit ? `  (commit ${s.commit})` : ''}`);
  L.push('Take it out (and rotate it: anything that reached a commit may have been copied).');
  L.push('Not a secret? Add `wrkr:allow-secret` on that line. Skip the check once: --no-verify.');
  return L.join('\n');
}

// ---- install ----

export function hooksDir(cwd) {
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error('not a git repository');
  const custom = git(cwd, ['config', '--get', 'core.hooksPath']).out.trim();
  if (custom) return ownPlace(top.out.trim(), custom); // it may lie in the project (.husky)
  return git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']).out.trim();
}

const WRKR_JS = fileURLToPath(new URL('./wrkr.js', import.meta.url)).replace(/\\/g, '/');

/** The hook script: the wrkr that installed it, else a wrkr on PATH. pre-push's stdin (the refs) goes to both hooks. */
export function script(name, { wrkr = WRKR_JS } = {}) {
  const push = name === 'pre-push';
  const at = `'${wrkr.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh
${MARK} (${name}): wrkr hook uninstall removes it
d="$(dirname "$0")"
${push ? 'refs="$(cat)"\n' : ''}if [ -x "$d/${name}.pre-wrkr" ]; then ${push ? 'printf \'%s\\n\' "$refs" | ' : ''}"$d/${name}.pre-wrkr" "$@" || exit $?; fi
[ "$WRKR_HOOK" = "off" ] && exit 0
if [ -f ${at} ]; then ${push ? 'printf \'%s\\n\' "$refs" | ' : ''}node ${at} hook run ${name} "$@"; exit $?; fi
if command -v wrkr >/dev/null 2>&1; then ${push ? 'printf \'%s\\n\' "$refs" | ' : ''}wrkr hook run ${name} "$@"; exit $?; fi
echo "wrkr: not found; ${name} check skipped (npm i -g thewrkr, or wrkr hook uninstall)" >&2
exit 0
`;
}
const ours = (p) => existsSync(p) && readFileSync(p, 'utf8').includes(MARK);

export function install(cwd, { hooks = HOOKS, wrkr } = {}) {
  const dir = hooksDir(cwd);
  mkdirSync(dir, { recursive: true });
  const done = [];
  for (const h of hooks) {
    const p = join(dir, h);
    let kept = false;
    const there = lstatSync(p, { throwIfNoEntry: false }); // a link itself is set aside, not followed
    if (there && (there.isSymbolicLink() || !ours(p))) { renameSync(p, `${p}.pre-wrkr`); kept = true; }
    writeFileSync(p, script(h, { wrkr }));
    try { chmodSync(p, 0o755); } catch { /* Windows: git runs it through sh */ }
    done.push({ hook: h, path: p, kept });
  }
  return { dir, hooks: done };
}

export function uninstall(cwd) {
  const dir = hooksDir(cwd);
  const done = [];
  for (const h of HOOKS) {
    const p = join(dir, h);
    if (!ours(p)) continue;
    unlinkSync(p);
    const restored = existsSync(`${p}.pre-wrkr`);
    if (restored) renameSync(`${p}.pre-wrkr`, p);
    done.push({ hook: h, restored });
  }
  return { dir, hooks: done };
}

export function status(cwd) {
  const dir = hooksDir(cwd);
  return { dir, hooks: HOOKS.map((h) => ({ hook: h, installed: ours(join(dir, h)), chained: existsSync(join(dir, `${h}.pre-wrkr`)) })) };
}

// ---- run (called by the hooks) ----

/**
 * pre-commit: staged secrets. pre-push: pushed secrets, then the checks on the pushed range
 * (runChecks(base) → exit code of `wrkr check`). Returns { code, text }.
 */
export async function runHook(name, { cwd = process.cwd(), stdin = '', env = process.env, runChecks = null } = {}) {
  if (name === 'pre-commit') {
    const s = stagedSecrets(cwd);
    return s.length ? { code: 1, text: secretsText(s, 'in what you are committing') } : { code: 0, text: '' };
  }
  if (name === 'pre-push') {
    const pushes = pushedCommits(cwd, stdin);
    const s = pushedSecrets(cwd, pushes);
    if (s.length) return { code: 1, text: `${secretsText(s, 'in the commits you are pushing')}\nA secret in an earlier commit stays in history: rewrite it (git rebase -i) before pushing.` };
    const checks = env.WRKR_HOOK_CHECKS ?? 'review,security';
    if (!checks || !runChecks) return { code: 0, text: '' };
    const head = git(cwd, ['rev-parse', 'HEAD']).out.trim();
    const p = pushes.find((x) => x.commits.length && x.localSha === head);
    if (!p) return { code: 0, text: pushes.some((x) => x.commits.length) ? 'wrkr: the pushed commits are not the checked-out branch; review skipped (secrets checked).' : '' };
    const base = p.remoteSha ?? oldestParent(cwd, p.commits);
    const code = await runChecks({ base, checks });
    if (code === 1) return { code: 1, text: 'wrkr: blocking findings in what you are pushing (above). Fix them, `wrkr dismiss <id> "reason"`, or push with --no-verify.' };
    if (code === 2) return { code: 0, text: 'wrkr: the checks could not run; the push goes ahead.' };
    return { code: 0, text: '' };
  }
  return { code: 2, text: `unknown hook ${name} (pre-commit, pre-push)` };
}

// The parent of the oldest commit being pushed (a new branch: everything it adds).
function oldestParent(cwd, commits) {
  const oldest = commits.at(-1);
  const r = git(cwd, ['rev-parse', '--verify', '--quiet', `${oldest}^`]);
  return r.ok ? r.out.trim() : null;
}
