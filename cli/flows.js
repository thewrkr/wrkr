// wrkr scan --flows: personas and flows (engine/flows) on the scanned pages,
// or on each explored route's base states. Writes flows.json and flows.md.
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { writeProject } from '../engine/project.js';
import { join } from 'node:path';
import { runFlows } from '../engine/flows/index.js';
import { urlState, exploredStates } from '../engine/flows/states.js';
import { parityTable } from '../engine/flows/report.js';

// Run-time budget per page or state: a page whose flows don't finish in time
// is recorded as timed out and the run goes on. Each page gets its own
// browser, so closing it ends whatever was still running there.
export const FLOWS_PAGE_LIMIT_MS = 300000;

export async function runFlowsCli({ urls, statesFile, report, outDir, sr: wantSr, log, pageLimitMs = FLOWS_PAGE_LIMIT_MS }) {
  let states;
  if (statesFile || report) {
    // Base states only (no response variant): one per route and login state.
    states = exploredStates(report ?? statesFile).filter((s) => !s.variant);
  } else {
    states = [...new Set(urls)].map((u) => urlState(u));
  }
  let sr = null;
  if (wantSr) {
    const { Orca, orcaAvailable } = await import('../engine/sr/index.js');
    if (!orcaAvailable()) log('flows: Orca image not built; screen-reader persona skipped');
    else sr = await Orca.start({ network: 'loopback' });
  }
  const write = (f, data) => writeProject(process.cwd(), join(outDir, f), data);
  let n = 0;
  const shots = (label, buf) => { const f = `flows/${String(++n).padStart(4, '0')}.jpg`; write(f, buf); return f; };
  const results = [];
  try {
    for (const s of states) {
      const srUrl = sr && !s.explored ? s.url : null;
      const browser = await chromium.launch(launchOptions());
      const t0 = Date.now();
      let timer;
      const run = runFlows(browser, s, { sr: srUrl ? sr : null, srUrl, log, shots });
      run.catch(() => {}); // after a time-out, closing the browser rejects it
      const r = await Promise.race([run, new Promise((resolve) => { timer = setTimeout(() => resolve(null), pageLimitMs); })]);
      clearTimeout(timer);
      await browser.close().catch(() => {});
      if (r) results.push(r);
      else {
        log(`flows ${s.id ?? s.url}: timed out after ${pageLimitMs / 1000} s`);
        results.push({ where: s.id ?? s.url, url: s.url, seconds: (Date.now() - t0) / 1000, timedOut: true, tasks: [], parity: [], formFlows: [], timing: [], findings: [] });
      }
    }
  } finally {
    await sr?.close();
  }
  const findings = results.flatMap((r) => r.findings);
  write('flows.json', JSON.stringify({ schema: 'wrkr-flows/1', results }, null, 1));
  write('flows.md', results.map((r) => parityTable(r)).join('\n\n'));
  const fails = findings.filter((f) => f.kind === 'fail').length;
  const timedOut = results.filter((r) => r.timedOut);
  if (timedOut.length) console.log(`flows: ${timedOut.length} of ${results.length} ${statesFile || report ? 'states' : 'pages'} timed out after ${pageLimitMs / 1000} s (no flows findings for them): ${timedOut.map((r) => r.where).join(', ')}`);
  console.log(`flows: ${results.reduce((a, r) => a + r.tasks.length, 0)} tasks on ${results.length} ${statesFile || report ? 'states' : 'pages'}, ${fails} failures, ${findings.length - fails} to review (${findings.filter((f) => f.claim === 'fail').length} measured as fail, held at review until their precision is measured)`);
  console.log(`flows report: ${join(outDir, 'flows.md')}, ${join(outDir, 'flows.json')}`);
  return findings;
}
