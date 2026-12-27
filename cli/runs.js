// Every check's result as one envelope, wrkr.report/v1, kept in .wrkr/runs/<id>.json and the
// unit of `wrkr sync` (POST /v1/uploads). Findings carry file, line, severity, how it was checked
// and a fix when there is one; snippets are cut to 5 lines and whole files are never included.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { settingsText } from '../engine/config/index.js';
import { readOwn, writeProject } from '../engine/project.js';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { addLearning, applyLearnings, readLearnings } from './learnings.js';
import { walkthroughOf, assessmentOf } from './walkthrough.js';
import { ensureWrkrIgnore } from './trust.js';

export const SCHEMA = 'wrkr.report/v1';
export const CHECKS = ['review', 'security', 'accessibility', 'agent-readiness', 'verify'];
export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const runsDir = (root) => join(root, '.wrkr', 'runs');

const snip = (s) => (typeof s === 'string' && s ? s.split(/\r?\n/).slice(0, 5).join('\n').slice(0, 600) : undefined);
const IMPACT = { critical: 'critical', serious: 'high', moderate: 'medium', minor: 'low' };

function repoInfo(root) {
  const g = (a) => { const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', windowsHide: true }); return r.status === 0 ? r.stdout.trim() || null : null; };
  const remote = g(['remote', 'get-url', 'origin']);
  return { remote: remote?.replace(/\/\/[^@/]+@/, '//') ?? null, sha: g(['rev-parse', 'HEAD']), branch: g(['rev-parse', '--abbrev-ref', 'HEAD']) };
}

/** Findings of a review / security tool JSON (docs/MCP.md) in the envelope's shape. */
const clean = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
export const prefixed = (check, id) => (new RegExp(`^${check}:`).test(String(id)) ? String(id) : `${check}:${clean(String(id).replace(/^[a-z-]+:/, ''))}`);

function codeFindings(check, data) {
  return (data?.findings ?? []).map((f) => ({
    id: prefixed(check, f.id ?? f.fingerprint ?? createHash('sha1').update(JSON.stringify([f.file, f.line, f.title])).digest('hex').slice(0, 12)),
    tool_id: f.id ?? null,
    check,
    ...((f.file ?? f.path) ? { file: f.file ?? f.path } : {}),
    ...(Number.isInteger(f.line ?? f.start_line) && (f.line ?? f.start_line) > 0 ? { line: f.line ?? f.start_line } : {}),
    severity: SEVERITIES.includes(f.severity) ? f.severity : 'info',
    title: f.title ?? f.rule ?? 'finding',
    message: f.message ?? f.body ?? f.description ?? '',
    how_checked: f.how_checked ?? f.status ?? (typeof f.confidence === 'string' ? f.confidence : f.verified ? 'verified' : 'suspected'),
    ...(f.rule ? { rule: f.rule } : {}),
    ...(f.fix ? { fix: Object.fromEntries(Object.entries({ description: f.fix.description, patch: f.fix.patch }).filter(([, v]) => typeof v === 'string')) } : {}),
    ...(snip(f.snippet ?? f.evidence) ? { snippet: snip(f.snippet ?? f.evidence) } : {}),
    // (Test & verify: the screen, the test that reproduces it, and what base and head did.)
    ...(check === 'verify' && f.url ? { url: f.url } : {}),
    ...(check === 'verify' && f.repro ? { repro: f.repro } : {}),
    ...(check === 'verify' && f.evidence && typeof f.evidence === 'object' ? { evidence: f.evidence } : {}),
  }));
}

function a11yFindings(report) {
  return (report?.findings ?? []).map((f) => ({
    id: prefixed('accessibility', f.fingerprint),
    tool_id: f.fingerprint,
    check: 'accessibility',
    ...(f.source?.file ? { file: f.source.file } : {}),
    ...(f.source?.line > 0 ? { line: f.source.line } : {}),
    url: f.occurrences?.[0]?.page ?? f.states?.[0] ?? null,
    rule: f.rule,
    severity: IMPACT[f.impact] ?? (f.kind === 'fail' ? 'high' : 'low'),
    title: f.explanation?.title ?? f.rule,
    message: `${f.kind === 'fail' ? 'Fails' : 'Review against'} WCAG ${(f.sc ?? []).join(', ') || '(best practice)'}: ${f.locator}`,
    how_checked: f.kind === 'fail' ? 'measured in a browser' : 'needs a person to confirm',
    kind: f.kind,
    ...(snip(f.evidence?.excerpt) ? { snippet: snip(f.evidence.excerpt) } : {}),
  }));
}

function agentFindings(r) {
  return [...(r?.site ?? []), ...(r?.operability ?? [])].filter((c) => c.status === 'fail' || c.status === 'partial').map((c) => ({
    id: prefixed('agent-readiness', c.id), tool_id: `agent:${c.id}`, check: 'agent-readiness',
    severity: c.status === 'fail' ? 'medium' : 'low', title: c.title ?? c.id, message: c.fix ?? '', how_checked: 'checked on the live site',
  }));
}

const rank = (s) => SEVERITIES.indexOf(s);

/** Is a finding blocking under this check's fail_on (from .wrkr.yml)? */
export function blocks(f, failOn) {
  if (!failOn || failOn === 'never') return false;
  if (f.check === 'accessibility') {
    if (failOn === 'fail') return f.kind === 'fail';
    if (failOn === 'review') return true;
    const want = IMPACT[failOn];
    return want ? rank(f.severity) >= rank(want) : false;
  }
  return rank(f.severity) >= rank(failOn);
}

/**
 * Build one wrkr.report/v1 envelope (schema: engine/config/schema/wrkr-report-v1.json, the same
 * as @thewrkr/review's). raw is what the tool gave (kept in .wrkr/raw, never uploaded).
 * check: review | security | accessibility | agent_readiness (or agent-readiness) | verify.
 * status (internal): pass | fail | skipped | error; result: pass | fail | neutral.
 */
export function makeRun({ root, check, raw, ai = { source: 'none' }, where = process.env.CI ? 'ci' : 'laptop', failOn = 'never', pr = null, base = null, url = null, cost = null, status, note: note0, noAi = false }) {
  const note = note0 ?? (noAi ? 'AI review not run (no AI); only secrets and eval were checked' : undefined);
  const name = check === 'agent_readiness' ? 'agent-readiness' : check;
  let findings = [];
  if (name === 'review' || name === 'security' || name === 'verify') findings = codeFindings(name, raw);
  else if (name === 'accessibility') findings = a11yFindings(raw?.report ?? raw);
  else if (name === 'agent-readiness') findings = agentFindings(raw?.result ?? raw);
  // What this repository learned from dismissals (.wrkr/learnings.json): matching findings arrive dismissed.
  const learned = root ? applyLearnings(findings, readLearnings(root, settingsText)) : 0;
  const open = findings.filter((f) => !f.dismissed);
  const by = Object.fromEntries(SEVERITIES.map((s) => [s, open.filter((f) => f.severity === s).length]).filter(([, n]) => n));
  const blocking = open.filter((f) => blocks(f, failOn)).length;
  const walkthrough = name === 'review' ? walkthroughOf(raw) : null;
  const assessment = name === 'review' ? assessmentOf(raw) : null;
  const st = status ?? (blocking ? 'fail' : noAi ? 'skipped' : 'pass');
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${name}-${randomBytes(3).toString('hex')}`;
  const repo = repoInfo(root);
  const src = SOURCES.includes(ai.source) ? ai.source : 'none';
  const score = name === 'agent-readiness' ? (raw?.result?.score ?? raw?.score) : undefined;
  return {
    schema: SCHEMA, id, check: name,
    tool: { name: 'thewrkr', version: VERSION },
    target: { path: root, repo: repo.remote, base: base ?? raw?.target?.base ?? null, head: repo.sha, pr: pr ?? null, url: url ?? raw?.target?.url ?? null },
    created_at: new Date().toISOString(),
    result: st === 'pass' ? 'pass' : st === 'fail' ? 'fail' : 'neutral',
    summary: {
      headline: note ?? (open.length ? `${open.length} finding${open.length === 1 ? '' : 's'}${blocking ? `, ${blocking} blocking` : ''}` : 'nothing found'),
      findings: open.length, bySeverity: by, blocking, fail_on: failOn, status: st,
      ...(note ? { note } : {}), ...(score != null ? { score } : {}), ...(learned ? { learned } : {}),
    },
    findings,
    ...(walkthrough ? { walkthrough } : {}),
    ...(assessment ? { assessment } : {}),
    ai: { source: src, agent: ai.agent ?? null, model: ai.model ?? null, label: ai.label ?? (src === 'none' ? 'no AI' : src) },
    cost: { usd: cost?.usd ?? raw?.cost?.usd ?? raw?.cost?.total_usd ?? 0, paid_by: src === 'credits' ? 'the wrkr credits' : src === 'agent' ? 'your plan' : src === 'key' || src === 'endpoint' ? 'your key' : 'nobody' },
    provenance: { where, branch: repo.branch },
  };
}
const SOURCES = ['agent', 'key', 'endpoint', 'credits', 'none'];

export function saveRun(root, run, raw) {
  ensureWrkrIgnore(root);
  writeProject(root, join(runsDir(root), `${run.id}.json`), JSON.stringify(run, null, 1));
  if (raw !== undefined) writeProject(root, `.wrkr/raw/${run.id}.json`, JSON.stringify(raw));
  return run;
}

export function listRuns(root) {
  const d = runsDir(root);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => { try { return JSON.parse(readOwn(root, join(d, f))); } catch { return null; } }).filter((r) => r?.schema === SCHEMA);
}

/** Findings of the latest run of each check, dismissed ones marked. */
export function latestFindings(root) {
  const latest = {};
  for (const r of listRuns(root)) if (r.summary.status !== 'skipped') latest[r.check] = r;
  const dismissed = readDismissed(root);
  return Object.values(latest).flatMap((r) => r.findings.map((f) => ({ check: r.check, ...f, run: r.id, state: dismissed[f.id] || f.dismissed ? 'dismissed' : 'open', ...(dismissed[f.id] ? { dismissed: dismissed[f.id] } : {}) })));
}

// The findings a person was just shown, in order, so `wrkr fix 2` means the second one on screen.
const listFile = (root) => join(root, '.wrkr', 'last-list.json');
export function rememberList(root, ids) {
  try { writeProject(root, listFile(root), JSON.stringify(ids)); } catch { /* read-only checkout: numbers fall back to the global order */ }
}
export function lastList(root) {
  try { const ids = JSON.parse(readOwn(root, listFile(root))); return Array.isArray(ids) && ids.length ? ids : null; } catch { return null; }
}
/** The finding whose id (or check-prefixed id) is `id` or starts with it. { id } | { ambiguous: n } | {}. */
export function matchId(findings, id) {
  const full = (f) => [f.id, f.tool_id, f.check && f.tool_id ? `${f.check}:${f.tool_id}` : null].filter(Boolean);
  const exact = findings.find((f) => full(f).includes(id));
  if (exact) return { id: exact.id };
  const hits = [...new Set(findings.filter((f) => full(f).some((x) => x.startsWith(id))).map((f) => f.id))];
  return hits.length === 1 ? { id: hits[0] } : hits.length > 1 ? { ambiguous: hits.length } : {};
}

const dismissedFile = (root) => join(root, '.wrkr', 'dismissed.json');
export function readDismissed(root) { try { return JSON.parse(readOwn(root, dismissedFile(root))); } catch { return {}; } }
/**
 * Not a problem here: remembered by id (.wrkr/dismissed.json) and learned as a pattern
 * (.wrkr/learnings.json, committed) so findings like it in that folder are skipped too.
 */
export function dismiss(root, id, reason, { by = null } = {}) {
  const all = readDismissed(root);
  all[id] = { reason, at: new Date().toISOString() };
  writeProject(root, dismissedFile(root), JSON.stringify(all, null, 1));
  const finding = latestFindings(root).find((f) => f.id === id || f.tool_id === id);
  const learning = finding ? addLearning(root, finding, reason, { by }) : null;
  return { ...all[id], learning };
}

/** One-line summary of a run, for people. */
export function runLine(r) {
  const name = { review: 'Code review', security: 'Security', accessibility: 'Accessibility', 'agent-readiness': 'Agent readiness', verify: 'Test & verify' }[r.check] ?? r.check;
  if (r.summary.status === 'skipped' || r.summary.status === 'error') return `${name}: ${r.summary.status === 'skipped' ? 'skipped' : 'could not run'}${r.summary.note ? `: ${r.summary.note}` : ''}`;
  const by = SEVERITIES.slice().reverse().filter((s) => r.summary.bySeverity[s]).map((s) => `${r.summary.bySeverity[s]} ${s}`).join(', ');
  return `${name}: ${r.summary.findings ? `${r.summary.findings} problem${r.summary.findings === 1 ? '' : 's'} (${by})` : 'nothing found'}${r.summary.blocking ? `, ${r.summary.blocking} blocking` : ''}${r.summary.score != null ? `, score ${r.summary.score}/100` : ''}`;
}
