// wrkr agent: agent readiness (engine/agent). Separate from `wrkr scan`:
// the WCAG report is untouched; a scan report can be cited (--report).
import { resolve, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ownPlace, writeProject } from '../engine/project.js';

export const AGENT_HELP = `wrkr agent: can AI agents find, read and operate this app? (0-100, A+..F)

Usage
  wrkr agent <url...> [options]                  the front door and the given pages
  wrkr agent --explored <states.json> [options]  every state an exploration reached (signed in too)
  wrkr agent --app-url <url> --explore [--routes N]   explore first, then the same
  wrkr agent --statemap <states.json> [options]  a statemap mapped with WRKR_AGENT=1

Options
  --report DIR        a wrkr scan report of the same states: its WCAG findings are cited per state
  --tasks FILE        agent tasks (JSON; engine/AGENT-READINESS.md): driven through the action space,
                      judged by what changed on the page
  --backend B         for tasks without steps: script | jev | claude (default script)
  --allow-live        let tasks act on a live (not mocked, not local) site
  --states N          look at most at N states
  --no-site           skip the HTTP site checks (states only)
  --no-registry       do not look the MCP server up in the official MCP registry (the one request
                      off the site; also WRKR_MCP_REGISTRY=off, or =URL for another registry)
  --ard               also write ard.md and ard.json to --out: what an agent can and cannot do
                      on the site, with the fixes (an agent readiness summary, draft)
  --generate-files D  write drafts of llms.txt, robots-ai.txt (a robots.txt section for AI agents)
                      and mcp.json (an MCP server card) into D, from what the run learned
  --min-score N       exit 1 when the score is below N (CI gate)
  --out DIR           write agent-readiness.json there (default ./wrkr-report)
  --json              print the JSON result instead of text
  --verbose           every check's evidence, every state's action space

Exit codes: 0 ok, 1 below --min-score, 2 usage or run error.`;

export async function agentCommand(rest, opts, { usage }) {
  const log = opts.quiet || opts.json ? () => {} : (s) => console.error(s);
  const { agentReadiness } = await import('../engine/agent/run.js');
  const { renderText } = await import('../engine/agent/report.js');
  const outDir = resolve(opts.out ?? 'wrkr-report');
  for (const f of ['agent-readiness.json', 'ard.json', 'ard.md', 'explore/states.json']) ownPlace(process.cwd(), join(outDir, f)); // before the work starts
  let statesFile = opts.explored ? resolve(opts.explored) : null;
  const urls = rest;
  for (const u of urls) { try { new URL(u); } catch { usage(`not a URL: ${u}`); } }
  if (opts.explore) {
    const app = opts['app-url'] ?? urls[0];
    if (!app) usage('--explore needs --app-url');
    const { explore } = await import('../engine/state/explore.js');
    const exploreDir = join(outDir, 'explore');
    log(`explore ${app} (up to ${opts.routes ?? 12} routes)`);
    await explore(app, { maxRoutes: Number(opts.routes ?? 12), outDir: exploreDir, log, relearn: !!opts.relearn });
    statesFile = join(exploreDir, 'states.json');
  }
  if (!urls.length && !statesFile && !opts.statemap) usage('agent needs a URL, --explored, --app-url --explore or --statemap');
  const minScore = opts['min-score'] === undefined ? null : Number(opts['min-score']);
  if (minScore !== null && !(minScore >= 0 && minScore <= 100)) usage('--min-score must be 0..100');
  const tasks = opts.tasks ? JSON.parse(readFileSync(resolve(opts.tasks), 'utf8')).tasks ?? [] : [];
  const backend = opts.backend ?? 'script';
  if (!['script', 'jev', 'claude'].includes(backend)) usage('--backend must be script, jev or claude');
  let r;
  try {
    r = await agentReadiness({ urls, statesFile, statemapFile: opts.statemap ? resolve(opts.statemap) : null, reportDir: opts.report ? resolve(opts.report) : null, tasks, backend, allowLive: !!opts['allow-live'], maxStates: opts.states ? Number(opts.states) : Infinity, site: !opts['no-site'], ...(opts['no-registry'] && { registry: null }), log });
  } catch (e) {
    console.error(`wrkr: agent readiness failed: ${e.stack ?? e}`);
    process.exit(2);
  }
  const write = (f, data) => writeProject(process.cwd(), f, data);
  const file = join(outDir, 'agent-readiness.json');
  write(file, JSON.stringify(r, null, 1));
  console.log(opts.json ? JSON.stringify(r, null, 1) : `${renderText(r, { verbose: !!opts.verbose })}\n\nwritten: ${file}`);
  if (opts.ard) {
    const { ardOf } = await import('../engine/agent/ard.js');
    const { json, markdown } = ardOf(r);
    write(join(outDir, 'ard.json'), JSON.stringify(json, null, 1));
    write(join(outDir, 'ard.md'), markdown);
    (opts.json ? (s) => console.error(s) : (s) => console.log(s))(`agent readiness summary: ${join(outDir, 'ard.md')}, ${join(outDir, 'ard.json')}`);
  }
  if (opts['generate-files']) {
    const { draftFiles } = await import('../engine/agent/generate.js');
    const dir = resolve(opts['generate-files']);
    const { files, notes } = draftFiles(r);
    for (const [name, text] of Object.entries(files)) write(join(dir, name), text);
    const say = opts.json ? (s) => console.error(s) : (s) => console.log(s);
    say(`drafts: ${Object.keys(files).map((f) => join(dir, f)).join(', ')}`);
    for (const n of notes) say(`  note: ${n}`);
  }
  if (!r.states.some((s) => s.score !== null) && !r.site.some((c) => c.points?.max)) { console.error('wrkr: nothing could be checked, so this run proves nothing.'); process.exit(2); }
  if (minScore !== null && r.score < minScore) { console.log(`exit 1: agent-readiness score ${r.score} is below --min-score ${minScore}`); process.exitCode = 1; }
}
