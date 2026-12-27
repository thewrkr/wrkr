#!/usr/bin/env node
// The one command line of the wrkr: `wrkr` (npm package thewrkr). docs/flows.md section 4.4.
// Code review and security run from their npm packages (@thewrkr/review, @thewrkr/security);
// accessibility and agent readiness are this package's own engines (cli/accessibility.js hosts their
// full options).
import '../engine/env.js';
import { newFiles, ownPlace, projectFile, readProject, writeProject } from '../engine/project.js';
import { existsSync, statSync, readFileSync, appendFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const COMMANDS = ['init', 'check', 'review', 'security', 'accessibility', 'verify', 'fix', 'explain', 'dismiss', 'report', 'learnings', 'address-rate', 'ai', 'login', 'logout', 'sync', 'mcp', 'config', 'doctor', 'hook', 'trust'];
const ALIASES = { a11y: 'accessibility', agents: 'agent-readiness' };
// Older commands: still here, not in the help (accessibility's own: wrkr accessibility --help).
const LEGACY = ['scan', 'map', 'agent', 'ledger', 'render', 'install-browser', 'setup', 'pr'];

export const HELP = `the wrkr ${VERSION}: code review, test & verify, security, and accessibility for people and agents

Usage
  wrkr                           what is here, and the one next command
  wrkr init [--agents]           .wrkr.yml and the CI file for your git host (--agents: an AGENTS.md block)
  wrkr check                     every check enabled in .wrkr.yml, one exit code, one report
  wrkr review                    code review of your changes
  wrkr security                  security: dependencies, secrets, code
  wrkr accessibility <url>       WCAG 2.2 A/AA for people, with evidence (alias a11y)
  wrkr accessibility <url> --agents  can AI agents find, read and use your site (alias agents)
  wrkr verify --start "npm run dev"  prove your change works: runs base and head, exercises what it
                                 touches, and reports the flows it broke, with a test to rerun
                                 (or --url http://localhost:3000 for an app already running)
  wrkr fix <id|report.json>      a proven fix: patch by your AI (--agent claude); a test fails before and
                                 passes after, build green, re-scanned; diff shown, applied on yes (--yes in CI);
                                 --pr opens a fix pull request (--pr N: into pull request N), --commit commits
                                 and pushes this branch; wrkr fix --deps [report.json]: dependency upgrades
  wrkr explain <id>              why it is a problem, how it was checked, how sure
  wrkr dismiss <id> <reason>     not a problem here: learned for this repository (.wrkr/learnings.json)
  wrkr learnings [delete <n>]    what this repository learned from dismissals; delete one
  wrkr address-rate [--weeks 8]  share of the wrkr's PR comments authors addressed before merge, weekly (GitHub)
  wrkr report [--format md|html]  the WCAG 2.2 conformance report (VPAT layout) from the last accessibility run
  wrkr ai                        your coding agents (signed in or not), keys, the order used; sign in
  wrkr login | logout | sync     the wrkr Cloud: sign in, sign out, upload your runs to your org's history
  wrkr mcp [install claude|cursor|vscode|codex]
                                 the MCP server for your coding agent; install writes its settings
  wrkr config check|migrate      check .wrkr.yml, or rewrite an old one as version 1
  wrkr trust [off]               yes to this project: its own linters and agent settings may run while you look at it
  wrkr doctor                    what is installed and set up here
  wrkr hook install|uninstall|status
                                 git hooks: secrets on commit, secrets + review + security on push

Flags
  --ai auto|agent[:name]|key|endpoint[:url]|credits|none
                                 who runs the AI (default auto: your agent, your key, your endpoint,
                                 the Cloud's credits once you said yes, else none)
  --base REF   --pr N            what to compare with; a pull request instead of local changes
  --json   --sarif               machine output on stdout
  --checks a,b                   with check: only these checks (review, security, accessibility, agent-readiness, verify)
  --out <dir>                    with check: also write wrkr-check.json and wrkr.sarif there
  --upload                       upload this run to your org's history (also automatic when logged in)
  --post                         in CI: put the result on the pull request (one status "the wrkr", one summary, inline comments)
  --start CMD  --url URL  --base-url URL  --goal TEXT
                                 with verify: how to run your app, or where it runs; what the change should do
  --repro FILE                   with verify: rerun a repro test (.wrkr/verify/*.json) against --url

Exit codes: 0 pass, 1 blocking findings, 2 could not run.`;

const GLOBAL_VALUE = ['ai', 'base', 'pr', 'path', 'diff', 'url', 'goal', 'where', 'agent', 'out', 'checks', 'start', 'base-url', 'repro'];
const GLOBAL_FLAG = ['pre-commit', 'pre-push', 'commit', 'deps', 'json', 'sarif', 'upload', 'apply', 'force', 'agents', 'yes', 'help', 'version', 'quiet', 'no-open', 'write', 'dry-run', 'post'];

export function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') o.help = true;
    else if (a === '-v' || a === '--version') o.version = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (GLOBAL_FLAG.includes(k)) o[k] = inline ?? true;
      // wrkr fix --pr: open a fix pull request (--pr N: into pull request N's branch)
      else if (k === 'pr' && inline === undefined && o._[0] === 'fix' && (argv[i + 1] === undefined || argv[i + 1].startsWith('-') || !/^\d+$|^https?:/.test(argv[i + 1]))) o.pr = true;
      else if (GLOBAL_VALUE.includes(k) || inline !== undefined) { const v = inline ?? argv[++i]; if (v === undefined) throw new Error(`--${k} needs a value`); o[k] = v; }
      else o[k] = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : true;
    } else o._.push(a);
  }
  return o;
}

import { baseRef, changedFiles, cloudLine, creditsClause, readiness, readinessLines } from './trust.js';

function fail(msg, code = 2) { console.error(`wrkr: ${msg}`); process.exit(code); }
const out = (s) => process.stdout.write(`${s}\n`);
const err = (s) => process.stderr.write(`${s}\n`);

function ask(q) {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((ok) => rl.question(q, (a) => { rl.close(); ok(/^y(es)?$/i.test(a.trim())); }));
}

async function legacy(argv) {
  const m = await import('./accessibility.js');
  m.hooks.onReport = async (check, report) => {
    const { makeRun, saveRun } = await import('./runs.js');
    const { loadConfig, failOn } = await import('#config');
    const root = process.cwd();
    const eff = loadConfig(root).effective;
    const run = saveRun(root, makeRun({ root, check, raw: { report }, failOn: failOn(eff, check) }));
    const { cloudClient } = await import('./ai/index.js');
    const c = cloudClient();
    if (c) { const { autoSync } = await import('./sync.js'); await autoSync(root, c, run, { config: eff, policy: null, log: err }); }
  };
  return m.main(argv);
}

function depsFor(opts, where = 'laptop') {
  return import('./mcp-tools.js').then(({ defaultDeps }) => {
    const runs = [];
    const d = defaultDeps({ root: process.cwd(), where, aiFlag: opts.ai ?? null, interactive: !!process.stdin.isTTY && !opts.json, ask, upload: !!opts.upload });
    const record = d.record;
    d.record = async (...a) => { const r = await record(...a); runs.push(r); return r; };
    d.log = opts.quiet || opts.json ? () => {} : err;
    return { deps: d, runs };
  });
}

async function tool(deps, name, args) {
  const { makeTools } = await import('./mcp-tools.js');
  const t = makeTools(deps).find((x) => x.name === name);
  return t.run(Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)));
}

const textOf = (r) => r.content[0]?.text ?? '';
const dataOf = (r) => { try { return r.content[1] ? JSON.parse(r.content[1].text) : null; } catch { return null; } };

// ---- wrkr (no command): what is here, and the next command ----
async function status(opts) {
  const { detect } = await import('./start.js');
  const f = detect(process.cwd());
  let changed = null; let base = opts.base ?? null;
  if (f.git) {
    if (!base) base = baseRef(f.git.root);
    const list = changedFiles(f.git.root, base);
    if (list) changed = list.length;
  }
  const { aiFor } = await import('./ai/index.js');
  let ai;
  try { ai = await aiFor({ flag: opts.ai }); } catch (e) { ai = { label: `not allowed: ${e.message}` }; }
  const repo = f.git?.remote ? f.git.remote.replace(/^.*[:/]([^/]+\/[^/]+?)(\.git)?$/, '$1') : f.git ? 'a git repository without a remote' : null;
  const rows = await readinessRows(f, ai, opts);
  if (opts.json) { out(JSON.stringify({ repo, base, changed, ai: { source: ai.source, agent: ai.agent, label: ai.label }, config: f.config, ready: rows, cloud: cloudLine() }, null, 1)); return; }
  out(`the wrkr ${VERSION}`);
  out(repo ? `Repo: ${repo}${changed != null ? `, ${changed} file${changed === 1 ? '' : 's'} changed${base ? ` vs ${base.replace(/^origin\//, '')}` : ''}` : ''}.` : 'Here: not a git repository (review and security look at a git diff).');
  const unseen = f.git ? newFiles(f.git.root) : '';
  if (unseen) out(unseen);
  out(`AI: ${ai.label ?? 'none'}.`);
  const next = !f.git ? 'git init, then wrkr init' : changed ? 'wrkr check' : !existsSync(join(f.git.root, '.wrkr.yml')) ? 'wrkr init' : 'wrkr check';
  out(`Run: ${next}`);
  out('Ready:');
  for (const l of readinessLines(rows)) out(l);
  out('Use it from your coding agent: `wrkr mcp install claude` (or cursor, vscode, codex)');
  out(`${cloudLine()}`);
  if (ai.source === 'none') out(`No AI here: \`wrkr ai\` signs in to a coding agent; or set ANTHROPIC_API_KEY / OPENAI_API_KEY, WRKR_AI_URL${creditsClause()}.`);
}

// One row per check: what is ready, or what it needs.
async function readinessRows(f, ai, opts) {
  const { packageBin } = await import('./mcp-tools.js');
  const { loadConfig } = await import('#config');
  let eff = {};
  try { eff = loadConfig(process.cwd()).effective; } catch { /* doctor says so */ }
  let browser;
  try { const { resolveBrowser } = await import('../engine/browser.js'); browser = resolveBrowser().ok; } catch { browser = false; }
  const urlSet = !!(opts.url || process.env.WRKR_PREVIEW_URL || (eff.accessibility?.urls ?? []).length || eff.accessibility?.app || eff.agent_readiness?.url);
  return readiness({ ai, reviewBin: !!(packageBin('review') || f.review), securityBin: !!(packageBin('security') || f.security), urlSet, startSet: !!(opts.start || process.env.WRKR_VERIFY_START), browser });
}

// ---- checks ----
const NAMES = { review: 'Code review', security: 'Security', accessibility: 'Accessibility', agent_readiness: 'Agent readiness', 'agent-readiness': 'Agent readiness', verify: 'Test & verify' };

async function skippedRun(check, note, status = 'skipped') {
  const { makeRun, saveRun } = await import('./runs.js');
  const root = process.cwd();
  return saveRun(root, makeRun({ root, check, raw: null, status, note }));
}

const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(u);

let servedHere = false; // the accessibility check served a folder of the project
async function runCheck(check, opts, deps, runs, { alone = false } = {}) {
  const { loadConfig } = await import('#config');
  const eff = loadConfig(process.cwd()).effective;
  const before = runs.length;
  let r;
  if (check === 'review') r = await tool(deps, 'review_change', { base: opts.base, pr: opts.pr, path: opts.path, ai: opts.ai, where: opts.where ?? 'local' });
  else if (check === 'security') r = await tool(deps, 'scan_security', { base: opts.base, pr: opts.pr, path: opts.path, diff: opts.diff ? readFileSync(resolve(opts.diff), 'utf8') : undefined, where: opts.where ?? 'local' });
  else if (check === 'accessibility') {
    const preview = opts.url ?? process.env.WRKR_PREVIEW_URL;
    const abs = (eff.accessibility.urls ?? []).filter((u) => /^https?:/i.test(u) && !(process.env.CI && preview && isLocal(u)));
    const url = opts.url ?? abs[0] ?? (preview && eff.accessibility.urls?.[0] ? new URL(eff.accessibility.urls[0], preview).href : preview || undefined);
    if (!url && !eff.accessibility.app) return skippedRun(check, 'no URL to check: set accessibility.urls in .wrkr.yml, or pass --url');
    r = await tool(deps, 'check_accessibility', { url, app: url ? undefined : eff.accessibility.app, pages: eff.accessibility.pages, where: opts.where ?? 'local' });
    servedHere ||= !url;
    const kept = dataOf(r)?.not_given;
    if (kept) err(`wrkr: ${kept}`);
  } else if (check === 'agent_readiness') {
    const cfgUrl = eff.agent_readiness.url && /^https?:/i.test(eff.agent_readiness.url) && !(process.env.CI && process.env.WRKR_PREVIEW_URL && isLocal(eff.agent_readiness.url)) ? eff.agent_readiness.url : undefined;
    const url = opts.url ?? cfgUrl ?? (process.env.WRKR_PREVIEW_URL || undefined);
    if (!url) return skippedRun(check, 'no URL: set agent_readiness.url in .wrkr.yml, or pass --url');
    r = await tool(deps, 'check_agent_readiness', { url, where: opts.where ?? 'local' });
  } else if (check === 'verify') {
    // Here (cli/verify): the app run for base and head; the Cloud with --where cloud.
    const start = opts.start ?? (process.env.WRKR_VERIFY_START || undefined);
    const url = opts.url ?? (process.env.WRKR_PREVIEW_URL || undefined);
    if (opts.where !== 'cloud' && !start && !url) {
      // No app to start: a world can still run the service (cli/verify/world.js) when Docker answers.
      const w = process.env.WRKR_VERIFY_WORLD === 'off' ? { ok: false, why: 'worlds are turned off' } : (await import('./verify/world.js')).worldAvailability(process.cwd());
      if (!w.ok) return skippedRun(check, `no app to run: pass --start "npm run dev" (or set WRKR_VERIFY_START), or --url; no world either: ${w.why}`);
    }
    r = await tool(deps, 'verify_change', { pr: opts.pr, url, base_url: opts['base-url'] ?? (url && !opts.url ? process.env.WRKR_BASE_URL || undefined : undefined), start, base: opts.base, goal: opts.goal, ai: opts.ai, where: opts.where === 'cloud' ? 'cloud' : 'local' });
  }
  if (r.exitCode === 2) { if (alone || check === 'review') { err(textOf(r)); process.exit(2); } }
  if (runs.length > before) return runs.at(-1);
  if (r.isError) {
    const notThere = /not installed/.test(textOf(r));
    return skippedRun(check, textOf(r).split('\n')[0], notThere && !alone ? 'skipped' : 'error');
  }
  // Ran without recording (the Cloud): record what came back.
  const { makeRun, saveRun } = await import('./runs.js');
  const { failOn } = await import('#config');
  return saveRun(process.cwd(), makeRun({ root: process.cwd(), check, raw: dataOf(r), failOn: failOn(eff, check) }));
}

// wrkr verify --repro .wrkr/verify/<flow>.json --url <app>: rerun a broken flow's test.
async function reproCommand(opts) {
  const url = opts.url ?? process.env.WRKR_PREVIEW_URL;
  if (!url) fail('--repro needs --url, where your app runs (e.g. http://localhost:3000)');
  const { rerun } = await import('./verify/index.js');
  const env = process.env;
  const login = env.WRKR_VERIFY_USER && env.WRKR_VERIFY_PASSWORD ? { path: env.WRKR_VERIFY_LOGIN_PATH || '/login', user: env.WRKR_VERIFY_USER, password: env.WRKR_VERIFY_PASSWORD } : null;
  let r;
  try { r = await rerun({ file: resolve(opts.repro), url, login }); } catch (e) { fail(e.message); }
  if (opts.json) out(JSON.stringify({ name: r.name, ok: r.ok, outcome: r.outcome, failedAt: r.failedAt ?? null, error: r.error ?? null }, null, 1));
  else out(r.ok ? `Passes: ${r.name} (${r.outcome}).` : `Still broken: ${r.name}: it ${r.outcome}.${r.expected ? `\nOn the base it ${r.expected}.` : ''}`);
  if (r.note) err(r.note);
  process.exit(r.ok ? 0 : 1);
}

// wrkr hook install|uninstall|status, and hook run <name> (what the installed hooks call).
async function hookCommand(rest, opts) {
  const h = await import('./hooks.js');
  const [sub, name] = rest;
  try {
    if (sub === 'install') {
      const only = opts['pre-commit'] ? ['pre-commit'] : opts['pre-push'] ? ['pre-push'] : h.HOOKS;
      const r = h.install(process.cwd(), { hooks: only });
      for (const x of r.hooks) out(`Installed ${x.hook}${x.kept ? ' (your own hook is kept and runs first)' : ''}: ${x.path}`);
      out('On commit: secrets in what is staged. On push: secrets in every pushed commit, then review + security of the pushed range.');
      out('Skip once: --no-verify. Turn off: wrkr hook uninstall.');
      return;
    }
    if (sub === 'uninstall') {
      const r = h.uninstall(process.cwd());
      out(r.hooks.length ? r.hooks.map((x) => `Removed ${x.hook}${x.restored ? ' (your own hook is back)' : ''}.`).join('\n') : 'No wrkr hooks installed here.');
      return;
    }
    if (sub === 'status' || !sub) {
      const r = h.status(process.cwd());
      for (const x of r.hooks) out(`${x.hook}: ${x.installed ? 'installed' : 'not installed'}${x.chained ? ' (runs your own hook first)' : ''}`);
      return;
    }
    if (sub === 'run') {
      const stdin = name === 'pre-push' && !process.stdin.isTTY ? await new Promise((ok) => { let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { b += c; }); process.stdin.on('end', () => ok(b)); }) : '';
      const { spawnSync } = await import('node:child_process');
      const runChecks = async ({ base, checks }) => {
        err(`wrkr: ${checks.replace(/,/g, ' + ')} on what you are pushing${base ? ` (since ${base.slice(0, 8)})` : ''}...`);
        const r = spawnSync(process.execPath, [(await import('node:url')).fileURLToPath(import.meta.url), 'check', '--checks', checks, ...(base ? ['--base', base] : [])], { stdio: ['ignore', 'inherit', 'inherit'] });
        return r.status ?? 2;
      };
      const r = await h.runHook(name, { stdin, runChecks });
      if (r.text) err(r.text);
      process.exit(r.code);
    }
    fail(`unknown: wrkr hook ${sub} (install, uninstall, status)`);
  } catch (e) { fail(e.message); }
}

// 1: blocking findings. 2: a check could not run, or was skipped where the settings ask for it (in CI, a review or
// security check that did not run is not a pass; so is any check named with --checks).
export function exitFor(rs, { ci = !!process.env.CI, named = [], failOn = {} } = {}) {
  if (rs.some((r) => r.summary.blocking)) return 1;
  if (rs.some((r) => r.summary.status === 'error')) return 2;
  const strict = (r) => (failOn[r.check] ?? 'high') !== 'never' && (named.includes(r.check) || (ci && (r.check === 'review' || r.check === 'security')));
  if (rs.some((r) => r.summary.status === 'skipped' && strict(r))) return 2;
  return 0;
}

// The id as a list prints it: the check, then enough of the rest to type (agent-readiness ids are
// words like "llms-txt", kept whole; hashes are cut to 8). `wrkr fix/explain` take it as is.
export const shortRef = (id) => { const i = id.indexOf(':'); if (i < 0) return id.slice(0, 12); const rest = id.slice(i + 1); return `${id.slice(0, i)}:${/^[0-9a-f]+$/i.test(rest) ? rest.slice(0, 8) : rest}`; };

function printRuns(rs, opts, ai) {
  // (said here once for every check that looks at the project's files)
  const unseen = !opts.pr && !opts.diff && (servedHere || rs.some((r) => ['review', 'security', 'verify'].includes(r.check))) ? newFiles(resolve(opts.path ?? '.')) : '';
  if (unseen && (opts.json || opts.sarif)) err(`wrkr: ${unseen}`);
  if (opts.json) { out(JSON.stringify({ schema: 'wrkr.check/v1', runs: rs, exit: exitFor(rs) }, null, 1)); return; }
  if (opts.sarif) { out(JSON.stringify(toSarif(rs), null, 1)); return; }
  const all = rs.flatMap((r) => r.findings.filter((f) => !f.dismissed && !f.merged_into).map((f) => ({ ...f, blocking: r.summary.blocking > 0 })));
  const learned = rs.reduce((n, r) => n + (r.summary.learned ?? 0), 0);
  const order = ['critical', 'high', 'medium', 'low', 'info'];
  all.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const total = all.length;
  const high = all.filter((f) => f.severity === 'high' || f.severity === 'critical').length;
  const notRun = rs.filter((r) => r.summary.status === 'skipped' || r.summary.status === 'error');
  const ran = rs.filter((r) => !notRun.includes(r));
  const why = (r) => { const t = (r.summary.note ?? r.summary.headline ?? '').replace(/\s+/g, ' '); const m = /without a JSON report: (.*)$/.exec(t); return (m ? m[1] : t).slice(0, 170); };
  const head = total ? `${total} problem${total === 1 ? '' : 's'}${high ? `. ${high} high` : ''}.` : notRun.length ? 'No problems in what ran.' : 'Nothing found.';
  out(head);
  const noAiReview = rs.some((r) => r.check === 'review' && r.ai?.source === 'none' && !notRun.includes(r));
  if (noAiReview) out('Not run: AI review (no AI): only secrets and eval were checked.');
  if (notRun.length) out(`Checked: ${ran.map((r) => NAMES[r.check] ?? r.check).join(', ') || 'nothing'}. Not run: ${notRun.map((r) => `${NAMES[r.check] ?? r.check} (${why(r)})`).join('; ')}.`);
  if (unseen) out(unseen);
  for (const r of rs) {
    const { runLine } = runsMod;
    out(`  ${runLine(r)}`);
  }
  runsMod.rememberList(process.cwd(), all.map((f) => f.id));
  all.slice(0, 15).forEach((f, i) => out(`${String(i + 1).padStart(3)}. [${f.severity}] ${NAMES[f.check] ?? f.check}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''}, ${f.how_checked})` : f.url ? ` (${f.url})` : ''}  id ${shortRef(f.id)}`));
  if (all.length > 15) out(`  ... and ${all.length - 15} more (--json for all)`);
  if (learned) out(`${learned} skipped: they match what this repository learned from dismissals (wrkr learnings).`);
  const usd = rs.reduce((s, r) => s + (r.cost?.usd ?? 0), 0);
  if (ai) out(`AI: ${ai.label}. ${ai.source === 'credits' ? `Credits used: $${usd.toFixed(2)}` : 'Credits used: 0'}`);
  if (ai?.source === 'none' && rs.some((r) => r.check === 'review')) out(`AI review skipped. Sign in to an agent (\`wrkr ai\`), set ANTHROPIC_API_KEY / OPENAI_API_KEY, or point at an endpoint (WRKR_AI_URL)${creditsClause()}.`);
  if (all.length) out('Next: wrkr fix 1  (or wrkr explain 1, wrkr dismiss 1 "reason")');
}
let runsMod;

function toSarif(rs) {
  const lvl = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{ tool: { driver: { name: 'the wrkr', version: VERSION, informationUri: 'https://thewrkr.com' } },
      results: rs.flatMap((r) => r.findings.filter((f) => !f.merged_into).map((f) => ({ ruleId: `${f.check}/${f.title}`.slice(0, 120), level: lvl[f.severity] ?? 'note', message: { text: `${f.title}${f.message ? `: ${f.message}` : ''}` }, partialFingerprints: { wrkr: f.id }, ...(f.file ? { locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, ...(f.line ? { region: { startLine: f.line } } : {}) } }] } : {}) }))) }],
  };
}

async function checkCommand(checks, opts) {
  runsMod = await import('./runs.js');
  if (/^(true|1|yes)$/i.test(process.env.WRKR_UPLOAD ?? '')) opts.upload = true; // CI templates: the `upload` setting
  const { deps, runs } = await depsFor(opts);
  let ai = null;
  if (checks.includes('review')) {
    try { ai = await deps.resolveAi(); } catch (e) { fail(e.message, e.exitCode ?? 2); }
  }
  // In CI on a pull request: the preview deployment (Vercel, Netlify, GitHub deployments …) for the
  // checks that need a running site, with no config (cli/preview.js).
  if (process.env.CI && !opts.url && !process.env.WRKR_PREVIEW_URL && checks.some((c) => ['accessibility', 'agent_readiness', 'verify'].includes(c))) {
    const { findPreviews } = await import('./preview.js');
    const p = await findPreviews().catch((e) => ({ head: null, base: null, notes: [`preview: ${e.message}`] }));
    for (const n of p.notes) err(n);
    if (p.head) process.env.WRKR_PREVIEW_URL = p.head;
    if (p.base && !process.env.WRKR_BASE_URL) process.env.WRKR_BASE_URL = p.base;
  }
  const rs = [];
  for (const c of checks) {
    if (!opts.json && !opts.sarif) err(`${NAMES[c]}...`);
    rs.push(await runCheck(c, opts, deps, runs, { alone: checks.length === 1 }));
  }
  // One problem, one finding: flows broken by one line, and one line found by several checks (cli/root-cause.js).
  (await import('./root-cause.js')).mergeRootCauses(rs);
  printRuns(rs, opts, ai);
  const { loadConfig: lc } = await import('#config');
  const effC = lc(process.cwd()).effective;
  const exitOpts = { named: opts.checks ? checks.map((c) => c.replace(/_/g, '-')) : [], failOn: Object.fromEntries(['review', 'security', 'accessibility', 'agent-readiness', 'verify'].map((k) => [k, effC[k.replace('-', '_')]?.fail_on ?? 'high'])) };
  process.exitCode = exitFor(rs, exitOpts);
  if (opts.out) {
    writeProject(process.cwd(), join(opts.out, 'wrkr-check.json'), JSON.stringify({ schema: 'wrkr.check/v1', runs: rs, exit: exitFor(rs) }, null, 1));
    writeProject(process.cwd(), join(opts.out, 'wrkr.sarif'), JSON.stringify(toSarif(rs), null, 1));
  }
  if (opts.post) {
    const { postSurface } = await import('./pr-surface.js');
    const { loadConfig } = await import('#config');
    try { await postSurface(rs, { pr: opts.pr, config: loadConfig(process.cwd()).effective }, { log: err }); }
    catch (e) { err(`wrkr: could not post to the pull request: ${e.message}`); }
  }
}

async function enabledChecks() {
  const { loadConfig } = await import('#config');
  const c = loadConfig(process.cwd());
  for (const w of c.warnings) err(`.wrkr.yml${w.line ? `:${w.line}` : ''}: ${w.message}`);
  for (const e of c.errors) err(`.wrkr.yml${e.line ? `:${e.line}` : ''}: ${e.message}`);
  return ['review', 'security', 'accessibility', 'agent_readiness', 'verify'].filter((k) => c.effective[k]?.enabled !== false);
}

// ---- act on a finding ----
// A number is the one in the list just printed (the last `wrkr check`, `wrkr review`, ...);
// an id may be the shortened one those lists print. Both resolve to the full id here.
async function resolveId(id) {
  const { latestFindings, lastList, matchId } = await import('./runs.js');
  if (!/^\d+$/.test(id)) {
    const m = matchId(latestFindings(process.cwd()), id);
    if (m.ambiguous) fail(`${id} matches ${m.ambiguous} findings: give more of the id`);
    return m.id ?? id;
  }
  const shown = lastList(process.cwd());
  if (shown) {
    const pick = shown[Number(id) - 1];
    if (!pick) fail(`there is no finding number ${id} in the list just shown (${shown.length} there)`);
    return pick;
  }
  const order = ['critical', 'high', 'medium', 'low', 'info'];
  const all = latestFindings(process.cwd()).filter((f) => f.state === 'open');
  (await import('./root-cause.js')).mergeRootCauses([{ findings: all }]); // numbered as wrkr check lists them
  const open = all.filter((f) => !f.merged_into).sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const f = open[Number(id) - 1];
  if (!f) fail(`there is no finding number ${id} in the latest runs (wrkr check lists them)`);
  return f.id;
}

async function findingCommand(cmd, rest, opts) {
  if (cmd === 'fix' && opts.deps && (!rest[0] || /\.json$/i.test(rest[0]))) return codeFixCommand({ report: rest[0] ?? null }, opts);
  if (!rest[0]) fail(`${cmd} needs a finding id (wrkr check lists them)`);
  // wrkr fix <repo-dir>: the accessibility fixer of a whole repository (proves every fix).
  if (cmd === 'fix' && existsSync(rest[0]) && statSync(rest[0]).isDirectory()) return legacy(['fix', ...process.argv.slice(3)]);
  // wrkr fix <report.json> [id]: every code review / security finding of that report.
  if (cmd === 'fix' && /\.json$/i.test(rest[0]) && existsSync(rest[0])) return codeFixCommand({ report: rest[0], id: rest[1] }, opts);
  const id = await resolveId(rest[0]);
  if (cmd === 'fix') {
    const { findFinding } = await import('./mcp-tools.js');
    const hit = findFinding(process.cwd(), id);
    if (hit && ['review', 'security', 'verify'].includes(hit.area)) return codeFixCommand({ id }, opts);
  }
  const { deps } = await depsFor(opts);
  let r;
  if (cmd === 'fix') r = await tool(deps, 'fix_finding', { id, apply: !!opts.apply, path: opts.path });
  else if (cmd === 'explain') r = await tool(deps, 'explain_finding', { id });
  else {
    const reason = rest.slice(1).join(' ').trim();
    if (reason.length < 3) fail('dismiss needs a reason: wrkr dismiss <id> "not reachable from user input"');
    r = await tool(deps, 'dismiss_finding', { id, reason });
  }
  out(opts.json && dataOf(r) ? JSON.stringify(dataOf(r), null, 1) : textOf(r));
  if (r.isError) process.exitCode = 2;
}

// wrkr fix for code review and security findings: the same path as the MCP tool `fix`.
// Shows each fix and its diff, then applies it only on a yes (a terminal), or with --yes (CI:
// proven fixes only). Exit 0 when every finding got a proven fix, 1 otherwise, 2 could not run.
async function codeFixCommand({ id, report }, opts) {
  const { deps } = await depsFor(opts);
  const { codeFixes, codeFixSummary, dependencyUpgrades, shipFixes } = await import('./mcp-tools.js');
  const code = await import('../fix/code.js');
  // --deps: the vulnerable dependencies, bumped to the nearest safe version (one fix per ecosystem).
  const r = opts.deps ? await dependencyUpgrades(deps, { report, path: opts.path }) : await codeFixes(deps, { id, report, path: opts.path, agent: opts.agent, ai: opts.ai });
  if (r.error) fail(r.error);
  if (r.none) { out(r.none); return; }
  // Where a fix goes: the working tree (default), a fix pull request (--pr, --pr N), or a commit on
  // this branch, pushed (--commit: `@wrkr fix` on a pull request).
  const mode = opts.pr ? 'pr' : opts.commit ? 'commit' : 'tree';
  const where = mode === 'pr' ? `a fix pull request${opts.pr !== true ? ` into pull request ${opts.pr}'s branch` : ''}` : mode === 'commit' ? 'a commit on this branch (pushed)' : r.dir;
  const interactive = !!process.stdin.isTTY && !opts.json && !opts.yes;
  const chosen = [];
  for (const fx of r.fixes) {
    if (!opts.json) out(`\n${code.fixText(fx)}\n`);
    if (!fx.diff) continue;
    let yes = false;
    if (opts.yes) yes = fx.label === code.LABEL.proven;
    else if (interactive) yes = await ask(`Apply this fix (${fx.label}) to ${where}? [y/N] `);
    if (!yes) { if (!opts.json) out(opts.yes ? 'Not applied: --yes applies proven fixes only.' : interactive ? 'Not applied.' : 'Not applied: answer yes in a terminal, or pass --yes (applies proven fixes).'); continue; }
    if (mode === 'pr' && !opts.deps) { chosen.push(fx); continue; }
    if (mode === 'pr') {
      // One pull request per ecosystem.
      const s = await shipFixes(deps, r.dir, [fx], { mode: 'pr', prNumber: opts.pr === true ? null : opts.pr, title: `fix(deps): ${fx.title}` });
      fx.delivered = s;
      if (!opts.json) out(s.error ? `Not opened: ${s.error}` : `Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base})`);
      continue;
    }
    const a = code.applyFix(r.dir, fx);
    fx.applied = a.ok;
    if (a.ok) chosen.push(fx);
    if (!opts.json) out(a.ok ? `Applied: ${a.files.join(', ')}` : `Not applied: ${a.why}`);
  }
  if (chosen.length && mode !== 'tree') {
    const s = await shipFixes(deps, r.dir, chosen, { mode, prNumber: opts.pr === true ? null : opts.pr });
    for (const fx of chosen) fx.delivered = s;
    if (!opts.json) {
      if (s.error) out(`Not delivered: ${s.error}`);
      else if (mode === 'pr') out(`Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base}) with ${chosen.length} fix(es).`);
      else out(`Committed ${s.commit.slice(0, 12)} on ${s.branch}${s.pushed ? ' and pushed' : ''}.`);
    }
    if (s.error) process.exitCode = 2;
  }
  if (opts.json) out(JSON.stringify({ ai: r.ai, cost: r.cost, fixes: r.fixes.map(({ changed, ...f }) => f) }, null, 1));
  else out(codeFixSummary(r));
  if (process.exitCode !== 2) process.exitCode = r.fixes.every((f) => f.label === code.LABEL.proven) ? 0 : 1;
}

// ---- Reports ----
/** `wrkr report [accessibility] [--format md|html|json] [--out file]`: the WCAG 2.2 conformance report (VPAT layout) from the latest accessibility run. */
async function reportCommand(rest, opts) {
  if (rest[0] && rest[0] !== 'accessibility') fail(`no report called "${rest[0]}". Try: wrkr report accessibility`);
  const { latestFindings, listRuns } = await import('./runs.js');
  const { buildAcr, acrMarkdown, acrHtml } = await import('./acr.js');
  const root = process.cwd();
  const runs = listRuns(root).filter((r) => r.check === 'accessibility' && r.summary?.status !== 'skipped').reverse();
  const findings = latestFindings(root).filter((f) => f.check === 'accessibility');
  const format = String(opts.format ?? (opts.json ? 'json' : 'md'));
  if (!['md', 'html', 'json'].includes(format)) fail('--format must be md, html or json');
  const acr = buildAcr({ product: String(opts.product ?? root.split(/[\\/]/).pop()), findings, runs });
  const text = format === 'json' ? JSON.stringify(acr, null, 1) : format === 'html' ? acrHtml(acr) : acrMarkdown(acr);
  if (typeof opts.out === 'string') { writeProject(process.cwd(), opts.out, text); out(`Wrote ${opts.out}: ${acr.summary['Does Not Support']} criteria not supported, ${acr.summary['Not Evaluated']} need a person, ${acr.summary.Supports} supported.`); return; }
  out(text);
  if (!runs.length) process.exitCode = 2;
}

// ---- AI ----
async function aiCommand(rest, opts) {
  const { aiReport } = await import('./ai/index.js');
  if (rest[0] === 'credits') {
    const { writeSettings } = await import('./ai/settings.js');
    if (!['on', 'off'].includes(rest[1])) fail('wrkr ai credits on|off');
    writeSettings({ credits: { consent: rest[1] === 'on' ? 'yes' : 'no', at: new Date().toISOString() } });
    out(rest[1] === 'on' ? 'Cloud credits may be used when no agent, key or endpoint is set up.' : 'Cloud credits will not be used.');
    return;
  }
  if (rest[0] === 'signin' || rest[0] === 'sign-in') {
    const { detectAgents } = await import('./ai/detect.js');
    const { signIn } = await import('./ai/acp.js');
    const a = detectAgents().find((x) => x.id === rest[1]);
    if (!a) fail(`wrkr ai signin <${['claude', 'codex', 'gemini', 'opencode', 'copilot'].join('|')}>`);
    if (!a.installed) fail(`${a.label} is not installed: ${a.reason}`);
    const r = await signIn(a, { interactive: !!process.stdin.isTTY, onStep: err });
    out(r.message);
    if (!r.ok) process.exitCode = 2;
    return;
  }
  const r = await aiReport({ flag: opts.ai });
  if (opts.json) { out(JSON.stringify(r, null, 1)); return; }
  const { readSettings } = await import('./ai/settings.js');
  const consent = readSettings().credits?.consent;
  out('Coding agents on this computer');
  for (const a of r.agents) out(`  ${a.label.padEnd(44)} ${a.installed ? (a.signedIn === true ? 'installed, signed in' : a.signedIn === false ? 'installed, NOT signed in' : 'installed') : 'not installed'}${a.installed && a.signedIn !== true && a.id !== 'custom' ? `   sign in: wrkr ai signin ${a.id}` : ''}`);
  out(`Keys:      ${r.keys.length ? r.keys.join(', ') : 'none (ANTHROPIC_API_KEY, OPENAI_API_KEY)'}`);
  out(`Endpoint:  ${r.endpoint ?? 'none (WRKR_AI_URL)'}`);
  out(`Cloud:     ${r.cloud ? `logged in; credits ${consent === 'yes' ? 'allowed' : consent === 'no' ? 'not allowed (wrkr ai credits on)' : 'asked before the first use'}` : 'not logged in (wrkr login)'}`);
  if (r.rules) out(`Policy:    ${policyText(r.rules, r.allowedText)}`);
  out(`Order:     ${r.order}`);
  out(r.choice.error ? `Used now:  none: ${r.choice.error}` : `Used now:  ${r.choice.label} (${r.choice.why})`);
}

// ---- Cloud ----
async function loginCommand(opts) {
  const { deviceLogin } = await import('./login.js');
  try {
    const r = await deviceLogin({ open: opts['no-open'] ? () => false : undefined, onCode: ({ user_code, url, opened }) => err(`${opened ? 'Opened' : 'Open'} ${url} ${opened ? 'in your browser' : 'in a browser'} and enter the code ${user_code}. Waiting for you to approve...`) });
    out(`Logged in to ${r.api}${r.org?.name ? ` (org ${r.org.name})` : ''}. Runs on this computer now sync to your org's history (sync: false in .wrkr.yml turns that off).`);
  } catch (e) { fail(e.message); }
}

async function syncCommand(opts) {
  const { cloudClient } = await import('./ai/index.js');
  const c = cloudClient();
  if (!c) fail('not logged in: run `wrkr login` first (or set WRKR_API_KEY)');
  const { syncRuns } = await import('./sync.js');
  const r = await syncRuns(process.cwd(), c, { force: !!opts.force, log: opts.json ? () => {} : err });
  if (opts.json) out(JSON.stringify(r));
  else out(`Synced ${r.uploaded} run${r.uploaded === 1 ? '' : 's'}${r.already ? `; ${r.already} already there` : ''}${r.failed.length ? `; ${r.failed.length} failed: ${r.failed[0].message}` : ''}.`);
  if (r.failed.length) process.exitCode = 2;
}

// ---- config ----
async function configCommand(rest, opts) {
  const { findConfigFile, parseConfig, migrate } = await import('#config');
  const file = findConfigFile(process.cwd());
  if (!file) { out('No .wrkr.yml here: every setting is the default (`wrkr init` writes one).'); return; }
  let text;
  try { text = readProject(process.cwd(), file); } catch (e) { fail(e.message); }
  const rel = relative(process.cwd(), file);
  if (rest[0] === 'migrate') {
    const m = migrate(text, { file });
    if (!m.changed) { out(`${rel} is already version 1.`); return; }
    if (opts['dry-run']) { out(m.text); return; }
    ownPlace(process.cwd(), file);
    writeProject(process.cwd(), `${file}.bak`, text);
    writeProject(process.cwd(), file, m.text);
    out(`Rewrote ${rel} as version 1 (it was the ${m.dialect} format); the old file is ${rel}.bak.${m.unmapped.length ? ` Not carried over: ${m.unmapped.join(', ')}.` : ''}`);
    return;
  }
  if (rest[0] && rest[0] !== 'check') fail('wrkr config check|migrate');
  const r = parseConfig(text, { file });
  if (opts.json) { out(JSON.stringify(r, null, 1)); return; }
  for (const e of r.errors) out(`${rel}${e.line ? `:${e.line}` : ''}: error: ${e.message}`);
  for (const w of r.warnings) out(`${rel}${w.line ? `:${w.line}` : ''}: warning: ${w.message}`);
  out(r.errors.length ? `${rel}: ${r.errors.length} error(s); those settings are left at their defaults.` : `${rel}: ok (${r.dialect === 'v1' ? 'version 1' : `old ${r.dialect} format: wrkr config migrate`}).`);
  if (r.errors.length) process.exitCode = 2;
}

/** "allowed: your coding agent (claude), or no AI (from .wrkr.yml on main)" */
function policyText(rules, allowedText) {
  const by = rules.by.sources === 'org' || rules.by.agents === 'org'
    ? `your org's AI policy, which overrides ${rules.fileName}${rules.message ? `: "${rules.message}"` : ''}`
    : rules.fileName;
  return `allowed: ${allowedText} (from ${by})`;
}

// ---- the yes to one project (engine/project.js) ----
async function trustCommand(rest) {
  if (rest[0] && rest[0] !== 'off') fail('wrkr trust, or wrkr trust off');
  const { trust } = await import('../engine/project.js');
  const { settingsPath } = await import('./ai/settings.js');
  trust(process.cwd(), !rest[0]);
  out(rest[0] ? 'Taken back: nothing this project brings is started while wrkr only looks at it.' : `Yes to this project, and to every change you check out in it later. While wrkr looks at it, these may now run:
  its own linters (ESLint with its config, Ruff from its .venv)
  what it sets for a coding agent that wrkr cannot keep from reading it (Codex, Gemini CLI, opencode, Copilot CLI)
  the repro tests .wrkr.yml asks for (verify), in a container
Kept for you alone in ${settingsPath()}. Take it back: wrkr trust off`);
}

// ---- doctor ----
async function doctor(opts) {
  const rows = [];
  const add = (what, ok, detail) => rows.push({ what, ok, detail });
  add('Node.js', Number(process.versions.node.split('.')[0]) >= 22, process.versions.node);
  const { packageBin } = await import('./mcp-tools.js');
  for (const a of ['review', 'security']) { const b = packageBin(a); add(`@thewrkr/${a}`, !!b, b ?? 'not installed (npm i thewrkr installs it)'); }
  try { const { resolveBrowser } = await import('../engine/browser.js'); const b = resolveBrowser(); add('Browser (accessibility, agent readiness)', b.ok, b.ok ? (b.path ?? b.executablePath ?? 'found') : b.reason); } catch (e) { add('Browser', false, e.message); }
  const { loadConfig } = await import('#config');
  let c;
  try { c = loadConfig(process.cwd()); } catch (e) { c = { file: null, errors: [{ message: e.message }], warnings: [], failed: e.message }; }
  const at = c.ref ? ` (from ${c.ref.replace(/^refs\/remotes\/[^/]+\//, '')})` : '';
  add('.wrkr.yml', !c.errors.length, c.failed ?? (c.file ? `${c.dialect}${at}${c.errors.length ? `, ${c.errors.length} error(s)` : ''}${c.warnings.length ? `, ${c.warnings.length} warning(s)` : ''}` : `none (defaults)${at}`));
  const { aiReport } = await import('./ai/index.js');
  const r = await aiReport({ flag: opts.ai });
  add('AI policy', !!r.rules, r.rules ? policyText(r.rules, r.allowedText) : r.choice.error);
  add('AI', !r.choice.error && r.choice.source !== 'none', r.choice.error ?? r.choice.label);
  const { whoami } = await import('./login.js');
  const w = whoami();
  add('the wrkr Cloud', !!w.via, w.text);
  const { detect } = await import('./start.js');
  const ready = await readinessRows(detect(process.cwd()), r.choice, opts);
  add('the wrkr Cloud (mode)', true, cloudLine());
  if (opts.json) { out(JSON.stringify({ rows, ready }, null, 1)); return; }
  for (const x of rows) out(`${x.ok ? 'ok  ' : 'no  '} ${x.what}: ${x.detail}`);
  out('');
  out('Checks:');
  for (const l of readinessLines(ready)) out(l);
}

// ---- init ----
const AGENTS_BLOCK = `<!-- wrkr:start -->
## Checks (the wrkr)
Before you say a change is done, run \`npx thewrkr check\` (or call the \`check_change\` MCP tool) and fix
what it finds; run it again until it finds nothing. It does not look at new files: \`git add\` those that belong
to the change, never one with secrets. The others may stay. \`wrkr explain <id>\` says why something is a problem;
\`wrkr dismiss <id> "<reason>"\` records a false alarm. Settings: .wrkr.yml.
<!-- wrkr:end -->
`;

async function initCommand(opts) {
  const { init } = await import('./start.js');
  const agents = join(process.cwd(), 'AGENTS.md'), there = !!opts.agents && existsSync(agents);
  const at = there ? projectFile(process.cwd(), agents) : agents; // it may be a link to the project's CLAUDE.md
  if (!at) fail('AGENTS.md leads to a file that does not belong to this project');
  if (opts.agents) ownPlace(process.cwd(), at); // asked before init writes the first file: all or nothing
  const r = init(process.cwd(), { force: !!opts.force });
  for (const f of r.written) out(`wrote ${relative(process.cwd(), f) || f}`);
  for (const f of r.skipped) out(`kept ${relative(process.cwd(), f) || f} (already there; --force rewrites it)`);
  if (opts.agents) {
    const has = there ? readFileSync(at, 'utf8') : '';
    if (has.includes('<!-- wrkr:start -->')) out('kept AGENTS.md (already has the wrkr block)');
    else { writeProject(process.cwd(), at, `${has && !has.endsWith('\n') ? '\n' : ''}${has ? '\n' : ''}${AGENTS_BLOCK}`, appendFileSync); out(`${has ? 'added the wrkr block to' : 'wrote'} AGENTS.md`); }
  }
  out(r.next ? `next: ${r.next}; then commit them.` : 'next: commit these to check every pull request.');
}

export async function run(argv = process.argv.slice(2)) {
  // The page checks take the URL as an argument: `--url X` becomes X; `--ai` (with its value) and
  // `--upload` are wrkr options the page engines do not know.
  const pageArgs = (a) => {
    const outArgs = [];
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '--url' || a[i] === '--ai') { if (a[i] === '--url' && a[i + 1]) outArgs.push(a[i + 1]); i++; continue; }
      if (a[i].startsWith('--url=')) { outArgs.push(a[i].slice(6)); continue; }
      if (a[i].startsWith('--ai=') || a[i] === '--upload') continue;
      outArgs.push(a[i]);
    }
    return outArgs;
  };
  let cmd = argv[0];
  if (ALIASES[cmd]) cmd = ALIASES[cmd];
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { out(HELP); return; }
  if (cmd === '--version' || cmd === '-v') { out(VERSION); return; }
  // On a pull request in CI the rules come from the base branch (cli/ci-base.js).
  if (['check', 'review', 'security', 'accessibility', 'agent-readiness', 'verify', 'fix', 'doctor', 'ai'].includes(cmd)) {
    const { pinConfigToBase } = await import('./ci-base.js');
    try {
      const pinned = pinConfigToBase();
      if (pinned?.changed) err(`This pull request changes .wrkr.yml; the copy on ${pinned.branch} applies until it is merged.`);
    } catch (e) { fail(e.message, 2); }
  }
  // Accessibility and agent readiness keep all their options: hosted by cli/accessibility.js.
  if (cmd === 'accessibility') {
    if (argv.length === 1 || argv.includes('--help') || argv.includes('-h')) return legacy(['--help']);
    const pageArgv = argv.slice(1).filter((a) => a !== '--agents');
    return legacy([argv.includes('--agents') ? 'agent' : 'scan', ...pageArgs(pageArgv)]);
  }
  if (cmd === 'agent-readiness') return legacy(['agent', ...pageArgs(argv.slice(1))]);
  if (LEGACY.includes(cmd)) return legacy(argv);
  let opts;
  try { opts = parseArgs(argv); } catch (e) { fail(e.message); }
  const rest = opts._.slice(1);
  if (opts.help && cmd) { out(HELP); return; }
  switch (cmd) {
    case undefined: return status(opts);
    case 'init': return initCommand(opts);
    case 'check': {
      if (!opts.checks) return checkCommand(await enabledChecks(), opts);
      const ALIAS = { a11y: 'accessibility', agents: 'agent_readiness', 'agent-readiness': 'agent_readiness' };
      const list = String(opts.checks).split(/[,\s]+/).filter(Boolean).map((c) => ALIAS[c] ?? c);
      const bad = list.filter((c) => !['review', 'security', 'accessibility', 'agent_readiness', 'verify'].includes(c));
      if (bad.length) fail(`unknown check: ${bad.join(', ')} (review, security, accessibility, agent-readiness, verify)`);
      return checkCommand(list, opts);
    }
    case 'review': case 'security': return checkCommand([cmd], opts);
    case 'verify': return opts.repro ? reproCommand(opts) : checkCommand(['verify'], opts);
    case 'fix': case 'explain': case 'dismiss': return findingCommand(cmd, rest, opts);
    case 'learnings': {
      const { readLearnings, deleteLearning, learningsText } = await import('./learnings.js');
      if (['delete', 'remove', 'forget'].includes(rest[0])) {
        const gone = deleteLearning(process.cwd(), rest[1]);
        if (!gone) fail(`there is no learning ${rest[1] ?? ''} (wrkr learnings lists them)`);
        out(`Deleted: findings like "${gone.pattern.title || gone.pattern.rule}" are raised again. Commit .wrkr/learnings.json to share it.`);
        return;
      }
      const all = readLearnings(process.cwd());
      out(opts.json ? JSON.stringify({ learnings: all }, null, 1) : learningsText(all));
      return;
    }
    case 'address-rate': {
      const { addressRecords, weekly, addressMarkdown } = await import('./address-rate.js');
      const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN || process.env.WRKR_GIT_TOKEN;
      if (!repo || !token) fail('address-rate reads merged pull requests from GitHub: set GITHUB_REPOSITORY (owner/name) and GITHUB_TOKEN (pull-requests: read).');
      const weeks = Math.min(52, Math.max(1, Number(opts.weeks) || 8));
      const { records } = await addressRecords({ token, repo, api: process.env.GITHUB_API_URL || undefined, weeks, log: (m) => process.stderr.write(m + '\n') });
      const result = weekly(records, weeks);
      if (opts.out) writeProject(process.cwd(), `${opts.out}/wrkr-address-rate.json`, JSON.stringify({ ...result, records }, null, 1));
      out(opts.json ? JSON.stringify(result, null, 1) : addressMarkdown(result));
      return;
    }
    case 'ai': return aiCommand(rest, opts);
    case 'signin': return aiCommand(['signin', ...rest], opts);
    case 'login': return loginCommand(opts);
    case 'logout': { const { logout } = await import('./login.js'); out(logout() ? 'Logged out of the wrkr Cloud.' : 'Not logged in.'); return; }
    case 'whoami': { const { whoami } = await import('./login.js'); out(whoami().text); return; }
    case 'sync': return syncCommand(opts);
    case 'report': return reportCommand(rest, opts);
    case 'mcp': {
      if (rest[0] === 'install') {
        const { installMcp, CLIENTS } = await import('./mcp-install.js');
        const which = rest[1] ? [rest[1]] : [];
        if (!which.length) { out(`wrkr mcp install <${CLIENTS.join('|')}>   writes the wrkr into that client's MCP settings (project files; codex: ~/.codex/config.toml)`); return; }
        const r = installMcp(which[0]);
        if (r.error) fail(r.error);
        out(r.kept ? `kept ${r.file} (the wrkr is already there)` : `wrote ${r.file}: restart ${which[0] === 'vscode' ? 'VS Code' : which[0]} to load the wrkr`);
        if (r.note) out(r.note);
        return;
      }
      return (await import('./mcp.js')).mcpCommand();
    }
    case 'config': return configCommand(rest, opts);
    case 'trust': return trustCommand(rest);
    case 'doctor': return doctor(opts);
    case 'hook': return hookCommand(rest, opts);
    default: fail(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  run().catch((e) => { if (e.sentence) fail(e.message); throw e; }); // sentence: written for the person, needs no stack trace
}
