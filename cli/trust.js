// What the wrkr says about itself has to be true: which base branch, whether the Cloud is open, what is
// ready to run, and (with no AI) the few checks that need none. Small, pure where it can be.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { writeProject } from '../engine/project.js';

export const SITE = 'https://thewrkr.com';

const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
const ok = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0;

/** The branch changes are compared with: origin/HEAD, else the first of main, master, trunk, develop that exists. null: none. */
export function baseRef(cwd) {
  const h = git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (h.status === 0 && h.stdout.trim() && ok(cwd, h.stdout.trim())) return h.stdout.trim();
  for (const b of ['main', 'master', 'trunk', 'develop']) if (ok(cwd, b)) return b;
  for (const b of ['origin/main', 'origin/master']) if (ok(cwd, b)) return b;
  return null;
}

/** The files changed against the base and in the working tree, without the wrkr's own folder. */
export function changedFiles(cwd, base) {
  const a = base ? git(cwd, ['diff', '--name-only', `${base}...`]) : { status: 1, stdout: '' };
  const b = git(cwd, ['diff', '--name-only', 'HEAD']);
  if (a.status !== 0 && b.status !== 0) return null;
  return [...new Set([a.stdout, b.stdout].flatMap((s) => (s ?? '').split('\n')).filter(Boolean))].filter((f) => !f.startsWith('.wrkr/'));
}

/** 'waitlist' (the default) or 'open': what the wrkr Cloud lets a stranger do today. WRKR_CLOUD=open flips every message at once. */
export const cloudMode = (env = process.env) => (/^(open|on|1|true)$/i.test(env.WRKR_CLOUD ?? '') ? 'open' : 'waitlist');
export const cloudLine = (env = process.env) => (cloudMode(env) === 'open' ? 'wrkr Cloud: `wrkr login` ($10 free credits)' : `wrkr Cloud: waitlist, ${SITE.replace('https://', '')}`);
/** The clause that offers the Cloud as a way to get an AI, or nothing while it is a waitlist. */
export const creditsClause = (env = process.env) => (cloudMode(env) === 'open' ? ', or `wrkr login` for $10 free credits' : '');

// ---- the checks that need no AI, for a review that has none ----
const RULES = [
  { id: 'secret-key', re: /\b(sk_live_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abp]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})/, title: 'A secret key is in the code', sev: 'high', msg: 'This looks like a live key. Move it to an environment variable and rotate it: it is in git history now.' },
  { id: 'private-key', re: /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, title: 'A private key is in the code', sev: 'high', msg: 'Remove it, rotate it, and keep keys out of the repository.' },
  { id: 'hardcoded-secret', re: /\b(password|passwd|secret|api[_-]?key|token)\b\s*[:=]\s*['"][^'"\s]{12,}['"]/i, title: 'A password or token is written into the code', sev: 'medium', msg: 'Read it from the environment instead of writing it in the file.' },
  { id: 'eval', re: /(^|[^\w.$])(eval|new Function)\s*\(/, title: 'eval runs text as code', sev: 'high', msg: 'Anything that reaches this call can run on your server or in your user\'s browser. Parse the data instead.' },
];
const SKIP = /(^|\/)(node_modules|dist|build|\.wrkr)\/|package-lock\.json$|yarn\.lock$|pnpm-lock\.yaml$|\.(png|jpe?g|gif|ico|woff2?|pdf|zip|min\.js|map)$/i;

/** Added lines (of a unified diff with no context) as [{ file, line, text }]. */
export function addedLines(diff) {
  const out = [];
  let file = null; let n = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, ''); if (file === '/dev/null') file = null; continue; }
    const h = /^@@ -\S+ \+(\d+)/.exec(l);
    if (h) { n = Number(h[1]); continue; }
    if (file && l.startsWith('+') && !l.startsWith('+++')) { out.push({ file, line: n, text: l.slice(1) }); n++; }
  }
  return out;
}

/** Secrets and eval in what changed: no AI, no network. Findings in the review tool's shape. */
export function quickFindings(cwd, base) {
  const lines = [];
  const d = git(cwd, ['diff', '--unified=0', '--no-color', base ?? 'HEAD']);
  if (d.status === 0) lines.push(...addedLines(d.stdout));
  const found = [];
  const seen = new Set();
  for (const { file, line, text } of lines) {
    if (SKIP.test(file) || text.length > 2000) continue;
    for (const r of RULES) {
      if (!r.re.test(text)) continue;
      const k = `${r.id}|${file}|${line}`;
      if (seen.has(k)) continue;
      seen.add(k);
      found.push({ id: `quick-${r.id}-${file}-${line}`.replace(/[^A-Za-z0-9._-]+/g, '-'), rule: `quick/${r.id}`, severity: r.sev, title: r.title, message: r.msg, file, line, how_checked: 'AI-free rule (no AI was set up)' });
    }
  }
  return found;
}

// ---- what is ready ----
/** One row per check: { check, ready, text }. Pure over what it is given. */
export function readiness({ ai, reviewBin, securityBin, platform = `${process.platform}-${process.arch}`, urlSet, startSet, browser, cloud = false }) {
  const aiReady = ai && ai.source && ai.source !== 'none';
  return [
    { check: 'review', ready: !!reviewBin && aiReady, text: !reviewBin ? 'needs @thewrkr/review (npm i thewrkr installs it)' : aiReady ? `ready (AI: ${ai.label})` : 'needs an AI (`wrkr ai` signs in to a coding agent, or set ANTHROPIC_API_KEY); until then only secrets and eval are checked' },
    { check: 'security', ready: !!securityBin, text: securityBin ? 'ready' : `needs @thewrkr/security-${platform} (npm i thewrkr installs it; not installed here)` },
    { check: 'accessibility', ready: !!urlSet && browser !== false, text: !urlSet ? 'needs a URL (--url, or accessibility.urls in .wrkr.yml)' : browser === false ? 'needs a browser (wrkr doctor)' : 'ready' },
    { check: 'agent readiness', ready: !!urlSet, text: urlSet ? 'ready' : 'needs a URL (--url, or agent_readiness.url in .wrkr.yml)' },
    { check: 'verify', ready: !!startSet, text: startSet ? 'ready' : 'needs a way to run your app: --start "npm run dev" (or WRKR_VERIFY_START)' },
  ];
}
export const readinessLines = (rows) => rows.map((r) => `  ${r.check.padEnd(16)} ${r.text}`);

/** .wrkr/ is local state (runs, raw reports); only the learnings are committed. Written on init and on the first run. */
export function ensureWrkrIgnore(root) {
  try {
    const f = join(root, '.wrkr', '.gitignore');
    if (existsSync(f)) return;
    writeProject(root, f, '# local wrkr state; the learnings are shared with your team and CI\n*\n!.gitignore\n!learnings.json\n');
  } catch { /* read-only checkout: nothing to keep out of git */ }
}
