#!/usr/bin/env node
// The wrkr command line, `wrkr` (also installed as thewrkr and wrkr). Accessibility is the wrkr's first feature, and these are
// its commands; "wrkr a11y <command>" is the same as "wrkr <command>".
//   wrkr scan <url...> [options]         check a running site
//   wrkr scan --repo <git-url|path>      build the repo in the sandbox, then check it
//   wrkr scan --repo <x> --explore       ... and check every state the state engine reaches
//   wrkr ledger verify [--store dir]     verify the hash-chained run ledger
//   wrkr render <report-dir>             rebuild report.html from report.json and evidence/
//   wrkr fix <repo-dir> [options]        generate fixes, prove them on a rebuilt copy, write patches
//   wrkr install-browser                 install the Chromium build the bundled Playwright uses
import '../engine/env.js'; // .env, then .env.local
import { resolve, basename, join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync, readFileSync, unlinkSync } from 'node:fs';
import { ownPlace, writeProject } from '../engine/project.js';
import { availableParallelism } from 'node:os';
import { renderHtml } from '../report/html.js';
import { scan, CLI_VERSION } from './scan.js';
import { Store } from './store.js';

// Default time ceiling on one page state's reveal (--reveal-minutes): react-admin's orders
// page took over an hour uncapped on a laptop (engine/flows/RESULTS-reach.md).
const REVEAL_MINUTES = 10;

const HELP = `the wrkr ${CLI_VERSION}: sees every screen and state of your app, signed in too, and fixes what is wrong

Accessibility, the first feature: maps every state of a web app (signed in too, mock data only),
finds accessibility and agent-readiness defects with evidence, and fixes them. "wrkr a11y <command>"
is the same as "wrkr <command>", and "thewrkr" and "wrkr" are other names for the wrkr command.

Usage
  wrkr scan <url...> [options]
  wrkr scan --repo <git-url|path> [options]
  wrkr scan --repo <git-url|path> --explore [--routes N] [options]
  wrkr scan --app-url <url> --explore [--routes N] [options]
  wrkr map <app-url> [--routes file] [--out dir] [--session file] [--only r1,r2] [--relearn]
                      every route rendered signed in with the data its code asks for, then scored
  wrkr agent <url...> | --statemap <states.json> | --explored <states.json> [options]
                      can AI agents find, read and operate the app? (wrkr agent --help)
  wrkr ledger verify [--store dir]
  wrkr render <report-dir>
  wrkr fix <repo-dir> [--build CMD] [--serve DIR] [--paths /,/about] [--apply]
  wrkr install-browser   optional: installs the Chromium build the bundled Playwright uses (otherwise
                          the wrkr reuses a cached build or your Chrome/Edge, or installs it on first use)

Everything else
  wrkr                   with no arguments: looks at this folder and says what to do next
  wrkr init [--force]    writes .wrkr.yml (optional settings) and the CI file for your git host
                         (.github/workflows/wrkr.yml, .gitlab/wrkr.yml, bitbucket-pipelines.yml,
                         azure-pipelines.wrkr.yml, .gitea/ or .forgejo/workflows/wrkr.yml)
  wrkr mcp               the wrkr as an MCP server on stdio (claude mcp add wrkr -- npx -y thewrkr mcp)
  wrkr pr [DIR] [--fail-on fail|review|none] [--new-only] [--fixes DIR] [--host H] [--pr N]
                         put a scan report (default wrkr-report) on the pull request this CI build is for:
                         one summary comment, updated in place, and a "wrkr accessibility" pass/fail status.
                         GitHub, GitLab, Bitbucket Cloud/Data Center, Azure DevOps, Gitea, Forgejo
                         (docs/git-hosts; token: WRKR_GIT_TOKEN or the host's own CI token)
  wrkr review [path] [--base REF] [--pr N] [--agent claude|codex|gemini|copilot]
                         code review of changes (the wrkr-review tool, or the Cloud); --agent runs
                         the AI on your own coding agent on this computer: no key, your plan pays
  wrkr setup             choose who runs the review's AI: your coding agent, your own key, the Cloud, or none
  wrkr agents [--check]  list your coding agents: Ready, Sign in needed, Not installed or Blocked by policy
  wrkr signin <agent>    open that agent's own login and wait until it is ready
  wrkr security [path] [--diff FILE] [--pr N]   security problems (the wrkr-security tool, or the Cloud)
  wrkr verify [--pr N] [--url URL] [--goal TEXT]  test & verify a change (the wrkr Cloud, WRKR_API_KEY)
  With WRKR_API_KEY set, checks of public URLs and pull requests run in the wrkr Cloud (--where
  local|cloud|auto, or WRKR_MODE). docs/MCP.md has the details.

Options
  --pages N           check up to N pages: the given URLs, then same-origin pages they link to
                      (default: the number of URLs given)
  --by-template       with --pages, crawl by template: URLs grouped by pattern (/products/:id)
                      and page structure, one page of each template first, then up to
                      --per-template N (default 3) varied pages of each; the rest are reported
                      as "same template as" a checked page
  --out DIR           where reports go (default ./wrkr-report)
  --format LIST       comma-separated: html,json,sarif (default all three)
  --viewport WxH      viewport in CSS px (default 1280x800)
  --fail-on LEVEL     exit 1 when findings of this kind exist: fail | review | none (default fail)
  --new-only          with --fail-on, count only new and regressed findings (needs a previous run)
  --allow-partial     exit by findings even if some pages could not be checked (default: exit 2)
  --store DIR         memory for delta runs and the run ledger (default <repo>/.wrkr for a
                      local repo, else ./.wrkr)
  --repo X            git URL or local path of a UI repo: built offline in the gVisor sandbox
                      (builder/), served on 127.0.0.1, then scanned
  --port N            port for the served repo (default 4100)
  --dir SUBDIR        with --repo, the app is the project in this subdirectory
  --boundary          with --repo, a server app (Next App Router, Astro, MPAs): run its own server
                      mocked at its boundary (builder/server-app.mjs): secrets the wrkr sets, a
                      session minted with them, a throwaway database seeded by the app's own
                      seed; --explore then visits every route signed in and out, with the
                      database seeded, empty and down
  --name NAME         sandbox name for the repo (default: the repo's directory name); the
                      builder reuses its clone, install and recipe cache under this name
  --explore           explore the app's states first (engine/state: routes x signed in/out x
                      response variants, with synthesized data), then check every kept state;
                      findings are deduplicated across states and list the states they occur in
  --app-url URL       the served app to explore (instead of building --repo)
  --routes N          with --explore, explore up to N routes (default 12)
                      An exploration in the same --out is replayed, not learned again: only
                      routes whose covered code changed, whose replay differs, or that are
                      new are explored
  --relearn           with --explore, learn every route again (ignore an earlier exploration)
  --explored FILE     with --explore, check the states of an earlier exploration (its
                      states.json) instead of exploring again
  --concurrency N     with --explore, states checked in parallel, each in its own worker and
                      browser (default: the number of CPU cores)
  --interactions      also check every state a user opens by interacting (dialogs, menus, tabs,
                      disclosures, hover cards, form validation errors, form result pages): each
                      control is clicked or hovered, each form submitted empty, then inside
                      what opened, up to 3 steps deep; one state per new accessibility
                      structure. On by default with --explore (--no-interactions turns it off).
                      Writes interactions.json; the report lists controls found, acted on and
                      revealing a state, and why the others were not reached
  --submit-forms      also submit forms filled with valid values to the server and check the
                      page that follows. Without it, a URL scan submits forms empty only, and an
                      explored state submits valid values only as data requests (which its
                      synthesized world answers); a form post that would load a page from the
                      server is never sent
  --max-revealed N    revealed states checked per run (default: no limit)
  --reveal-minutes N  time ceiling on revealing one page state's interactions, in minutes
                      (default 10; 0: none); controls it leaves are listed as "time ceiling"
  --best-practice     also report axe rules that cite no WCAG criterion (landmarks, heading
                      order, ...), as review; left out by default
  --flows             also run personas and flows (engine/flows): discover tasks, run them as
                      baseline, keyboard-only and 400%-zoom personas (plus Orca, with --sr),
                      compare with the baseline, submit forms empty and with invalid values,
                      and measure content that disappears on a timer. With --explore, flows
                      run on each route's base states (signed out and in). Writes flows.json
                      and flows.md next to the reports
  --sr                with --flows, add the screen-reader persona (Orca in its container;
                      plain URLs only: explored states need synthesized data Orca's browser
                      can't get)
  --quiet             no progress output

Fix (wrkr fix <repo-dir>)
  Builds and serves a copy of the working tree, scans it, generates fixes, applies the automatic
  ones to a fresh copy, rebuilds and re-scans it. A fix is kept only if its finding is gone and no
  page got a new or extra finding. Writes to --out (default ./wrkr-fix): fixes.patch (proven
  fixes only, \`git apply\` it), suggestions.patch (never applied), fixes.json, FIXES.md, evidence/.
  --build CMD         build command (default: npm run build when package.json has one; "" for none)
  --serve DIR         directory to serve after building (default: dist, build, out, … or the repo)
  --paths LIST        comma-separated page paths to start from (default /); --pages N crawls on
  --explored FILE     an exploration of the app (states.json from engine/state/explore.js): its kept
                      states (signed in, variants) are checked too, and a fix found there is proven by
                      opening the same state, in its world, on the rebuilt copy
  --apply             also apply the proven fixes to the working tree
  --max-isolation N   when the full set regresses, measure at most N patch units alone (default 15)
  --keep-work         keep the built copies under <out>/work
  --test CMD          the repository's test command, a gate for every delivered fix (default: npm test
                      when package.json has a real test script; "" for none)
  --agent             also let the fix agent write fixes for what the rule-based fixers leave (Claude,
                      OpenAI as backup; ANTHROPIC_API_KEY / OPENAI_API_KEY are BYOK, WRKR_ANTHROPIC_KEY /
                      WRKR_OPENAI_KEY hosted). Every model fix goes through the same proof, plus the
                      repo's tests and a screenshot diff of every page. See fix/agent/README.md
  --max-cost USD      with --agent: stop before a model call that could pass this spend (provider cost)
  --batch             with --agent: use the Message Batches API (half price, slower; for CI)
  --memory FILE       with --agent: fix memory file (default <repo>/.wrkr/fix-memory.json); --no-memory

Exit codes: 0 ok, 1 findings at or above --fail-on, 2 usage or scan error.`;

const MAP_HELP = `wrkr map: every route of a running app, rendered signed in with the data its own code asks
for (mock data only, never a real sign-in), then scored: which routes render cleanly, which only
broken, which not at all

Usage
  wrkr map <app-url> [options]

Options
  --routes FILE       the routes to map (a JSON list of paths, /users/:id style); default: read
                      from the app's shipped bundles and written to <out>/routes.json
  --out DIR           where states.json, the screenshots and routes.json go (default ./wrkr-map)
  --only R1,R2        map only these routes
  --session FILE      a session to use (cookies, localStorage values) instead of finding one
  --relearn           ignore what earlier runs learned about this app (.statemap-cache/)

WRKR_AGENT=1 keeps each state's agent facts, for wrkr agent --statemap <out>/states.json.
Exit codes: 0 ok, 2 usage error, any other non-zero code: the run or its scoring failed.`;

function parse(argv) {
  const opts = { _: [] };
  const flags = new Set(['new-only', 'quiet', 'help', 'version', 'explore', 'relearn', 'flows', 'sr', 'allow-partial', 'apply', 'keep-work', 'interactions', 'no-interactions', 'submit-forms', 'boundary', 'best-practice', 'by-template', 'agent', 'batch', 'no-memory', 'json', 'no-site', 'allow-live', 'verbose', 'no-registry', 'ard', 'force', 'check']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') opts.help = true;
    else if (a === '-v') opts.version = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (flags.has(k)) {
        opts[k] = k === 'agent' && inline ? inline : true; // --agent=claude names one
        // --agent claude (a coding agent's name, not a path) names one too
        if (k === 'agent' && !inline && /^(claude|codex|gemini|copilot|opencode)$/.test(argv[i + 1] ?? '')) opts.agent = argv[++i];
      }
      else {
        const v = inline ?? argv[++i];
        if (v === undefined) throw new Error(`--${k} needs a value`);
        opts[k] = v;
      }
    } else opts._.push(a);
  }
  return opts;
}

function usage(msg) {
  console.error(`wrkr: ${msg}\n\nRun "wrkr --help" for usage.`);
  process.exit(2);
}

// Hooks for cli/wrkr.js (the one CLI hosts these commands): onReport(check, report, outDir).
export const hooks = {};

export async function main(argv = process.argv.slice(2)) {
  // "wrkr a11y scan ..." is "wrkr scan ...": accessibility is the feature these commands belong to.
  if (argv[0] === 'a11y') argv = argv.slice(1);
  // (map takes its own options, passed to the state map as they are.)
  if (argv[0] === 'map' && argv.slice(1).some((a) => a === '--help' || a === '-h')) { console.log(MAP_HELP); return; }
  if (argv[0] === 'map') { await needBrowser(); return (await import('./map.js')).mapCommand(argv.slice(1), usage); }
  let opts;
  try { opts = parse(argv); } catch (e) { usage(e.message); }
  if (opts.version) { console.log(CLI_VERSION); return; }
  const [cmd, ...rest] = opts._;
  if (cmd === 'mcp') return (await import('./mcp.js')).mcpCommand();
  if (!cmd && !opts.help) { const { detect, nextSteps } = await import('./start.js'); console.log(nextSteps(detect(process.cwd()))); return; }
  if (!cmd || (opts.help && cmd !== 'agent')) { console.log(HELP); return; }
  if (cmd === 'init') {
    const { init } = await import('./start.js');
    const r = init(process.cwd(), { force: !!opts.force });
    for (const f of r.written) console.log(`wrote ${f}`);
    for (const f of r.skipped) console.log(`kept ${f} (already there; --force rewrites it)`);
    if (r.next) console.log(`next: ${r.next}; then commit them. Settings in .wrkr.yml are optional.`);
    else console.log('next: commit them; the workflow checks every pull request. Settings in .wrkr.yml are optional.');
    console.log('AI for code review on this computer: `wrkr setup` picks your coding agent (no key), your own key, or the Cloud.');
    return;
  }
  if (cmd === 'setup') return reviewPassthrough(['setup', ...(opts.use ? ['--use', opts.use] : []), ...(opts.check ? ['--check'] : [])]);
  if (cmd === 'agents') return reviewPassthrough(['agents', ...(opts.check ? ['--check'] : []), ...(opts.json ? ['--json'] : [])]);
  if (cmd === 'signin') return reviewPassthrough(['signin', ...rest]);
  if (cmd === 'review' || cmd === 'security' || cmd === 'verify') return codeCommand(cmd, rest, opts);
  if (cmd === 'pr') {
    const failOn = opts['fail-on'] ?? 'fail';
    if (!['fail', 'review', 'none'].includes(failOn)) usage('--fail-on must be fail, review or none');
    const { postToPr } = await import('./pr-post.js');
    process.exitCode = await postToPr({ dir: rest[0], failOn, newOnly: !!opts['new-only'], fixes: opts.fixes, host: opts.host, pr: opts.pr });
    return;
  }

  if (cmd === 'ledger') {
    if (rest[0] !== 'verify') usage('unknown ledger command (try: wrkr ledger verify)');
    const v = new Store(resolve(opts.store ?? '.wrkr')).verify();
    console.log(v.ok ? `ledger intact: ${v.entries} runs, head ${v.head.slice(0, 16)}` : `ledger BROKEN:\n  ${v.problems.join('\n  ')}`);
    process.exit(v.ok ? 0 : 1);
  }
  if (cmd === 'render') {
    const dir = resolve(rest[0] ?? 'wrkr-report');
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    const shots = {};
    for (const f of report.findings) if (f.evidence.screenshot) shots[f.fingerprint] = readFileSync(join(dir, f.evidence.screenshot)).toString('base64');
    writeProject(process.cwd(), join(dir, 'report.html'), renderHtml(report, shots));
    console.log(`wrote ${join(dir, 'report.html')}`);
    return;
  }
  if (cmd === 'install-browser') return installBrowser();
  if (cmd === 'agent') {
    const { agentCommand, AGENT_HELP } = await import('./agent.js');
    if (opts.help) { console.log(AGENT_HELP); return; }
    // (A statemap carries its states' facts: no browser needed for it alone.)
    if (!opts.statemap || rest.length || opts.explored || opts.explore) await needBrowser();
    return agentCommand(rest, opts, { usage });
  }
  if (cmd !== 'scan' && cmd !== 'fix') usage(`unknown command "${cmd}"`);
  await needBrowser();
  if (cmd === 'fix') return fixCommand(rest, opts);

  const log = opts.quiet ? () => {} : (s) => console.error(s);
  const formats = (opts.format ?? 'html,json,sarif').split(',').map((s) => s.trim());
  for (const f of formats) if (!['html', 'json', 'sarif'].includes(f)) usage(`unknown format "${f}"`);
  const failOn = opts['fail-on'] ?? 'fail';
  if (!['fail', 'review', 'none'].includes(failOn)) usage('--fail-on must be fail, review or none');
  const m = (opts.viewport ?? '1280x800').match(/^(\d+)x(\d+)$/);
  if (!m) usage('--viewport must look like 1280x800');
  const viewport = { width: Number(m[1]), height: Number(m[2]) };
  const pages = opts.pages === undefined ? undefined : Number(opts.pages);
  if (pages !== undefined && (!Number.isInteger(pages) || pages < 1)) usage('--pages must be a positive integer');

  let urls = rest;
  let url = rest[0];
  let target;
  let store = opts.store;
  let boundary = null;
  if (opts.repo) {
    const local = existsSync(opts.repo) && statSync(opts.repo).isDirectory();
    const name = opts.name ?? basename(opts.repo.replace(/[/\\]+$/, '')).replace(/\.git$/, '').replace(/[^\w.-]/g, '-');
    // The builder clones inside its sandbox host (WSL on Windows): a local
    // checkout is cloned by path, so what is scanned is its committed HEAD.
    const src = local ? toSandboxPath(resolve(opts.repo)) : opts.repo;
    store ??= local ? join(resolve(opts.repo), '.wrkr') : '.wrkr';
    log(`build ${opts.repo} in the sandbox`);
    const { build } = await import('../builder/build.js');
    let built;
    try { built = build(src, name, { port: Number(opts.port ?? 4100), dir: opts.dir ?? null, boundary: !!opts.boundary }); } catch (e) { console.error(`wrkr: build failed: ${e.message}`); process.exit(2); }
    url = built.url;
    urls = [url];
    boundary = built.boundary ?? null;
    target = opts.repo;
    log(`served at ${url}`);
  }
  if (opts['app-url']) { url = opts['app-url']; urls = [url]; }
  // (An earlier exploration names its app.)
  if (!url && !opts.explored) usage('scan needs a URL, --repo or --app-url');
  for (const u of urls) { try { new URL(u); } catch { usage(`not a URL: ${u}`); } }

  const outDir = resolve(opts.out ?? 'wrkr-report');
  // Before anything is scanned, made or removed: no result goes through a link.
  for (const f of ['report.json', 'report.html', 'report.sarif', 'interactions.json', 'evidence', 'explore/states.json']) ownPlace(process.cwd(), join(outDir, f));
  for (const f of ['registry.json', 'ledger.jsonl']) ownPlace(resolve(opts.repo && existsSync(opts.repo) ? opts.repo : '.'), join(resolve(store ?? '.wrkr'), f));
  let provider, concurrency = 1;
  if (opts.explore || opts.explored) {
    const routes = Number(opts.routes ?? 12);
    if (!Number.isInteger(routes) || routes < 1) usage('--routes must be a positive integer');
    concurrency = Number(opts.concurrency ?? availableParallelism());
    if (!Number.isInteger(concurrency) || concurrency < 1) usage('--concurrency must be a positive integer');
    let statesFile = opts.explored && resolve(opts.explored);
    if (!statesFile) {
      const exploreDir = join(outDir, 'explore');
      if (boundary) {
        // A server app run from its repository: its own server draws every
        // screen; the wrkr mints the session and switches the database.
        const [{ exploreServer }, { sh }, { mintSession, setDataMode }] = await Promise.all([import('../engine/state/server-explore.mjs'), import('../builder/build.js'), import('../builder/server-app.mjs')]);
        const session = boundary.session ? mintSession(sh, boundary.container, boundary.session) : null;
        log(`explore ${url} from the repository: ${boundary.routes.length} routes, signed ${session ? 'out and in' : 'out'}`);
        const r = await exploreServer(url, { routes: boundary.routes.length ? boundary.routes : ['/'], session, setMode: boundary.db ? async (m) => setDataMode(sh, boundary.container, m) : null, outDir: exploreDir, maxRoutes: routes, log, boundary });
        log(`explored: ${r.states.length} states on ${r.routes.length} routes in ${r.seconds.toFixed(0)} s`);
      } else {
        const { explore } = await import('../engine/state/explore.js');
        log(`explore ${url} (up to ${routes} routes)`);
        const r = await explore(url, { maxRoutes: routes, outDir: exploreDir, log, relearn: !!opts.relearn });
        if (r.incremental) log(`incremental: ${r.incremental.reusedStates} of ${r.incremental.priorStates} saved states replayed unchanged in ${r.incremental.replaySeconds} s; ${r.incremental.relearned.length} routes learned again`);
        log(`explored: ${r.states.length} states on ${r.routes.length} routes in ${r.seconds.toFixed(0)} s`);
      }
      statesFile = join(exploreDir, 'states.json');
    }
    const { explored } = await import('./states.js');
    provider = explored(statesFile);
    // One database for the whole server: its states are checked one at a time.
    if (provider.name === 'server') concurrency = 1;
    // The explored app (its origin) is what is checked.
    url = provider.report.app;
    urls = provider.urls();
    target ??= url;
    log(`check ${provider.all.length} states on ${urls.length} routes, ${concurrency} at a time`);
  }
  // Interaction states: on with --explore unless turned off; asked for on a URL scan.
  const interactions = opts['no-interactions'] ? false : !!(opts.interactions || provider);
  let checked = provider;
  if (interactions) {
    const maxRevealed = opts['max-revealed'] === undefined ? Infinity : Number(opts['max-revealed']);
    if (maxRevealed !== Infinity && (!Number.isInteger(maxRevealed) || maxRevealed < 0)) usage('--max-revealed must be a non-negative integer');
    const revealMinutes = opts['reveal-minutes'] === undefined ? REVEAL_MINUTES : Number(opts['reveal-minutes']);
    if (!Number.isFinite(revealMinutes) || revealMinutes < 0) usage('--reveal-minutes must be a non-negative number');
    const { withInteractions } = await import('./interactions.js');
    const { REVEAL } = await import('../engine/flows/reveal.js');
    const { asLoaded } = await import('./states.js');
    const file = join(outDir, 'interactions.json');
    if (existsSync(file)) unlinkSync(file);
    checked = withInteractions(provider ?? asLoaded, { file, viewport, runStates: maxRevealed, budget: { ...REVEAL, ...(revealMinutes ? { minutes: revealMinutes } : {}) }, submit: opts['submit-forms'] ? 'all' : provider ? 'world' : 'empty', log });
  }
  let result;
  try {
    result = await scan({ url, urls, target: target ?? (urls.length > 1 ? `${new URL(url).origin} (${urls.length} pages)` : url), pages: provider ? urls.length : pages, byTemplate: !!opts['by-template'] && !provider, perTemplate: Number(opts['per-template'] ?? 3), viewport, outDir, formats, storeDir: resolve(store ?? '.wrkr'), log, checkOptions: { bestPractice: !!opts['best-practice'] }, ...(checked ? { provider: checked, concurrency } : {}) });
  } catch (e) {
    console.error(`wrkr: scan failed: ${e.sentence ? e.message : e.stack ?? e}`);
    process.exit(2);
  }
  const { report, written } = result;
  const s = report.summary;
  const d = s.delta;
  console.log(`wrkr ${CLI_VERSION}: ${report.pages.filter((p) => p.status === 'ok').length}/${report.pages.length} ${provider ? 'states' : 'pages'}, ${s.fail} failures, ${s.review} to review (${s.components} components)`);
  if (d.previousRuns) console.log(`delta vs previous run: ${d.new} new, ${d.regressed} regressed, ${d.persisting} persisting, ${d.fixed} fixed, ${d.unverified} not re-checked`);
  for (const p of report.pages) if (p.status !== 'ok') console.log(`  ${p.key}: ${p.status} ${p.error ?? ''}`);
  if (report.interactions) {
    const x = report.interactions;
    const only = report.findings.filter((f) => f.occurrences.every((o) => o.via)).length;
    console.log(`interactions: ${x.found} controls found on ${x.starts} page states, ${x.acted} acted on, ${x.revealing} revealed a new state (${x.states} checked); ${x.found - x.acted} not reached; ${only} findings only in revealed states`);
  }
  try { await hooks.onReport?.('accessibility', report, outDir, opts); } catch (e) { console.error(`wrkr: could not record the run: ${e.message}`); }
  console.log(`reports: ${written.map((w) => join(outDir, w)).join(', ')}`);
  console.log(`ledger: run ${report.ledger.seq}, ${report.ledger.hash.slice(0, 16)} (${report.ledger.verified.ok ? 'chain intact' : 'CHAIN BROKEN'})`);

  // A run that couldn't check a page must never look like a pass: nothing
  // checked, or some pages unchecked, is an error (exit 2), not "no findings".
  const unchecked = report.pages.filter((p) => p.status !== 'ok');
  if (unchecked.length === report.pages.length) {
    const browserMissing = unchecked.some((p) => /Executable doesn't exist|browserType\.launch|playwright install/i.test(p.error ?? ''));
    console.error(`wrkr: no ${provider ? 'state' : 'page'} could be checked, so this run proves nothing.${browserMissing ? ' Chromium is not installed: run `npx thewrkr install-browser`.' : ''}`);
    process.exit(2);
  }
  if (unchecked.length && !opts['allow-partial']) {
    console.error(`wrkr: ${unchecked.length} of ${report.pages.length} ${provider ? 'states' : 'pages'} could not be checked (listed above). Exit 2. Pass --allow-partial to accept a partial run.`);
    process.exitCode = 2;
    return;
  }

  let flowFindings = [];
  if (opts.flows) {
    const { runFlowsCli } = await import('./flows.js');
    try {
      flowFindings = await runFlowsCli({ urls: provider ? null : report.pages.filter((p) => p.status === 'ok').map((p) => p.url), statesFile: provider ? provider.spec?.args?.[0] ?? null : null, report: provider?.report ?? null, outDir, sr: !!opts.sr, log });
    } catch (e) {
      console.error(`wrkr: flows failed: ${e.sentence ? e.message : e.stack ?? e}`);
      process.exit(2);
    }
  }
  if (failOn === 'none') return;
  const counted = [...report.findings.filter((f) => (!opts['new-only'] || f.delta === 'new' || f.delta === 'regressed')), ...flowFindings]
    .filter((f) => failOn === 'review' || f.kind === 'fail');
  if (counted.length) {
    console.log(`exit 1: ${counted.length} ${opts['new-only'] ? 'new or regressed ' : ''}finding(s) at --fail-on ${failOn}`);
    process.exitCode = 1;
  }
}

// The Chromium build that the bundled Playwright expects. `npx playwright
// install` could fetch a newer Playwright whose Chromium revision this one
// can't launch, so installing goes through the bundled Playwright's own CLI.
function playwrightCli() {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve('playwright/package.json')), 'cli.js');
}

function installBrowser() {
  console.error('wrkr: installing Chromium for Playwright (one time: about 320 MB to download, about 720 MB on disk on Windows)');
  const r = spawnSync(process.execPath, [playwrightCli(), 'install', 'chromium'], { stdio: 'inherit' });
  process.exit(r.status ?? 2);
}

async function needBrowser() {
  // The browser our runs launch, engine/browser.js: the exact build, a compatible cached one,
  // the system Chrome or Edge, or installed once. Only when none can be had is the user asked.
  const { resolveBrowser } = await import('../engine/browser.js');
  const got = resolveBrowser();
  if (got.ok) return;
  console.error(`wrkr: no browser to check pages in (${got.reason}). Install one once with:\n\n  npx thewrkr install-browser\n\n(one time: about 320 MB to download, about 720 MB on disk, in the Playwright browser cache)`);
  process.exit(2);
}

async function fixCommand(rest, opts) {
  const repo = rest[0] ?? opts.repo;
  if (!repo || !existsSync(repo) || !statSync(repo).isDirectory()) usage('fix needs a repository directory (the working tree is used, uncommitted changes included)');
  const log = opts.quiet ? () => {} : (s) => console.error(s);
  const m = (opts.viewport ?? '1280x800').match(/^(\d+)x(\d+)$/);
  if (!m) usage('--viewport must look like 1280x800');
  const pages = Number(opts.pages ?? 10);
  if (!Number.isInteger(pages) || pages < 1) usage('--pages must be a positive integer');
  const { runFix } = await import('../fix/index.js');
  // --agent <name>: the fix agent runs on that coding agent over ACP (your plan pays, no key).
  let acp = null;
  if (typeof opts.agent === 'string') {
    const { AcpProvider } = await import('../fix/agent/acp-provider.js');
    acp = new AcpProvider(opts.agent, { cwd: resolve(repo) });
    log(`fix agent: ${opts.agent} on this computer (your plan pays; no API key)`);
  }
  let r;
  try {
    r = await runFix({ repo, out: opts.out ?? 'wrkr-fix', build: opts.build, serve: opts.serve, paths: (opts.paths ?? '/').split(',').map((p) => p.trim()).filter(Boolean), pages, viewport: { width: Number(m[1]), height: Number(m[2]) }, apply: !!opts.apply, maxIsolation: Number(opts['max-isolation'] ?? 15), keepWork: !!opts['keep-work'], test: opts.test, states: opts.explored ? resolve(opts.explored) : undefined, log,
      agent: opts.agent ? { ...(acp ? { provider: acp, byok: 'agent' } : {}), cap: opts['max-cost'] != null ? Number(opts['max-cost']) : null, batch: !!opts.batch, memory: opts['no-memory'] ? false : undefined, memoryFile: opts.memory ? resolve(opts.memory) : undefined } : null });
  } catch (e) {
    acp?.close();
    console.error(`wrkr: fix failed: ${e.sentence ? e.message : e.stack ?? e}`);
    process.exit(2);
  }
  acp?.close();
  const s = r.summary;
  const out = resolve(opts.out ?? 'wrkr-fix');
  console.log(`wrkr fix: ${s.findings} findings on ${r.pages.length} pages: ${s.proven} fixed and proven, ${s.notProven + s.rejected} generated but not proven, ${s.suggested} suggestions, ${s.notCovered} without a fixer`);
  if (s.agent) console.log(`fix agent: ${s.provenBy.agent} proven by the model, ${s.provenBy.memory} from fix memory, ${s.provenBy.rules} by rules; ${s.agent.ledger.calls} model calls, provider cost $${s.agent.ledger.cost.toFixed(4)}, price $${s.agent.ledger.price.toFixed(4)}${s.agent.ledger.simulated ? ' (simulated)' : ''}`);
  console.log(`source located for ${s.mapped} findings, ambiguous for ${s.ambiguous} (${s.measurements.length} measurements, ${s.seconds} s)`);
  if (s.proven && !opts.apply) console.log(`review, then apply from the repository's top level: git apply ${join(out, 'fixes.patch')}`);
  console.log(`${opts.apply && s.proven ? 'applied to the working tree; also ' : ''}written: ${['fixes.patch', 'suggestions.patch', 'fixes.json', 'FIXES.md'].map((f) => join(out, f)).join(', ')}`);
}

// wrkr review / security / verify: the MCP tools of the same names, printed as text.
async function codeCommand(cmd, rest, opts) {
  const { makeTools, defaultDeps } = await import('./mcp-tools.js');
  const name = { review: 'review_changes', security: 'scan_security', verify: 'verify_change' }[cmd];
  const tool = makeTools(defaultDeps()).find((t) => t.name === name);
  // --agent NAME (or --agent=NAME): run the review's AI on that coding agent over ACP.
  const { AGENT_NAMES, AGENT_ID } = await import('./mcp-tools.js');
  let agent = typeof opts.agent === 'string' ? opts.agent : null;
  // `--agent NAME path`: NAME is the agent unless it is a folder here.
  if (opts.agent === true && rest[0] && AGENT_ID.test(rest[0]) && (AGENT_NAMES.includes(rest[0]) || !existsSync(rest[0]))) agent = rest.shift();
  if (agent && !AGENT_ID.test(agent)) usage(`--agent takes an agent id: ${AGENT_NAMES.join(', ')}, or one listed by \`npx @thewrkr/review agents\``);
  const args = { path: rest[0] ?? opts.path, base: opts.base, pr: opts.pr, url: opts.url, goal: opts.goal, where: opts.where, ...(cmd === 'review' && agent ? { agent } : {}) };
  if (opts.diff) args.diff = readFileSync(resolve(opts.diff), 'utf8');
  if (cmd === 'verify') { delete args.base; delete args.where; }
  if (cmd !== 'security') delete args.diff;
  if (args.where && !['auto', 'local', 'cloud'].includes(args.where)) usage('--where must be auto, local or cloud');
  const r = await tool.run(Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)));
  const [summary, data] = r.content.map((c) => c.text);
  console.log(opts.json && data ? data : summary);
  if (r.isError) process.exitCode = 2;
}

// wrkr setup: the review tool's own setup screen, in this terminal.
async function reviewPassthrough(args) {
  const { reviewBinary } = await import('./mcp-tools.js');
  const b = reviewBinary();
  if (!b) usage('the code review tool is not installed: npm i -g @thewrkr/review');
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(b.bin, [...b.pre, ...args], { stdio: 'inherit', windowsHide: true });
  process.exitCode = r.status ?? 2;
}

// A host path as the sandbox host sees it (WSL mounts Windows drives at /mnt).
function toSandboxPath(p) {
  if (process.platform !== 'win32') return p;
  return p.replace(/^([A-Za-z]):\\/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');
}


// Run as a program (node cli/accessibility.js ...): the accessibility commands as they always were.
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) main();
