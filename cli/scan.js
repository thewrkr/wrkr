// wrkr scan: open pages (and their states), run the checker, collect
// evidence, fingerprint and merge findings, classify against the local store,
// and write the reports.
import { chromium } from 'playwright';
import { launchOptions, engineBrowser } from '../engine/browser.js';
import { readFileSync } from 'node:fs';
import { writeProject } from '../engine/project.js';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { VERSION as CHECKER_VERSION } from '../engine/check.js';
import { pageInstances, mergeInstances, finalize, findingsDigest, sha } from './findings.js';
import { Store } from './store.js';
import { asLoaded } from './states.js';
import { checkState, inWorkers } from './check-state.js';
import { TemplateQueue } from './templates.js';
import { crossPage } from './site-checks.js';
import { mayFail } from '../engine/check.js';
import { renderHtml } from '../report/html.js';
import { toSarif } from '../report/sarif.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const CLI_VERSION = pkg.version;
const WCAG = JSON.parse(readFileSync(new URL('../report/wcag.json', import.meta.url), 'utf8'));

// The page key the store uses: path and query relative to the scan origin
// (ports and hosts of preview deployments change between runs), plus the
// state id when it is not the page as loaded.
export const pageKey = (url, stateId) => {
  const u = new URL(url);
  const route = u.hash.length > 2 && u.hash.startsWith('#/') ? u.hash : '';
  return `${u.pathname}${u.search}${route}${stateId === 'initial' ? '' : ` @${stateId}`}`;
};

const replaysOf = (records) => {
  const r = records.filter((p) => p.replay);
  const mismatch = r.filter((p) => p.replay.mismatch);
  const rules = {};
  for (const p of r) rules[p.replay.rule ?? 'none'] = (rules[p.replay.rule ?? 'none'] ?? 0) + 1;
  return {
    opened: r.length,
    // By the rule each replay settled by (cli/states.js settle): explored, earlier open, words, mismatch.
    rules,
    mismatch: mismatch.length,
    mismatched: mismatch.map((p) => ({ key: p.key, why: p.replay.why })),
  };
};

export async function scan(opts) {
  const { url, urls = [url], pages: maxPages = urls.length, byTemplate = false, perTemplate = 3, viewport = { width: 1280, height: 800 }, outDir, formats, storeDir, provider = asLoaded, log = () => {}, target, concurrency = 1, checkOptions = {} } = opts;
  const t0 = Date.now();
  const runId = randomUUID();
  const date = new Date().toISOString();
  const origin = new URL(url).origin;
  // One browser context per page: no state leaks between pages. A page that
  // crashes the browser costs that page only: the browser is relaunched.
  let browser = null;
  const freshContext = async () => {
    if (!browser?.isConnected()) {
      await browser?.close().catch(() => {});
      browser = await chromium.launch(launchOptions());
    }
    return browser.newContext({ viewport });
  };
  const pageRecords = [];
  const lists = [];
  const sites = [];
  let axeMeta = {}, axeVersion = null;
  const record = (pageUrl, state, r) => {
    if (r.skipped) return;
    const key = pageKey(pageUrl, state.id);
    const rec = { key, url: pageUrl, state: { id: state.id, label: state.label, how: state.how, ...(state.cls ? { class: state.cls } : {}), ...(state.via ? { via: state.via, from: state.from, revealed: state.what } : {}) }, status: r.status, title: r.title ?? null, checkErrors: r.checkErrors ?? [], fail: 0, review: 0, seconds: r.seconds };
    if (r.replay) rec.replay = r.replay;
    if (r.attempts) rec.attempts = r.attempts;
    if (r.error) { rec.error = r.error; log(`  ${key}: error: ${r.error}`); }
    pageRecords.push(rec);
    if (!r.raw) return;
    // (Site facts, cli/site-checks.js: compared across pages after the scan, never findings.)
    const facts = r.raw.findings.filter((f) => f.kind === 'fact');
    r.raw.findings = r.raw.findings.filter((f) => f.kind !== 'fact');
    if (facts.length && state.id === 'initial') sites.push({ key, url: pageUrl, rec, elements: r.raw.elements, facts: facts.map((f) => ({ e: f.e, fact: JSON.parse(f.detail) })) });
    axeMeta = { ...axeMeta, ...r.raw.axeMeta };
    axeVersion ??= r.raw.axeVersion;
    // (A second pass of a revealed state adds its instances; one per fingerprint.)
    const fps = new Set();
    const inst = [r.raw, ...(r.extra ?? [])].filter(Boolean).flatMap((raw) => pageInstances(raw, rec)).filter((i) => !fps.has(i.fingerprint) && fps.add(i.fingerprint));
    rec.fail = inst.filter((i) => i.kind === 'fail').length;
    rec.review = inst.length - rec.fail;
    lists.push(inst);
  };
  // Pages found but not checked (the --pages limit was reached first): named
  // in the report so coverage never looks larger than it was.
  let notChecked = [];
  let templates = null, sameTemplate = null;
  try {
    const queue = [...new Set(urls.map((u) => new URL(u).href))];
    const queued = new Set(queue);
    let scanned = 0;
    if (concurrency > 1) {
      // Parallel: every state of every given page, each checked in a worker
      // thread with its own browser (the checker keeps per-run state in its
      // modules, so checks don't share a thread). No link crawling.
      const tasks = [];
      for (const pageUrl of queue.slice(0, maxPages)) for (const state of await provider.states(pageUrl)) tasks.push({ pageUrl, state });
      const results = await inWorkers(provider.spec, viewport, tasks, concurrency, log, checkOptions);
      for (const [i, { pageUrl, state }] of tasks.entries()) record(pageUrl, state, results[i]);
      notChecked = queue.slice(maxPages);
    } else if (byTemplate) {
      // Crawl by template (cli/templates.js): the page budget spread across URL patterns.
      const tq = new TemplateQueue({ perTemplate });
      for (const u of queue) tq.add(u);
      for (let pageUrl = tq.next(); pageUrl && scanned < maxPages; pageUrl = scanned < maxPages ? tq.next() : null) {
        const states = await provider.states(pageUrl);
        let counted = false;
        for (const state of states) {
          log(`check ${pageKey(pageUrl, state.id)}`);
          const r = await checkState(state, freshContext, { links: state.id === 'initial' ? origin : null, checkOptions });
          if (r.skipped) continue;
          if (!counted) { scanned++; counted = true; }
          if (state.id === 'initial') tq.checked(pageUrl, r.signature);
          for (const l of r.links ?? []) tq.add(l);
          record(pageUrl, state, r);
        }
      }
      templates = { perTemplate, list: tq.summary() };
      sameTemplate = tq.notChecked();
      notChecked = sameTemplate.map((x) => x.url);
    } else {
      while (queue.length && scanned < maxPages) {
        const pageUrl = queue.shift();
        const states = await provider.states(pageUrl);
        let counted = false;
        for (const state of states) {
          log(`check ${pageKey(pageUrl, state.id)}`);
          const r = await checkState(state, freshContext, { links: state.id === 'initial' ? origin : null, checkOptions });
          if (r.skipped) continue;
          if (!counted) { scanned++; counted = true; }
          const before = queued.size;
          for (const l of r.links ?? []) if (!queued.has(l)) { queued.add(l); queue.push(l); }
          if (queued.size > before) log(`found ${queued.size} pages`);
          record(pageUrl, state, r);
        }
      }
      notChecked = queue;
    }
  } finally {
    await browser?.close().catch(() => {});
    await provider.close?.();
  }

  // Criteria about the set of pages (3.2.3, 3.2.4, 3.2.6, 2.4.5), through the same precision gate.
  const across = crossPage(sites);
  for (const p of sites) {
    const fs = (across[p.key] ?? []).map((f) => ({ ...f, claim: f.kind, kind: f.kind === 'fail' && !mayFail(f.rule) ? 'review' : f.kind }));
    if (!fs.length) continue;
    const inst = pageInstances({ findings: fs, elements: p.elements }, p.rec);
    p.rec.fail += inst.filter((i) => i.kind === 'fail').length;
    p.rec.review += inst.filter((i) => i.kind !== 'fail').length;
    lists.push(inst);
  }
  const findings = finalize(mergeInstances(lists), { wcag: WCAG.criteria, axeMeta });
  // Every state a finding was seen in (one finding per fingerprint, across states).
  for (const f of findings) f.states = [...new Set(f.occurrences.map((o) => o.state))];
  // A page whose checks all ran is a measurement: absence of a finding there means fixed.
  const cleanPages = new Set(pageRecords.filter((p) => p.status === 'ok' && !p.checkErrors.length).map((p) => p.key));
  const store = new Store(storeDir);
  const delta = store.delta(findings, cleanPages);
  for (const f of findings) f.delta = delta.status[f.fingerprint];

  const write = (file, data) => writeProject(process.cwd(), join(outDir, file), data);
  const shots = {};
  for (const f of findings) {
    if (!f.evidence.shot) { f.evidence.screenshot = null; continue; }
    const file = `evidence/${f.fingerprint}.jpg`;
    write(file, f.evidence.shot);
    shots[f.fingerprint] = f.evidence.shot.toString('base64');
    f.evidence.screenshot = file;
    delete f.evidence.shot;
  }
  for (const f of findings) delete f.evidence.shot;

  const tool = { name: 'wrkr', version: CLI_VERSION, checker: CHECKER_VERSION, axe: axeVersion };
  const digest = findingsDigest(findings);
  const report = {
    schema: 'wrkr-report/1',
    tool,
    run: { id: runId, date, target: target ?? url, origin, viewport, seconds: (Date.now() - t0) / 1000, store: resolve(storeDir), browser: engineBrowser() },
    pages: pageRecords,
    crawl: { limit: maxPages, notChecked: notChecked.slice(0, 200), notCheckedTotal: notChecked.length, ...(templates && { templates, sameTemplate: sameTemplate.slice(0, 200) }) },
    // Interaction reach (cli/interactions.js): controls found, acted on, revealing a new state.
    ...(provider.reach ? { interactions: provider.reach() } : {}),
    // Replayed states (cli/states.js settle): how many reached the explored state,
    // and the ones that did not (a replay mismatch), which were not checked.
    ...(pageRecords.some((p) => p.replay) ? { replays: replaysOf(pageRecords) } : {}),
    summary: summarize(findings, delta),
    findings,
    fixed: delta.fixed,
    unverified: delta.unverified,
    wcag: Object.fromEntries([...new Set(findings.flatMap((f) => f.sc).concat(delta.fixed.flatMap((f) => f.sc)))].sort(scOrder).map((c) => [c, WCAG.criteria[c]])),
    wcagSource: { source: WCAG.source, license: WCAG.license },
  };
  const reportDigest = sha(JSON.stringify({ ...report, run: { ...report.run, seconds: undefined, browser: undefined } }));
  const entry = store.commit({ runId, date, tool, target: target ?? url, pages: pageRecords.map((p) => p.key), findings, digest, delta, reportDigest });
  report.ledger = { seq: entry.seq, hash: entry.hash, prev: entry.prev, findingsDigest: digest, history: store.ledger().map((e) => ({ seq: e.seq, runId: e.runId, date: e.date, findings: e.findings, delta: e.delta, hash: e.hash })), verified: store.verify() };

  const written = [];
  if (formats.includes('json')) { write('report.json', JSON.stringify(report, null, 1)); written.push('report.json'); }
  if (formats.includes('sarif')) { write('report.sarif', JSON.stringify(toSarif(report), null, 1)); written.push('report.sarif'); }
  if (formats.includes('html')) { write('report.html', renderHtml(report, shots)); written.push('report.html'); }
  return { report, written };
}

const scOrder = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

function summarize(findings, delta) {
  const by = {};
  for (const f of findings) {
    for (const c of f.sc.length ? f.sc : ['best-practice']) {
      by[c] ??= { sc: c, fail: 0, review: 0 };
      by[c][f.kind]++;
    }
  }
  const sev = {};
  for (const f of findings) { const k = `${f.kind}:${f.level}`; sev[k] = (sev[k] ?? 0) + 1; }
  const count = (s) => findings.filter((f) => f.delta === s).length;
  return {
    fail: findings.filter((f) => f.kind === 'fail').length,
    review: findings.filter((f) => f.kind === 'review').length,
    components: new Set(findings.map((f) => f.group)).size,
    byCriterion: Object.values(by).sort((a, b) => (a.sc === 'best-practice') - (b.sc === 'best-practice') || (a.sc === 'best-practice' ? 0 : scOrder(a.sc, b.sc))),
    bySeverity: sev,
    delta: { previousRuns: delta.previousRuns, new: count('new'), persisting: count('persisting'), regressed: count('regressed'), fixed: delta.fixed.length, unverified: delta.unverified.length },
  };
}

