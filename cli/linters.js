// Linters the project already has, folded into the review: ESLint (the project's own, with its own
// config), Ruff, Hadolint and Gitleaks (when installed). Nothing is installed or configured for you;
// a linter that isn't there is listed as not run. So is one the project brings itself (its ESLint, whose
// config is code too; a Ruff in its .venv), until you said yes for this project (`wrkr trust`). Only the
// changed files are linted and only problems on changed lines are kept (what the change added, not old
// debt). A problem on a line the review already speaks about is dropped (the review's words win), and
// the same problem reported by two tools is kept once.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { ofProject, projectFile, startArgs, trusted, which } from '../engine/project.js';

const TIMEOUT = 90_000;
const git = (cwd, args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 128 * 1024 * 1024 }); return r.status === 0 ? r.stdout : ''; };

/** Added line numbers per changed file since base: Map<path, Set<line>>. */
export function addedLines(root, base) {
  const mb = base ? git(root, ['merge-base', base, 'HEAD']).trim() || base : 'HEAD';
  const map = new Map();
  let file = null;
  for (const l of git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', mb]).split('\n')) {
    if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, '').trim(); if (file === '/dev/null') file = null; else map.set(file, new Set()); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))?/.exec(l);
    if (h && file) { const start = Number(h[1]), n = h[2] === undefined ? 1 : Number(h[2]); for (let i = 0; i < n; i++) map.get(file).add(start + i); }
  }
  return { lines: map, mergeBase: mb };
}

const ESLINT_CONFIG = /^(eslint\.config\.(js|mjs|cjs|ts|mts|cts)|\.eslintrc(\.(js|cjs|json|ya?ml))?)$/;

/** Which linters are here: { eslint, ruff, hadolint, gitleaks } → { cmd }, { theirs } (the project's own, not started without a yes) or null. */
export function findLinters(root) {
  const local = (n) => { for (const p of [join(root, 'node_modules', '.bin', process.platform === 'win32' ? `${n}.cmd` : n), join(root, '.venv', 'bin', n), join(root, '.venv', 'Scripts', `${n}.exe`)]) if (existsSync(p)) return p; return null; };
  let hasEslintConfig = false;
  try { hasEslintConfig = readdirSync(root).some((f) => ESLINT_CONFIG.test(f)); } catch { /* none */ }
  const mine = (n) => which(n, process.env, (p) => !ofProject(dirname(p), basename(p), root));
  let yes;
  const pick = (theirs, own) => {
    if (theirs && (yes ??= trusted(root))) return { cmd: theirs };
    return own ? { cmd: own } : theirs ? { theirs } : null;
  };
  return {
    eslint: hasEslintConfig ? pick(local('eslint'), null) : null,
    ruff: pick(local('ruff'), mine('ruff')),
    hadolint: pick(null, mine('hadolint')),
    gitleaks: pick(null, mine('gitleaks')),
  };
}

const run = (b, args, cwd) => {
  const r = spawnSync(...startArgs(b.cmd, [...(b.pre ?? []), ...args], { cwd, encoding: 'utf8', timeout: TIMEOUT, maxBuffer: 64 * 1024 * 1024 }));
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status, timedOut: r.error?.code === 'ETIMEDOUT' };
};
const parse = (s) => { try { return JSON.parse(s || 'null'); } catch { return null; } };
const rel = (root, p) => String(p).replace(/\\/g, '/').replace(`${root.replace(/\\/g, '/')}/`, '').replace(/^\.\//, '');

// Each tool: which changed files, the command, and its JSON as { tool, rule, file, line, severity, message }.
const TOOLS = {
  eslint: {
    files: (fs) => fs.filter((f) => /\.(m|c)?(j|t)sx?$/.test(f)),
    args: (fs) => ['--format', 'json', '--no-error-on-unmatched-pattern', ...fs],
    read: (j, root) => (j ?? []).flatMap((f) => (f.messages ?? []).filter((m) => m.ruleId).map((m) => ({ rule: m.ruleId, file: rel(root, f.filePath), line: m.line, severity: m.severity === 2 ? 'medium' : 'low', message: m.message }))),
  },
  ruff: {
    files: (fs) => fs.filter((f) => /\.pyi?$/.test(f)),
    args: (fs) => ['check', '--output-format', 'json', '--exit-zero', ...fs],
    read: (j, root) => (j ?? []).map((m) => ({ rule: m.code ?? 'syntax', file: rel(root, m.filename), line: m.location?.row, severity: /^(F|E9|B|S)/.test(m.code ?? '') ? 'medium' : 'low', message: m.message })),
  },
  hadolint: {
    files: (fs) => fs.filter((f) => /(^|\/)(Dockerfile|Containerfile)([.-][\w.-]+)?$|\.dockerfile$/i.test(f)),
    args: (fs) => ['--format', 'json', '--no-fail', ...fs],
    read: (j, root) => (j ?? []).map((m) => ({ rule: m.code, file: rel(root, m.file), line: m.line, severity: { error: 'medium', warning: 'low', info: 'info', style: 'info' }[m.level] ?? 'low', message: m.message })),
  },
  gitleaks: {
    files: (fs) => fs,
    args: (fs, mb) => ['git', '--log-opts', `${mb}..HEAD`, '--no-banner', '--report-format', 'json', '--report-path', '-', '--exit-code', '0'],
    read: (j, root) => (j ?? []).map((m) => ({ rule: m.RuleID, file: rel(root, m.File), line: m.StartLine, severity: 'high', message: `${m.Description ?? 'secret'} (${String(m.Secret ?? '').slice(0, 4)}…)` })),
  },
};

/**
 * Run the linters on a change and fold their problems into review findings.
 * { findings: [review-shaped], ran: [{ tool, files, problems, kept }], skipped: [{ tool, why, needsYes? }] }
 * review: the review's findings (for dropping repeats). bins: from findLinters (tests pass fakes).
 */
export function lintChange(root, { base = null, review = [], bins = findLinters(root) } = {}) {
  const { lines, mergeBase } = addedLines(root, base);
  const changed = [...lines.keys()].filter((f) => projectFile(root, f));
  const onChanged = (f) => { const s = lines.get(f.file); return !!s && s.has(f.line); };
  const ran = [], skipped = [], raw = [];
  for (const [tool, t] of Object.entries(TOOLS)) {
    const files = t.files(changed).map((f) => `./${f}`); // (a file may be called --config=x.js)
    if (!files.length) continue;
    const b = bins[tool];
    if (!b) { skipped.push({ tool, why: tool === 'eslint' ? 'no ESLint config with eslint installed in the project' : `${tool} is not installed` }); continue; }
    if (b.theirs) { skipped.push({ tool, needsYes: true, why: "this project's own program; it runs after the user's yes to this project, `wrkr trust`" }); continue; }
    const r = run(b, t.args(files, mergeBase), root);
    const j = parse(r.out);
    if (r.timedOut || (j === null && r.out.trim())) { skipped.push({ tool, why: r.timedOut ? `took over ${TIMEOUT / 1000} s` : `its output was not JSON: ${(r.err || r.out).trim().slice(0, 160)}` }); continue; }
    const all = t.read(j, root).filter((x) => x.file && Number.isInteger(x.line));
    const kept = tool === 'gitleaks' ? all : all.filter(onChanged);
    raw.push(...kept.map((x) => ({ ...x, tool })));
    ran.push({ tool, files: files.length, problems: all.length, kept: kept.length });
  }
  // Repeats: a line the review already speaks about; the same line from two tools.
  const near = (a, b) => a.file === b.file && a.line === b.line;
  const findings = [];
  for (const x of raw) {
    if (review.some((f) => (f.file ?? f.path) && near({ file: f.file ?? f.path, line: f.line ?? f.start_line }, x))) continue;
    if (findings.some((f) => f.file === x.file && f.line === x.line && f.rule.split('/')[1] === x.rule)) continue;
    if (findings.some((f) => f.file === x.file && f.line === x.line && x.tool === 'gitleaks')) continue;
    findings.push({
      id: `lint-${createHash('sha1').update([x.tool, x.rule, x.file, x.line, x.message].join('\u0000')).digest('hex').slice(0, 12)}`,
      file: x.file, line: x.line, severity: x.severity, rule: `${x.tool}/${x.rule}`,
      title: `${x.tool} ${x.rule}: ${x.message}`.slice(0, 200), message: x.message,
      how_checked: `${x.tool}, run here on the changed lines`, source: 'linter',
    });
  }
  return { findings, ran, skipped };
}

export const _test = { TOOLS };
