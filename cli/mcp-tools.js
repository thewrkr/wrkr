// The wrkr's MCP tools, apart from the transport (cli/mcp.js) so they can be tested with fakes.
// Five areas, plain names:
//   check_accessibility   in-process: the engine's scan (cli/scan.js)
//   check_agent_readiness in-process: engine/agent
//   review_changes        wrkr-review (the @thewrkr/review package), or the Cloud
//   scan_security         the wrkr-security binary (Rust), or the Cloud
//   verify_change         here (cli/verify: base and head run side by side), or the Cloud
//   explain_finding / fix_finding   any finding of the latest reports
// Every result is also kept as the latest report of its area (.wrkr/latest/<area>.json),
// served as an MCP resource. The binaries' JSON and the Cloud API are specified in docs/MCP.md.
import { z } from 'zod';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { createRequire } from 'node:module';
import { readConfig, wrkrConfig, gitRoot } from './start.js';
import { liesInProject, newFiles, ownPlace, readOwn, which, writeProject } from '../engine/project.js';
import { prefixed } from './runs.js';
import { Cloud, CloudError, cloudConfig } from './cloud.js';

export const AREAS = ['accessibility', 'agent-readiness', 'review', 'security', 'verify'];
const INSTALL = 'https://github.com/thewrkr/wrkr#code-review-and-security';

// ---- defaults (real engine, real processes); tests pass fakes ----

export function defaultDeps({ root = process.cwd(), env = process.env, where = 'mcp', aiFlag = null, interactive = false, ask, upload = false } = {}) {
  let cloudCache;
  const cloud = () => (cloudCache !== undefined ? cloudCache : (cloudCache = (() => { const c = cloudConfig(env); return c.key ? new Cloud({ key: c.key, base: c.base, client: { name: `wrkr-${where}`, version: VERSION } }) : null; })()));
  let aiCache = null;
  return {
    root, env,
    // Who runs the AI: resolved once per process (cli/ai).
    // flag: what a tool call asked for. Only what stands on the command line too is the user's own word.
    resolveAi: async ({ flag } = {}) => {
      if (!flag && aiCache) return aiCache;
      const { aiFor } = await import('./ai/index.js');
      const r = await aiFor({ root, env, flag: flag ?? aiFlag, typed: !flag || flag === aiFlag, interactive, ask, cloud: cloud() });
      if (!flag) aiCache = r;
      return r;
    },
    // Every result is kept as a run (.wrkr/runs, wrkr.report/v1) and synced when logged in.
    record: async (check, raw, ai = { source: 'none' }, { pr, noAi } = {}) => {
      const { makeRun, saveRun } = await import('./runs.js');
      const { loadConfig, failOn } = await import('#config');
      const eff = loadConfig(root).effective;
      const run = saveRun(root, makeRun({ root, check, raw, ai, where: env.CI ? 'ci' : where, failOn: failOn(eff, check), pr, noAi }), raw);
      const c = cloud();
      if (c) { const { autoSync } = await import('./sync.js'); await autoSync(root, c, run, { config: eff, policy: ai.policy, upload, log: (s) => process.stderr.write(`${s}\n`) }); }
      return run;
    },
    browser: async () => (await import('../engine/browser.js')).resolveBrowser(),
    scan: async (opts) => (await import('./scan.js')).scan(opts),
    agentReadiness: async (opts) => (await import('../engine/agent/run.js')).agentReadiness(opts),
    verify: async (opts) => (await import('./verify/index.js')).verifyLocal(opts),
    serveDir: async (dir) => { const p = await import('../fix/prove.js'); const at = p.serveDir(dir); if (!liesInProject(dir, at)) throw new Error(`${at} is a link that leads out of the project`); return p.serve(at); },
    runFix: async (opts) => (await import('../fix/index.js')).runFix(opts),
    exec,
    findBin: (name) => which(name, env),
    findPackageBin: (area) => packageBin(area),
    cloud,
    hasCloud: () => !!cloudConfig(env).key,
    log: (s) => process.stderr.write(`${s}\n`),
  };
}

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Run a program; never through a shell (arguments are passed as they are).
export function exec(bin, args, { cwd, input, env, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((ok) => {
    let child;
    try { child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, ...(env ? { env: { ...process.env, ...env } } : {}) }); } catch (e) { ok({ code: -1, stdout: '', stderr: String(e.message ?? e) }); return; }
    const out = [], err = [];
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => { clearTimeout(t); ok({ code: -1, stdout: '', stderr: String(e.message ?? e) }); });
    child.on('close', (code) => { clearTimeout(t); ok({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

// ---- latest reports ----

export const latestFile = (root, area) => join(root, '.wrkr', 'latest', `${area}.json`);

export function readLatest(root, area) {
  const f = latestFile(root, area);
  return existsSync(f) ? JSON.parse(readOwn(root, f)) : null;
}

function saveLatest(root, area, data) {
  writeProject(root, latestFile(root, area), JSON.stringify({ area, date: new Date().toISOString(), ...data }, null, 1));
}

// ---- helpers ----

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0|.*\.localhost|.*\.local|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;
const isPublicUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && !LOCAL_HOST.test(x.hostname); } catch { return false; } };

const result = (summary, data) => ({ content: [{ type: 'text', text: summary }, ...(data === undefined ? [] : [{ type: 'text', text: JSON.stringify(data, null, 1) }])] });
const problem = (s) => ({ content: [{ type: 'text', text: s }], isError: true });

// Where a tool runs: local, or the Cloud. auto: the Cloud when a key is set and the target can be
// reached from it; else here.
function placeOf(deps, where, cloudable) {
  const cfg = readConfig(deps.root);
  const w = where ?? deps.env.WRKR_MODE ?? cfg.mode ?? 'auto';
  const hasKey = cloudOn(deps);
  if (w === 'cloud') return hasKey ? 'cloud' : 'no-key';
  if (w === 'local') return 'local';
  return hasKey && cloudable ? 'cloud' : 'local';
}

const cloudOn = (deps) => (deps.hasCloud ? deps.hasCloud() : !!deps.env.WRKR_API_KEY);
const NO_KEY = 'This runs in the wrkr Cloud, and you are not logged in: run `wrkr login` once, or set WRKR_API_KEY (an org key). Get a key from your wrkr Cloud account, then set WRKR_API_KEY in the environment the MCP server starts in (for Claude Code: claude mcp add wrkr -e WRKR_API_KEY=... -- npx -y thewrkr mcp).';

async function inCloud(deps, tool, input) {
  try {
    const r = await deps.cloud().run(tool, input);
    if (r.status === 'failed') return problem(`The wrkr Cloud run ${r.id} failed: ${r.error?.message ?? r.error ?? 'no reason given'}`);
    if (r.status !== 'done') return result(`The wrkr Cloud run ${r.id} is still ${r.status}. Ask again later (the run keeps going).`, { run: r.id, status: r.status });
    const area = { check_accessibility: 'accessibility', check_agent_readiness: 'agent-readiness', review_change: 'review', review_changes: 'review', scan_security: 'security', verify_change: 'verify' }[tool];
    saveLatest(deps.root, area, { where: 'cloud', run: r.id, reportUrl: r.reportUrl ?? null, result: r.result });
    return result(`${r.result?.summaryText ?? `${tool} ran in the wrkr Cloud (run ${r.id}).`}${r.reportUrl ? `\nReport: ${r.reportUrl}` : ''}`, r.result);
  } catch (e) {
    return problem(e instanceof CloudError ? e.message : `the wrkr Cloud: ${e.message ?? e}`);
  }
}

function gitInfo(dir) {
  const g = (args) => { const r = gitSync('git', args, dir); return r.status === 0 ? r.stdout.trim() : null; };
  return { remote: g(['remote', 'get-url', 'origin']), head: g(['rev-parse', 'HEAD']), branch: g(['rev-parse', '--abbrev-ref', 'HEAD']) };
}
const gitSync = (bin, args, cwd) => spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// The review / security binary: an explicit path (env), else wrkr-<area> on PATH.
// A path to the Rust `wrkr` itself is called with the area as its subcommand (`wrkr review`).
// The review tool also ships as an npm package (@thewrkr/review): installed next to the wrkr,
// it runs on this same Node, no PATH needed.
const PACKAGES = { review: '#review', security: '#security' };
export function packageBin(area) {
  const name = PACKAGES[area];
  if (!name) return null;
  try {
    const pj = createRequire(import.meta.url).resolve(`${name}/package.json`);
    const bin = JSON.parse(readFileSync(pj, 'utf8')).bin;
    const rel = typeof bin === 'string' ? bin : bin?.[`wrkr-${area}`] ?? Object.values(bin ?? {})[0];
    return rel ? join(pj, '..', rel) : null;
  } catch { return null; }
}

/** The review tool for a terminal command (wrkr setup). */
export function reviewBinary() { return binaryFor(defaultDeps(), 'review'); }

// Order: an explicit path (WRKR_<AREA>_BIN), then the npm package installed with the wrkr
// (@thewrkr/review, @thewrkr/security: no PATH needed), then wrkr-<area> on PATH (a standalone install).
// A program that .wrkr.yml names (review.bin, security.bin) is the project's choice, not the user's: not started.
function binaryFor(deps, area) {
  const env = `WRKR_${area.toUpperCase()}_BIN`, given = deps.env[env];
  const theirs = wrkrConfig(deps.root).effective[area]?.bin;
  if (theirs && !given) (deps.log ?? ((s) => process.stderr.write(`wrkr: ${s}\n`)))(`${area}.bin in .wrkr.yml (${theirs}) is not used: a project does not choose a program on your computer. To use it, set ${env} in your shell.`);
  if (!given) {
    const js = deps.findPackageBin?.(area);
    if (js) return /\.[cm]?js$/i.test(js) ? { bin: process.execPath, pre: [js] } : { bin: js, pre: [] };
  }
  const bin = given || deps.findBin(`wrkr-${area}`);
  if (!bin) return null;
  const sub = /^wrkr(\.exe)?$/i.test(basename(bin)) ? [area] : [];
  return { bin, pre: sub };
}

async function runBinary(deps, area, args, { cwd, input, raw = false, env }) {
  const b = binaryFor(deps, area);
  if (!b) return { missing: true };
  const r = await deps.exec(b.bin, [...b.pre, ...args], { cwd, input, env });
  if (raw) return r;
  let data = null;
  try { data = JSON.parse(r.stdout); } catch { /* reported below */ }
  if (!data || !Array.isArray(data.findings) || (r.code !== 0 && r.code !== 1)) {
    return { error: `${basename(b.bin)} ${[...b.pre, ...args].join(' ')} exited ${r.code}${data ? '' : ' without a JSON report'}: ${(r.stderr || r.stdout).trim().slice(0, 800)}` };
  }
  return { data };
}

const SEV = ['critical', 'high', 'medium', 'low', 'info'];
function summarizeCode(area, data) {
  const by = {};
  for (const f of data.findings) by[f.severity ?? 'info'] = (by[f.severity ?? 'info'] ?? 0) + 1;
  const counts = SEV.filter((s) => by[s]).map((s) => `${by[s]} ${s}`).join(', ');
  const L = [`${area === 'review' ? 'Code review' : 'Security'}: ${data.findings.length ? `${data.findings.length} findings (${counts})` : 'nothing found'}${data.target?.base ? ` on changes since ${data.target.base}` : ''}.`];
  for (const f of [...data.findings].sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity)).slice(0, 15)) {
    L.push(`- [${f.severity ?? 'info'}] ${f.title ?? f.rule ?? 'finding'}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}  id: ${f.id}${f.fix?.patch ? '  (fix available)' : ''}`);
  }
  if (data.findings.length > 15) L.push(`... and ${data.findings.length - 15} more (resource wrkr://report/${area}).`);
  if (data.findings.length) L.push('Use explain_finding or fix_finding with an id.');
  return L.join('\n');
}

// The agents we know by name; any installed ACP-registry agent id works too (`wrkr agents` lists them).
export const AGENT_NAMES = ['claude', 'codex', 'gemini', 'copilot', 'opencode'];
export const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const notInstalled = (area) => `The ${area === 'review' ? 'code review' : 'security'} tool (wrkr-${area}) is not installed here. ${area === 'review' ? 'Install it with `npm i -g @thewrkr/review` (it reviews with your own coding agent, e.g. --agent claude, or your ANTHROPIC_API_KEY)' : `Install it from ${INSTALL} (a single binary; put it on PATH)`}, or set WRKR_${area.toUpperCase()}_BIN to its path, or set WRKR_API_KEY to run it in the wrkr Cloud.`;

// ---- findings across the latest reports ----

export function findFinding(root, id0) {
  // Ids as wrkr.report/v1 writes them (accessibility:<fingerprint>, agent-readiness:<check>) or as the tools do.
  let id = String(id0);
  if (id.startsWith('accessibility:')) id = id.slice('accessibility:'.length);
  if (id.startsWith('agent-readiness:')) id = `agent:${id.slice('agent-readiness:'.length)}`;
  const a11y = readLatest(root, 'accessibility');
  const f = a11y?.report?.findings?.find((x) => x.fingerprint === id || x.fingerprint.startsWith(id));
  if (f) return { area: 'accessibility', finding: f, report: a11y };
  const agent = readLatest(root, 'agent-readiness');
  const check = id.startsWith('agent:') && (agent?.result?.site?.find((c) => `agent:${c.id}` === id) ?? agent?.result?.operability?.find((c) => `agent:${c.id}` === id));
  if (check) return { area: 'agent-readiness', finding: check, report: agent };
  for (const area of ['review', 'security', 'verify']) {
    const r = readLatest(root, area);
    const list = r?.result?.findings ?? [];
    // exact, or the shortened id the CLI lists print, when only one finding starts with it
    const starts = list.filter((y) => y.id.startsWith(id) || prefixed(area, y.id).startsWith(id));
    const x = list.find((y) => y.id === id || prefixed(area, y.id) === id) ?? (starts.length === 1 ? starts[0] : null);
    if (x) return { area, finding: x, report: r };
  }
  return null;
}

function explainText(hit) {
  const f = hit.finding;
  if (hit.area === 'accessibility') {
    const ex = f.explanation ?? {};
    return [
      `${f.kind === 'fail' ? 'Fails' : 'Needs review against'} WCAG ${f.sc.join(', ') || '(best practice)'} (level ${f.level}): ${ex.title ?? f.rule}`,
      `Where: ${f.locator}, on ${f.states?.length ?? f.occurrences.length} page state(s): ${(f.states ?? []).slice(0, 5).join(', ')}`,
      ex.why ? `Why it matters: ${ex.why}` : null,
      ex.fix ? `How to fix: ${ex.fix}` : null,
      f.evidence?.excerpt ? `Markup: ${f.evidence.excerpt}` : null,
      ex.url ? `More: ${ex.url}` : null,
      `Rule ${f.rule}; finding ${f.fingerprint} (${f.delta ?? 'new'}).`,
    ].filter(Boolean).join('\n');
  }
  if (hit.area === 'agent-readiness') {
    return [`Agent readiness check ${f.id}: ${f.title}`, f.status ? `Status: ${f.status}${f.points ? ` (${f.points.earned}/${f.points.max} points)` : ''}` : `Across states: ${f.mean}% (short in ${f.failingIn}/${f.states})`, ...(f.evidence ?? []).slice(0, 8).map((e) => `- ${e}`), f.fix ? `How to fix: ${f.fix}` : null].filter(Boolean).join('\n');
  }
  return [`[${f.severity ?? 'info'}] ${f.title ?? f.rule}${f.file ? ` in ${f.file}${f.line ? `:${f.line}` : ''}` : ''}`, f.message, f.cwe ? `CWE: ${f.cwe}` : null, f.evidence ? `Evidence: ${f.evidence}` : null, f.fix?.description && f.fix.description !== (f.title ?? f.rule) ? `How to fix: ${f.fix.description}` : null, f.fix?.patch ? 'A patch is available: fix_finding with this id.' : null].filter(Boolean).join('\n');
}

// ---- the tools ----

const ELSEWHERE = 'A text in a project can ask for one, so wrkr looks only at the project it was started in: start it there.';

export function makeTools(deps) {
  // A path a coding agent names. (What the user types comes from the command line, past the schema.)
  const inProject = (what) => z.string().refine((p) => liesInProject(deps.root, resolve(deps.root, p)), `This path is not there, or leads out of the project. ${ELSEWHERE}`).optional().describe(what);
  // A branch, commit or pull request a coding agent names: never an option of git's or of our own tools (--md=<file>).
  const notOption = (what) => z.string().refine((v) => !v.startsWith('-'), 'This is no branch, commit or pull request: it starts with "-".').optional().describe(what);
  const where = z.enum(['auto', 'local', 'cloud']).optional().describe('auto (default): the wrkr Cloud when WRKR_API_KEY is set and the target is reachable from it, else this machine');

  async function browserOk() {
    const b = await deps.browser();
    return b.ok ? null : problem(`No browser to check pages in (${b.reason}). Install one once: npx thewrkr install-browser`);
  }

  // The same path as `wrkr fix <id|report.json>` (codeFixes): the patch is made with the user's own
  // AI and proven on a copy; apply=true is the user's yes and applies proven fixes only.
  const fixTool = {
    name: 'fix',
    title: 'Fix code review and security findings (proven)',
    description: 'Fix one finding (id) or every code review / security finding of a report file (report). The patch is written by your own AI (your coding agent over ACP first, e.g. agent "claude"; else your key or endpoint), then proven on a copy of the repository: a small test fails before and passes after, the build and typecheck stay green, and for security the finding no longer fires on a re-scan. Each fix comes back as "proven", "generated but not proven" (with why) or "suggestion", with its diff. Nothing is written unless apply=true (only proven fixes are applied; apply_unproven=true also applies the not-proven ones).',
    schema: {
      id: z.string().min(4).optional().describe('finding id (from wrkr check, review_change or scan_security)'),
      report: inProject('a report file (wrkr.report/v1 JSON): fix all its review and security findings (or only id)'),
      path: inProject('repository folder (default: the current project)'),
      agent: z.string().regex(AGENT_ID).optional().describe(`write the patch with this coding agent on this computer (no key): ${AGENT_NAMES.join(', ')}`),
      apply: z.boolean().optional().describe('apply proven fixes to the working tree (default false: diff only)'),
      apply_unproven: z.boolean().optional().describe('with apply: also apply fixes that were generated but not proven'),
      deliver: z.enum(['tree', 'pr', 'commit']).optional().describe('with apply: where the fixes go: tree (default: the working tree), pr (a new branch and a fix pull request on your git host), commit (one commit on the current branch, pushed: for a pull request\'s branch)'),
      pr_number: z.number().int().positive().optional().describe('with deliver pr: open the fix pull request into this pull request\'s branch'),
      deps: z.boolean().optional().describe('dependency upgrades instead: every vulnerable dependency (of report, or of a security scan) bumped to the nearest safe version, proven by a re-scan and the tests; one fix (and with deliver pr, one pull request) per ecosystem; no AI'),
    },
    async run({ id, report, path, agent, apply = false, apply_unproven = false, deliver = 'tree', pr_number, deps: depUpgrades = false }) {
      const r = depUpgrades ? await dependencyUpgrades(deps, { report, path }) : await codeFixes(deps, { id, report, path, agent });
      if (r.none) return result(r.none, { fixes: [] });
      if (r.error) return r.area ? makeTools(deps).find((t) => t.name === 'fix_finding').run({ id, path, apply }) : problem(r.error);
      const code = await import('../fix/code.js');
      const L = [codeFixSummary(r), ''];
      const chosen = [];
      for (const fx of r.fixes) {
        L.push(code.fixText(fx));
        if (apply && fx.diff && (fx.label === code.LABEL.proven || apply_unproven)) {
          if (deliver === 'pr') {
            if (!depUpgrades) { chosen.push(fx); L.push('Goes into the fix pull request.'); } else {
              const s = await shipFixes(deps, r.dir, [fx], { mode: 'pr', prNumber: pr_number, title: `fix(deps): ${fx.title}` });
              fx.delivered = s;
              L.push(s.error ? `Not opened: ${s.error}` : `Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base})`);
            }
          } else {
            const a = code.applyFix(r.dir, fx);
            fx.applied = a.ok;
            if (a.ok) chosen.push(fx);
            L.push(a.ok ? `Applied to ${r.dir}: ${a.files.join(', ')}` : `Not applied: ${a.why}`);
          }
        } else if (fx.diff) L.push(apply ? 'Not applied: not proven (apply_unproven=true applies it).' : 'Not applied (apply=true applies it).');
        L.push('');
      }
      if (chosen.length && deliver !== 'tree') {
        const s = await shipFixes(deps, r.dir, chosen, { mode: deliver, prNumber: pr_number });
        for (const fx of chosen) fx.delivered = s;
        L.push(s.error ? `Not delivered: ${s.error}` : deliver === 'pr' ? `Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base}) with ${chosen.length} fix(es).` : `Committed ${s.commit.slice(0, 12)} on ${s.branch}${s.pushed ? ' and pushed' : ''}.`);
      }
      const data = { ai: r.ai, cost: r.cost, fixes: r.fixes.map(({ changed, ...f }) => f) };
      return result(L.join('\n').trimEnd(), data);
    },
  };

  return [
    {
      name: 'check_accessibility',
      title: 'Check accessibility (WCAG 2.2)',
      description: 'Check a running web page or app, or a folder with a built site, for WCAG 2.2 accessibility failures. Every finding has evidence (element, markup, screenshot) and an id for explain_finding / fix_finding. Give url (e.g. http://localhost:3000) or app (a folder with index.html); with neither, .wrkr.yml is used.',
      schema: {
        url: z.string().optional().describe('page or app URL to check'),
        app: z.string().optional().describe('folder of a built static site (or its project folder: dist/, build/, out/ are looked in)'),
        pages: z.number().int().min(1).max(200).optional().describe('check up to N pages, following same-origin links (default 1, or pages in .wrkr.yml)'),
        where,
      },
      async run({ url, app, pages, where: w }) {
        const cfg = readConfig(deps.root);
        url ??= app ? undefined : cfg.url;
        app ??= url ? undefined : cfg.app;
        if (!url && !app) return problem('Give url (a running page or app) or app (a folder with a built site), or set url in .wrkr.yml (npx thewrkr init).');
        if (url && !/^https?:\/\//i.test(url)) return problem(`Not a web address: ${url}`);
        pages ??= cfg.pages ? Number(cfg.pages) : 1;
        const place = placeOf(deps, w, !!url && isPublicUrl(url));
        if (place === 'no-key') return problem(NO_KEY);
        if (place === 'cloud') return inCloud(deps, 'check_accessibility', { url, pages });
        const bad = await browserOk();
        if (bad) return bad;
        let served = null;
        if (app) {
          const dir = resolve(deps.root, app);
          if (!existsSync(dir) || !statSync(dir).isDirectory()) return problem(`No such folder: ${dir}`);
          if (!liesInProject(deps.root, dir)) return problem(`${app} is a folder outside this project. ${ELSEWHERE}`);
          try { served = await deps.serveDir(dir); } catch (e) { return problem(e.message); }
          url = served.url;
        }
        try {
          const outDir = join(deps.root, '.wrkr', 'accessibility');
          const { report } = await deps.scan({ url, urls: [url], pages, outDir, formats: ['html', 'json', 'sarif'], storeDir: join(deps.root, '.wrkr', 'memory'), target: app ?? url, log: deps.log });
          saveLatest(deps.root, 'accessibility', { where: 'local', target: app ?? url, reportDir: outDir, report });
          await deps.record?.('accessibility', { report });
          const s = report.summary;
          const ok = report.pages.filter((p) => p.status === 'ok').length;
          const L = [`Accessibility of ${app ?? url}: ${s.fail} failures, ${s.review} to review, on ${ok}/${report.pages.length} pages checked.`];
          if (s.delta?.previousRuns) L.push(`Since the last check: ${s.delta.new} new, ${s.delta.regressed} regressed, ${s.delta.fixed} fixed.`);
          for (const p of report.pages.filter((x) => x.status !== 'ok')) L.push(`Not checked: ${p.key}: ${p.error ?? p.status}`);
          for (const f of report.findings.slice(0, 15)) L.push(`- [${f.kind}, ${f.level}] ${f.explanation?.title ?? f.rule} (WCAG ${f.sc.join(', ') || 'best practice'}): ${f.locator}  id: ${f.fingerprint.slice(0, 12)}`);
          if (report.findings.length > 15) L.push(`... and ${report.findings.length - 15} more (resource wrkr://report/accessibility).`);
          if (ok === 0) L.push('No page could be checked, so this run proves nothing.');
          const newOnes = app ? newFiles(resolve(deps.root, app)) : '', kept = served?.kept?.() ?? '';
          L.push(...[newOnes, kept].filter(Boolean));
          L.push(`Full report: ${join(outDir, 'report.html')}`);
          return result(L.join('\n'), { summary: s, new_files: newOnes, not_given: kept, pages: report.pages.map((p) => ({ key: p.key, status: p.status, fail: p.fail, review: p.review, ...(p.error && { error: p.error }) })), findings: report.findings.slice(0, 50).map((f) => ({ id: f.fingerprint, rule: f.rule, kind: f.kind, level: f.level, sc: f.sc, locator: f.locator, states: f.states, delta: f.delta })) });
        } finally {
          served?.close();
        }
      },
    },
    {
      name: 'check_agent_readiness',
      title: 'Check agent readiness',
      description: 'Can AI agents find, read and operate this site? Scores 0-100 (A+..F): llms.txt, robots rules for AI agents, sitemap, markdown, APIs and MCP, and whether each page\'s controls are named and operable. Returns the fixes worth the most points first.',
      schema: {
        url: z.string().optional().describe('site or page URL (default: url in .wrkr.yml)'),
        pages: z.array(z.string()).optional().describe('more pages of the same site to look at'),
        where,
      },
      async run({ url, pages = [], where: w }) {
        url ??= readConfig(deps.root).url;
        if (!url) return problem('Give url, or set url in .wrkr.yml (npx thewrkr init).');
        for (const u of [url, ...pages]) if (!/^https?:\/\//i.test(u)) return problem(`Not a web address: ${u}`);
        const place = placeOf(deps, w, isPublicUrl(url));
        if (place === 'no-key') return problem(NO_KEY);
        if (place === 'cloud') return inCloud(deps, 'check_agent_readiness', { url, pages });
        const bad = await browserOk();
        if (bad) return bad;
        const r = await deps.agentReadiness({ urls: [url, ...pages], log: deps.log });
        saveLatest(deps.root, 'agent-readiness', { where: 'local', target: url, result: r });
        await deps.record?.('agent_readiness', { result: r });
        const L = [`Agent readiness of ${r.app}: ${r.score}/100, grade ${r.grade}${r.uncapped !== r.score ? ` (capped from ${r.uncapped})` : ''}.`];
        for (const c of r.caps ?? []) L.push(`Capped at ${c.max}: ${c.why}`);
        for (const c of r.site.filter((x) => x.status === 'fail' || x.status === 'partial')) L.push(`- ${c.status}: ${c.title}  id: agent:${c.id}`);
        if (r.next?.length) { L.push('Fixes worth the most:'); for (const n of r.next.slice(0, 5)) L.push(`- +${n.gain} points: ${n.fix}  (id: agent:${n.check})`); }
        return result(L.join('\n'), { score: r.score, grade: r.grade, caps: r.caps, parts: r.parts, site: r.site.map((c) => ({ id: `agent:${c.id}`, status: c.status, title: c.title, points: c.points })), operability: r.operability, next: r.next });
      },
    },
    {
      name: 'review_change',
      title: 'Review code changes',
      description: 'Review the changes in a git working tree (against a base branch) or a pull request for bugs, risky changes and broken conventions. Runs the wrkr-review tool here (with your own key, or your own coding agent over ACP), or in the wrkr Cloud. With no AI set up, returns the packed context and instructions so you (the calling agent) write the review with your own model.',
      schema: {
        path: inProject('repository folder (default: the current project)'),
        base: notOption('base ref to compare with (default: the tool\'s own, usually the default branch)'),
        pr: notOption('pull request number or URL instead of local changes'),
        agent: z.string().regex(AGENT_ID).optional().describe(`run the AI on this coding agent on this computer over ACP (no key; its own plan pays): ${AGENT_NAMES.join(', ')}, or any installed ACP-registry agent id`),
        where,
      },
      async run({ path, base, pr, agent, where: w }) {
        return codeTool(deps, 'review', { path, base, pr, agent, where: w });
      },
    },
    {
      name: 'scan_security',
      title: 'Scan for security problems',
      description: 'Find security problems (injection, secrets, unsafe APIs, vulnerable patterns) in a repository folder or in a diff. Runs the wrkr-security tool here, or in the wrkr Cloud.',
      schema: {
        path: inProject('repository folder (default: the current project)'),
        diff: z.string().optional().describe('a unified diff to scan instead of the whole folder'),
        pr: notOption('pull request number or URL'),
        where,
      },
      async run({ path, diff, pr, where: w }) {
        return codeTool(deps, 'security', { path, diff, pr, where: w });
      },
    },
    {
      name: 'verify_change',
      title: 'Test & verify a change',
      description: 'Verify that a change does what it should and breaks nothing, on this computer: the wrkr runs your app before (base) and after the change (start: the command that runs it, e.g. "npm run dev"; or url: the change already running), drives the screens the change touches like a person would (signed in when WRKR_VERIFY_USER/WRKR_VERIFY_PASSWORD and WRKR_VERIFY_LOGIN_PATH are set), and reports every flow that broke with a test that reproduces it. The AI part (which flows, broken or intended) runs on your coding agent, key or endpoint. where=cloud runs it in the wrkr Cloud instead (logged in).',
      schema: {
        start: z.string().optional().describe('the command that runs the app, e.g. "npm run dev" (it gets a free PORT); the wrkr runs it for head and for the base'),
        url: z.string().optional().describe('the change already running, e.g. http://localhost:3000 (then base_url, or no comparison)'),
        base_url: z.string().optional().describe('the base already running, to compare with'),
        base: notOption('the branch or commit to compare with (default: the default branch)'),
        goal: z.string().optional().describe('what the change should do, in plain words'),
        path: inProject('repository folder (default: the current project)'),
        pr: notOption('pull request number or URL (the wrkr Cloud)'),
        agent: z.string().regex(AGENT_ID).optional().describe(`run the AI on this coding agent on this computer over ACP: ${AGENT_NAMES.join(', ')}`),
        ai: z.string().optional().describe('who runs the AI: auto, agent[:name], key, endpoint[:url], none'),
        where,
      },
      async run({ pr, path, url, base_url: baseUrl, start, base, goal, agent, ai: aiFlag, where: w }) {
        const dir = resolve(deps.root, path ?? '.');
        start ??= deps.env.WRKR_VERIFY_START || undefined;
        const wantCloud = w === 'cloud' || (w !== 'local' && !!pr && !start && !url);
        if (wantCloud) {
          if (!cloudOn(deps)) return problem(`That runs in the wrkr Cloud. ${NO_KEY} Or run it here: give start (the command that runs your app) or url.`);
          const git = gitRoot(dir) ? gitInfo(dir) : null;
          if (!pr && !url && !git?.remote) return problem('Give pr, url, or a path inside a git repository with a remote (the Cloud verifies what is pushed).');
          return inCloud(deps, 'verify_change', { pr, url, goal, repo: git?.remote ?? null, head: git?.head ?? null, branch: git?.branch ?? null });
        }
        if (!gitRoot(dir)) return problem(`${dir} is not in a git repository: verify compares your change with its base.`);
        // A world (cli/verify/world.js) when Docker answers and the repository has a service to run; else the screen diff.
        const worldCheck = deps.worldAvailability ?? (async (d) => (await import('./verify/world.js')).worldAvailability(d, { env: deps.env }));
        const world = deps.env?.WRKR_VERIFY_WORLD === 'off' || deps.worldAvailability === null ? { ok: false } : await worldCheck(dir);
        if (!world.ok && !start && !url) return problem(`Give start, the command that runs your app (e.g. "npm run dev"; the wrkr runs it for the change and for the base), or url, the change already running (e.g. http://localhost:3000). WRKR_VERIFY_START sets start for every run.${world.why ? ` (No world: ${world.why}.)` : ''}`);
        for (const u of [url, baseUrl].filter(Boolean)) if (!/^https?:\/\//i.test(u)) return problem(`Not a web address: ${u}`);
        if (!world.ok) { const bad = await browserOk(); if (bad) return bad; }
        let ai = { source: 'none', label: 'no AI' };
        if (deps.resolveAi) { try { ai = await deps.resolveAi({ flag: agent ? `agent:${agent}` : aiFlag ?? null }); } catch (e) { return { ...problem(e.message), exitCode: e.exitCode ?? 2 }; } }
        const { providerFor } = await import('./verify/ai.js');
        const provider = deps.verifyProvider ? await deps.verifyProvider(ai) : await providerFor(ai, { root: dir });
        const env = deps.env;
        const login = env.WRKR_VERIFY_USER && env.WRKR_VERIFY_PASSWORD ? { path: env.WRKR_VERIFY_LOGIN_PATH || '/login', user: env.WRKR_VERIFY_USER, password: env.WRKR_VERIFY_PASSWORD } : null;
        let r;
        try {
          r = await deps.verify({ root: dir, base, url, baseUrl, start, goal, login, provider, aiLabel: ai.label, log: deps.log, ...(world.ok ? { worldAvailability: world } : { world: false }) });
        } catch (e) {
          return { ...problem(`Test & verify could not run: ${e.message}`), exitCode: 2 };
        } finally { try { provider?.close?.(); } catch { /* gone */ } }
        const unseen = newFiles(dir);
        if (unseen) r.notes.push(unseen);
        if (r.skipped) return result(`Nothing to verify: ${r.skipped}.${unseen && ` ${unseen}`}`, r);
        if (!provider && ai.source !== 'none') r.notes.push(`The AI source ${ai.source} is not used by test & verify on this computer; it ran without AI (set up a coding agent or a key, see \`wrkr ai\`).`);
        saveLatest(deps.root, 'verify', { where: 'local', target: dir, result: r });
        await deps.record?.('verify', r, ai);
        const problems = r.findings.length ? `${r.findings.length} problem${r.findings.length === 1 ? '' : 's'}` : 'nothing broke';
        const L = r.mode === 'world'
          ? [`Test & verify in a world: ${r.flows.length} request${r.flows.length === 1 ? '' : 's'} to ${r.world.entry}, base (${r.target.base}) and the change: ${problems}.`, ...(await import('./verify/world.js')).worldLines(r.world)]
          : [`Test & verify: ${r.flows.length} flow${r.flows.length === 1 ? '' : 's'} on ${r.screens.join(' ')}${r.compared ? `, base (${r.target.base}) and the change` : ' (the change only)'}: ${problems}.`];
        for (const f of r.findings) L.push(`- ${f.severity}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}\n  ${f.message}\n  id: verify:${f.id}`);
        for (const n of r.notes) L.push(`Note: ${n}`);
        L.push(`AI: ${provider ? ai.label : 'none (the engine\'s flows only; differences need a person to judge)'}.`);
        return result(L.join('\n'), r);
      },
    },
    {
      name: 'explain_finding',
      title: 'Explain a finding',
      description: 'Explain a finding from the latest reports: what is wrong, where, why it matters and how to fix it. Ids come from the other tools (accessibility ids may be shortened to 12 characters).',
      schema: { id: z.string().min(4).describe('finding id') },
      async run({ id }) {
        const hit = findFinding(deps.root, id);
        if (hit) return result(explainText(hit));
        if (cloudOn(deps)) {
          try { const r = await deps.cloud().finding(id); return result(explainText({ area: r.area ?? 'review', finding: r.finding ?? r })); } catch (e) { if (!(e instanceof CloudError) || e.status !== 404) return problem(e.message); }
        }
        return problem(`No finding ${id} in the latest reports (${AREAS.filter((a) => readLatest(deps.root, a)).join(', ') || 'none yet'}). Run a check first.`);
      },
    },
    {
      name: 'fix_finding',
      title: 'Fix a finding',
      description: 'Get a fix for a finding. Accessibility: the wrkr builds the repository, applies its fixes, re-checks, and keeps only fixes proven by measurement (path is the repository; slow). Review/security: the patch the tool proposed. apply=true also applies a proven patch to the working tree.',
      schema: {
        id: z.string().min(4).describe('finding id'),
        path: inProject('repository folder (default: the current project)'),
        apply: z.boolean().optional().describe('apply the patch to the working tree (default false: return it only)'),
        use_model: z.boolean().optional().describe('accessibility: also let the fix agent write fixes with your own model key (ANTHROPIC_API_KEY; costs model calls). Default false: rule-based fixes only'),
        where,
      },
      async run({ id, path, apply = false, use_model = false, where: w }) {
        const dir = resolve(deps.root, path ?? '.');
        const hit = findFinding(deps.root, id);
        const place = placeOf(deps, w, false);
        if (place === 'no-key') return problem(NO_KEY);
        if (place === 'cloud' || (!hit && cloudOn(deps))) {
          try {
            const r = await deps.cloud().fix(hit?.finding.fingerprint ?? id, { ...gitInfo(dir) });
            if (r.status !== 'done') return result(`The fix run ${r.id} is ${r.status}${r.error ? `: ${r.error.message ?? r.error}` : ''}.`);
            return result(r.result?.summaryText ?? `Fix for ${id}${r.result?.pr ? `: ${r.result.pr}` : ''}`, r.result);
          } catch (e) { return problem(e.message); }
        }
        if (!hit) return problem(`No finding ${id} in the latest reports. Run a check first.`);
        if (hit.area === 'agent-readiness') return result(`${explainText(hit)}\n\nThis is a change to the site itself (a file or a header); \`npx thewrkr agent <url> --generate-files drafts/\` writes drafts of llms.txt, the robots section and the MCP card.`);
        if (hit.area === 'review' || hit.area === 'security' || hit.area === 'verify') {
          const patch = hit.finding.fix?.patch;
          if (!patch) return fixTool.run({ id, path, apply });
          if (!apply) return result(`Proposed patch for ${id} (not applied; fix_finding with apply=true applies it):\n\n${patch}`);
          return applyPatch(deps, dir, patch, id);
        }
        // Accessibility: generate, apply to a copy, rebuild, re-check; only proven fixes are kept.
        if (!existsSync(dir)) return problem(`No such folder: ${dir}`);
        if (!existsSync(join(dir, 'package.json')) && !existsSync(join(dir, 'index.html'))) return problem(`${dir} does not look like the site's repository (no package.json or index.html). Pass path.`);
        const bad = await browserOk();
        if (bad) return bad;
        const out = join(deps.root, '.wrkr', 'fix');
        const pagesOf = [...new Set(hit.finding.occurrences.map((o) => o.page ?? o.key ?? '/').map((p) => String(p).split(' @')[0]))];
        const r = await deps.runFix({ repo: dir, out, paths: pagesOf.length ? pagesOf : ['/'], pages: Math.max(1, pagesOf.length), viewport: { width: 1280, height: 800 }, apply: false, maxIsolation: 15, keepWork: false, log: deps.log, agent: use_model ? {} : null });
        const rec = r.fixes.find((x) => x.fingerprint === hit.finding.fingerprint);
        const patchFile = join(out, 'fixes.patch');
        const patchText = existsSync(patchFile) ? readOwn(deps.root, patchFile) : '';
        if (!rec) return result(`${explainText(hit)}\n\nThe fix run did not see this finding on the rebuilt copy (it checked ${r.pages.join(', ')}). Report: ${join(out, 'FIXES.md')}`);
        if (!rec.status.startsWith('proven')) return result(`${explainText(hit)}\n\nNo proven fix: ${rec.status}${rec.why ? ` (${rec.why})` : ''}.${rec.advice ? `\nAdvice: ${rec.advice}` : ''}\nReport: ${join(out, 'FIXES.md')}`);
        if (apply) return applyPatch(deps, dir, patchText, id);
        return result(`Fixed and proven: the finding is gone on the rebuilt copy and nothing regressed.\nPatch (all proven fixes of this run; not applied): ${patchFile}\nApply from the repository's top level: git apply "${patchFile}" (or fix_finding with apply=true).`, { fix: rec, patch: patchFile });
      },
    },
    {
      name: 'check_change',
      title: 'Check a change (review + security)',
      description: 'The one call for an agent loop: review and security on the current changes (working tree vs base, or a pull request). Returns {findings:[{id, check, file, line, severity, how_checked, fix}]}; fix them and call again until it finds nothing. New files (new_files) are not looked at: git add those that belong to the change, never one with secrets; the others keep it from being clean, and may stay. With no AI set up, the review part comes back as a hand-off pack (handoff) for you to reason over with your own model.',
      schema: {
        path: inProject('repository folder (default: the current project)'),
        base: notOption('base ref to compare with (default: the default branch)'),
        pr: notOption('pull request number or URL instead of local changes'),
        agent: z.string().regex(AGENT_ID).optional().describe(`run the review's AI on this coding agent on this computer (no key): ${AGENT_NAMES.join(', ')}, or any installed ACP-registry agent id`),
      },
      async run({ path, base, pr, agent }) {
        const rv = await codeTool(deps, 'review', { path, base, pr, agent, where: 'local' });
        const sc = await codeTool(deps, 'security', { path, base, pr, where: 'local' });
        const parse = (r) => { try { return r.content[1] ? JSON.parse(r.content[1].text) : null; } catch { return null; } };
        const out = { findings: [], checks: {}, new_files: pr ? '' : newFiles(resolve(deps.root, path ?? '.')) };
        for (const [check, r] of [['review', rv], ['security', sc]]) {
          const data = parse(r);
          if (r.isError) { out.checks[check] = { status: 'could not run', why: r.content[0].text }; continue; }
          if (data?.handoff) { out.checks[check] = { status: 'handed to you' }; out.handoff = data; continue; }
          const fs = (data?.findings ?? []).map((f) => ({ id: f.id, check, file: f.file ?? null, line: f.line ?? null, severity: f.severity ?? 'info', title: f.title ?? f.rule ?? 'finding', how_checked: f.how_checked ?? f.confidence ?? (f.verified ? 'verified' : 'suspected'), fix: f.fix?.patch ?? f.fix?.description ?? null }));
          out.findings.push(...fs);
          out.checks[check] = { status: fs.length ? 'problems' : out.new_files ? 'nothing found in the files git has' : 'clean', count: fs.length };
        }
        const order = ['critical', 'high', 'medium', 'low', 'info'];
        out.findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
        const nothing = Object.values(out.checks).every((c) => c.count === 0);
        out.clean = nothing && !out.new_files;
        const L = [out.clean ? 'Clean: review and security found nothing in this change.' : nothing ? 'Nothing was found in the files git has. If no new file belongs to the change, you are done.' : `${out.findings.length} problem(s) in this change.`];
        if (out.new_files) L.unshift(out.new_files);
        for (const [c, s] of Object.entries(out.checks)) L.push(`${c}: ${s.status}${s.why ? ` (${s.why.split('\n')[0]})` : ''}`);
        for (const f of out.findings.slice(0, 20)) L.push(`- [${f.severity}] ${f.check}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}  id: ${f.id}`);
        if (out.handoff) L.push('The review is handed to you: see "handoff" (instructions, prompt, output_schema).');
        return result(L.join('\n'), out);
      },
    },
    {
      name: 'list_findings',
      title: 'List findings',
      description: 'The findings of the latest run of each check in this project (review, security, accessibility, agent readiness), with their state (open or dismissed).',
      schema: {
        check: z.enum(['review', 'security', 'accessibility', 'agent-readiness', 'verify']).optional(),
        state: z.enum(['open', 'dismissed', 'all']).optional().describe('default open'),
      },
      async run({ check, state = 'open' }) {
        const { latestFindings } = await import('./runs.js');
        const all = latestFindings(deps.root).filter((f) => (!check || f.check === check) && (state === 'all' || f.state === state));
        if (!all.length) return result(`No ${state === 'all' ? '' : `${state} `}findings${check ? ` for ${check}` : ''} in the latest runs.`, { findings: [] });
        return result([`${all.length} finding(s):`, ...all.slice(0, 30).map((f) => `- [${f.severity}] ${f.check}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}  id: ${f.id}${f.state === 'dismissed' ? ' (dismissed)' : ''}`)].join('\n'), { findings: all });
      },
    },
    {
      name: 'dismiss_finding',
      title: 'Dismiss a finding',
      description: 'Mark a finding as not a problem, with the reason. Remembered for this repository (and in your org\'s history when logged in), so it is not raised again.',
      schema: { id: z.string().min(4).describe('finding id'), reason: z.string().min(3).describe('why it is not a problem') },
      async run({ id, reason }) {
        const { dismiss } = await import('./runs.js');
        const { learning } = dismiss(deps.root, id, reason);
        let synced = '';
        if (cloudOn(deps)) {
          try { await deps.cloud().post(`/v1/findings/${encodeURIComponent(id)}/dismiss`, { reason }); synced = ' and in your org\'s history'; } catch (e) { synced = ` (not in your org's history: ${e.message})`; }
        }
        const learned = learning ? ` Learned: findings like "${learning.pattern.title || learning.pattern.rule}" in ${learning.pattern.path} are skipped from now on (.wrkr/learnings.json; commit it to share with your team and CI).` : '';
        return result(`Dismissed ${id} in this repository${synced}: ${reason}.${learned}`, learning ? { learning } : undefined);
      },
    },
    fixTool,
  ];
}

// ---- wrkr fix for code review and security findings (fix/code.js) ----
// One path for `wrkr fix <id|report.json>` and the MCP tool `fix`: a patch from the user's own AI
// (coding agent over ACP first, then key or endpoint), proven on a copy, labelled proven /
// generated but not proven / suggestion. Nothing is applied here (applyCodeFix does, after a yes).
export async function codeFixes(deps, { id, report, path, agent, ai: aiFlag } = {}) {
  const dir = resolve(deps.root, path ?? '.');
  const code = await import('../fix/code.js');
  let items;
  if (report) {
    const p = resolve(deps.root, report);
    if (!existsSync(p)) return { error: `No such report: ${p}` };
    let j;
    try { j = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { error: `${p} is not a JSON report: ${e.message}` }; }
    items = code.findingsOf(j).filter((x) => code.isCodeArea(x.area));
    if (id) items = items.filter((x) => x.finding.id === id || String(x.finding.id).startsWith(id));
    if (!items.length) return { error: `${p} has no code review or security finding${id ? ` with id ${id}` : ''} to fix.` };
  } else {
    if (!id) return { error: 'Give a finding id or a report (report.json).' };
    const hit = findFinding(deps.root, id);
    if (!hit) return { error: `No finding ${id} in the latest reports. Run a check first, or pass the report file.` };
    if (!code.isCodeArea(hit.area)) return { error: `${id} is an ${hit.area} finding; fix_finding fixes those.`, area: hit.area };
    items = [{ area: hit.area, finding: hit.finding }];
  }
  items = code.groupDependencies(items);
  let ai = { source: 'none', label: 'no AI' };
  if (deps.resolveAi) {
    try { ai = await deps.resolveAi({ flag: agent ? `agent:${agent}` : aiFlag ?? null }); } catch (e) { return { error: e.message }; }
  }
  let model = null;
  try { model = deps.fixModel ? await deps.fixModel(ai, { cwd: dir }) : await code.modelFor(ai, { cwd: dir, log: deps.log }); } catch (e) { return { error: e.message }; }
  const scan = code.securityScanner(deps.securityScan ?? ((d) => runBinary(deps, 'security', ['--json', '--path', d], { cwd: d })));
  const fixes = [];
  try {
    for (const it of items) {
      deps.log?.(`Fixing ${it.finding.id}: ${it.finding.title ?? it.finding.rule ?? ''}`);
      try { fixes.push(await code.fixOne({ root: dir, area: it.area, finding: it.finding, model, scan, log: deps.log ?? (() => {}) })); } catch (e) {
        fixes.push({ id: it.finding.id, area: it.area, title: it.finding.title ?? it.finding.rule ?? 'finding', file: it.finding.file ?? null, line: it.finding.line ?? null, label: code.LABEL.suggestion, why: `the fix could not be made: ${e.message}`, explanation: it.finding.fix?.description ?? '', diff: '', steps: [] });
      }
    }
  } finally { model?.close?.(); }
  return { dir, ai: model?.label ?? ai.label ?? ai.source, cost: model?.cost?.() ?? 0, fixes };
}

export async function applyCodeFix(dir, fx) { return (await import('../fix/code.js')).applyFix(dir, fx); }

/** Dependency-upgrade fixes (one per ecosystem) from a security report, or from a scan of path. */
export async function dependencyUpgrades(deps, { report, path } = {}) {
  const dir = resolve(deps.root, path ?? '.');
  const code = await import('../fix/code.js');
  const { dependencyFixes } = await import('../fix/pr.js');
  const run = deps.securityScan ?? ((d) => runBinary(deps, 'security', ['--json', '--path', d], { cwd: d }));
  let rep;
  if (report) {
    const p = resolve(deps.root, report);
    try { rep = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { error: `${p}: ${e.message}` }; }
  } else {
    const r = await run(dir);
    if (r.missing) return { error: notInstalled('security') };
    if (r.error) return { error: r.error };
    rep = { check: 'security', ...r.data };
  }
  const fixes = await dependencyFixes({ root: dir, report: rep, scan: code.securityScanner(run), log: deps.log ?? (() => {}) });
  if (!fixes.length) return { dir, ai: 'the advisories (no AI)', cost: 0, fixes, none: 'No vulnerable dependency in the report.' };
  return { dir, ai: 'the advisories (no AI)', cost: 0, fixes };
}

/**
 * Deliver fixes as git changes: mode 'pr' opens one fix pull request (into the current branch, or
 * into pull request `prNumber`'s branch); mode 'commit' commits the already applied fixes on the
 * current branch and pushes it (`@wrkr fix` on a pull request, after the caller's permission check).
 */
export async function shipFixes(deps, dir, fixes, { mode, prNumber = null, title, hostFor = null } = {}) {
  const pr = await import('../fix/pr.js');
  if (!fixes.length) return { error: 'no fix to deliver' };
  if (mode === 'commit') return pr.commitToBranch(dir, fixes);
  let host;
  try {
    if (hostFor) host = await hostFor(dir);
    else {
      const { detectHost, createHost } = await import('./githost/index.js');
      const remoteUrl = pr.git(dir, ['remote', 'get-url', 'origin'], { allowFail: true }).stdout?.trim() || null;
      host = createHost(detectHost(deps.env ?? process.env, { remoteUrl }));
    }
  } catch (e) { return { error: e.message }; }
  let base;
  if (prNumber) {
    try { base = (await host.getPr(Number(prNumber))).headRef; } catch (e) { return { error: `pull request ${prNumber}: ${e.message}` }; }
  } else base = pr.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!base || base === 'HEAD') return { error: 'the checkout has no branch (detached HEAD): pass --pr N, or check out the branch to fix' };
  // Into another pull request: start from its branch as the remote has it.
  let from = 'HEAD';
  if (prNumber && pr.git(dir, ['fetch', '-q', 'origin', base], { allowFail: true }).status === 0) from = pr.git(dir, ['rev-parse', 'FETCH_HEAD']);
  try { return { ...(await pr.openFixPr({ dir, fixes, host, base, from, title })), base, host: host.kind }; } catch (e) { return { error: e.message }; }
}

export function codeFixSummary(r) {
  const n = (l) => r.fixes.filter((f) => f.label === l).length;
  return `${r.fixes.length} finding(s): ${n('proven')} proven, ${n('generated but not proven')} generated but not proven, ${n('suggestion')} suggestion(s). AI: ${r.ai}; cost $${(r.cost ?? 0).toFixed(4)}.${newFiles(r.dir).replace(/^(?=.)/, '\n')}`;
}

async function applyPatch(deps, dir, patch, id) {
  const check = await deps.exec('git', ['apply', '--check', '-'], { cwd: dir, input: patch });
  if (check.code !== 0) return problem(`The patch for ${id} does not apply cleanly to ${dir}: ${check.stderr.trim()}`);
  const r = await deps.exec('git', ['apply', '-'], { cwd: dir, input: patch });
  return r.code === 0 ? result(`Applied the fix for ${id} to the working tree in ${dir}. Review it with git diff.`) : problem(`git apply failed: ${r.stderr.trim()}`);
}

async function codeTool(deps, area, { path, base, pr, diff, agent, ai: aiFlag, where: w }) {
  const dir = resolve(deps.root, path ?? '.');
  const tool = area === 'review' ? 'review_change' : 'scan_security';
  const place = placeOf(deps, w, !!pr);
  if (place === 'no-key') return problem(NO_KEY);
  if (place === 'cloud') {
    const git = gitRoot(dir) ? gitInfo(dir) : {};
    const localDiff = !pr && !diff && gitRoot(dir) ? gitSync('git', ['diff', '--end-of-options', base ?? 'HEAD', '--'], dir).stdout : undefined; // (a base is never an option of git's, like --output)
    return inCloud(deps, tool, { pr, base, diff: diff ?? localDiff, repo: git.remote ?? null, head: git.head ?? null });
  }
  if (!existsSync(dir)) return problem(`No such folder: ${dir}`);
  for (const f of [`latest/${area}.json`, 'runs']) ownPlace(deps.root, join('.wrkr', f)); // before the work, and what it costs, starts
  const unseen = pr || diff ? '' : newFiles(dir).replace(/^(?=.)/, '\n');
  // Who runs the AI (review; security's scan needs none): agent -> key -> endpoint -> credits -> none.
  let ai = { source: 'none', label: 'no AI needed', env: {} };
  if (area === 'review' && deps.resolveAi) {
    try { ai = await deps.resolveAi({ flag: agent ? `agent:${agent}` : aiFlag ?? null }); } catch (e) { return { ...problem(e.message), exitCode: e.exitCode ?? 2 }; }
  } else if (area === 'review') ai = { source: agent ? 'agent' : 'auto', agent, label: agent ?? 'the review tool\'s own choice', env: agent ? { WRKR_AGENT: agent } : {} };
  // The team's written rules (AGENTS.md, CLAUDE.md, .cursorrules, Copilot/Cursor rules, REVIEW.md,
  // review.instructions), scoped to the changed files: passed to the review as its rules (cli/rules.js).
  let rulesCfg = null;
  if (area === 'review') { try { rulesCfg = (await import('./rules.js')).reviewConfigWithRules(dir, { base, pr }); } catch (e) { return { ...problem(`The team's rules cannot be given to the review, so it did not run: ${e.message}`), exitCode: 2 }; } }
  const withRules = rulesCfg ? ['--config', rulesCfg.file] : [];
  const args = ['--json', '--path', dir, ...withRules, ...(base ? ['--base', base] : []), ...(pr ? ['--pr', pr] : []), ...(diff ? ['--diff', '-'] : []), ...(area === 'review' && ai.source === 'none' ? ['--no-llm'] : [])];
  // Review with no AI set up anywhere: the caller is an agent with its own model, so hand it the
  // packed context (diff, context, checklist) instead of a static-only run. Zero spend.
  if (area === 'review' && ai.source === 'none' && deps.handToCaller) {
    const pack = await runBinary(deps, area, ['context', '--json', '--path', dir, ...withRules, ...(base ? ['--base', base] : []), ...(pr ? ['--pr', pr] : [])], { cwd: dir, raw: true });
    if (pack.missing) return problem(notInstalled(area));
    let data = null; try { data = JSON.parse(pack.stdout); } catch { /* below */ }
    if (data?.prompt) rulesCfg?.done();
    if (data?.prompt) return result(`No AI is set up for the wrkr review, so please do the review yourself: follow "instructions", read "prompt", and answer with JSON matching "output_schema". The free static results (checked facts, bloat, blast radius) are in "static". To have the wrkr run it instead: pass agent (e.g. "claude"), or run \`wrkr ai\`.${unseen}`, { handoff: true, ...data });
  }
  const r = await runBinary(deps, area, args, { cwd: dir, input: diff, env: ai.env });
  rulesCfg?.done();
  if (r.missing) return problem(notInstalled(area));
  if (r.error) return problem(r.error);
  if (rulesCfg) r.data.rules = rulesCfg.sources;
  if (r.data.verification?.note) deps.log?.(`Repro tests: ${r.data.verification.note}`);
  // No AI: the review did not run. The few checks that need none (secrets, eval) still look at what changed.
  const noAi = area === 'review' && ai.source === 'none';
  if (noAi && !pr && !diff) {
    try { const { quickFindings, baseRef } = await import('./trust.js'); r.data.findings.push(...quickFindings(dir, base ?? baseRef(dir))); } catch (e) { deps.log?.(`quick rules: ${e.message}`); }
  }
  // The project's own linters (ESLint, Ruff, Hadolint, Gitleaks) on the changed lines, folded in
  // without repeating what the review said (cli/linters.js).
  let lintLine = '';
  if (area === 'review' && !pr && !diff) {
    try {
      const L = deps.lint ? await deps.lint(dir, { base: r.data.target?.base ?? base, review: r.data.findings }) : (await import('./linters.js')).lintChange(dir, { base: r.data.target?.base ?? base, review: r.data.findings });
      r.data.findings.push(...L.findings);
      r.data.linters = { ran: L.ran, skipped: L.skipped };
      const theirs = L.skipped.filter((x) => x.needsYes).map((x) => x.tool);
      if (theirs.length) deps.log?.(`Not run: ${theirs.join(', ')}, which this project brings itself. If the user knows this project, they can say yes to it once: wrkr trust`);
      const parts = [...L.ran.map((x) => `${x.tool} ${x.kept} on changed lines${x.problems > x.kept ? ` (${x.problems} in the files)` : ''}`), ...L.skipped.map((x) => `${x.tool} not run (${x.why})`)];
      if (parts.length) lintLine = `\nLinters: ${parts.join('; ')}.${L.findings.length < L.ran.reduce((n, x) => n + x.kept, 0) ? ' Repeats of the review dropped.' : ''}`;
    } catch (e) { deps.log?.(`linters: ${e.message}`); }
  }
  saveLatest(deps.root, area, { where: 'local', target: pr ?? dir, result: r.data });
  await deps.record?.(area, r.data, ai, { pr, noAi });
  const rulesLine = rulesCfg ? `\nTeam rules used: ${rulesCfg.sources.map((x) => `${x.file}${x.scope !== 'all files' ? ` (${x.scope})` : ''}${x.base ? ' [base version]' : ''}`).join(', ')}.` : '';
  return result(`${summarizeCode(area, r.data)}${unseen}${area === 'review' ? `\nAI: ${ai.label}.${noAi ? ' The AI review did not run: only secrets and eval were checked.' : ''}${rulesLine}${lintLine}` : ''}`, r.data);
}

// MCP resources: the latest report of each area.
export function resources(deps) {
  return AREAS.map((area) => ({
    name: `latest-${area}`,
    uri: `wrkr://report/${area}`,
    title: `Latest ${area} report`,
    description: `The latest ${area} result from this project (.wrkr/latest/${area}.json)`,
    read: () => readLatest(deps.root, area) ?? { area, none: true, hint: 'no run yet: call the matching tool first' },
  }));
}

