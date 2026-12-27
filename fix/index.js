// wrkr fix: detect -> fix -> prove -> hand back.
//   1. measure the repository as it is (copy, build, serve, scan)
//   2. plan fixes from the findings (fix/plan.js, fix/fixers.js)
//   3. apply every automatic fix to a fresh copy, measure again, compare
//      (fix/prove.js); if anything regressed, measure each patch unit alone
//   4. measure the delivered set exactly as delivered
//   5. write fixes.patch (proven only), suggestions.patch (never applied),
//      fixes.json and FIXES.md (the pull-request body)
import '../engine/env.js'; // .env, then .env.local
import { mkdirSync, cpSync, existsSync, rmSync, copyFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';
import { explored } from '../cli/states.js';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { launchOptions, engineBrowser } from '../engine/browser.js';
import { plan } from './plan.js';
import { OUTPUT_MARK } from './source.js';
import { newFiles, ownPlace, readOwn, writeProject } from '../engine/project.js';
import { copyRepo, sourceHash, buildCommand, buildCopy, measure, probeFindings, evaluate, applyEdits, serve, serveDir, openKey } from './prove.js';
import { Agent } from './agent/index.js';
import { MODELS } from './agent/prompts.js';
import { Ledger } from './agent/ledger.js';
import { FixMemory } from './agent/memory.js';
import { providerFrom } from './agent/providers.js';
import { PNG } from 'pngjs';
import { usd } from './agent/pricing.js';
import { testCommand, testSuites, specsFor, runSuites, runTests, newFailures, shoot, visualDiff, visualRegressed } from './agent/gates.js';

// Explored states a fix is re-measured in, per route (see the proof's scope in runFix).
const TARGET_STATES = 2;
// Pages a regressed set is isolated on (a sample of those that regressed).
const ISOLATE_PAGES = 6;
class PastDeadline extends Error {}

export async function runFix(opts) {
  const { repo: repoIn, out: outIn = 'wrkr-fix', paths: pathsIn = ['/'], pages = 10, viewport = { width: 1280, height: 800 }, maxIsolation = 15, apply = false, log = () => {} } = opts;
  const repo = resolve(repoIn);
  const out = resolve(outIn);
  const work = join(out, 'work');
  // Before anything is made or removed: no result goes through a link.
  for (const f of ['work', 'reports/before', OUTPUT_MARK, 'fixes.patch', 'suggestions.patch', 'fixes.json', 'FIXES.md', 'evidence', 'tests', 'visual', 'ledger.json']) ownPlace(process.cwd(), join(out, f));
  if (opts.agent && !opts.agent.memoryFile) ownPlace(repo, '.wrkr/fix-memory.json');
  const unseen = newFiles(repo);
  if (unseen) log(unseen);
  const keep = (file, data) => writeProject(process.cwd(), file, data);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  keep(join(out, OUTPUT_MARK), 'wrkr fix output: not source (wrkr skips this directory when reading the repository)\n');
  afterEvidence.clear();
  // An exploration of the app (engine/state/explore.js states.json): its kept states are measured and proven too.
  const states = typeof opts.states === 'string' ? JSON.parse(readFileSync(opts.states, 'utf8')) : opts.states ?? null;
  const build = opts.build === undefined ? buildCommand(repo) : opts.build || null;
  const t0 = Date.now();
  const runs = [];
  // (`only`: the pages to measure after a fix, when not the whole proof scope: isolation.)
  let longest = 0; // seconds, the longest measurement after a fix so far
  const fits = (n) => !opts.deadline || Date.now() + n * longest * 1000 < opts.deadline;
  const m = async (label, edits, only = null) => {
    if (label !== 'before' && opts.deadline && Date.now() > opts.deadline) throw new PastDeadline();
    const t1 = Date.now();
    const dir = join(work, label);
    const left = copyRepo(repo, dir, build);
    if (label === 'before' && left.length) log(`not in the copy, because git does not have ${left.length > 1 ? `them: ${left[0]} and ${left.length - 1} more` : `it: ${left[0]}`}`);
    if (edits) applyEdits(edits, dir, { join });
    const storeDir = join(work, `${label}-store`);
    if (label !== 'before') cpSync(join(work, 'before-store'), storeDir, { recursive: true });
    const paths = label === 'before' ? pathsIn : only ?? proofPaths;
    log(`measure ${label}${edits ? ` (${new Set(edits.map((e) => e.id)).size} edits)` : ''}${only ? ` on ${only.length} page(s)` : ''}`);
    const r = await measure(dir, { build, serveSubdir: opts.serve, paths, pages: label === 'before' ? pages : paths.length, exact: label !== 'before', outDir: join(out, 'reports', label), storeDir, viewport, log, during: opts.during, states });
    runs.push({ label, pages: r.pages.length, clean: r.pages.filter((p) => p.status === 'ok' && !p.checkErrors.length).length, findings: r.findings.length, seconds: Math.round((Date.now() - t1) / 1000) });
    if (label !== 'before' && !only) longest = Math.max(longest, (Date.now() - t1) / 1000);
    return r;
  };
  // A patched copy that no longer builds is a measurement too: nothing on it
  // checked cleanly, so every fix in it regressed (and is isolated, then
  // rejected), instead of the whole run failing.
  const mPatched = async (label, edits, only) => {
    try { return await m(label, edits, only); } catch (e) {
      if (!/^build failed/.test(e.message)) throw e;
      log(`  ${label}: build failed with the edits applied`);
      runs.push({ label, pages: 0, clean: 0, findings: 0, buildFailed: true });
      return { pages: [], findings: [], buildFailed: e.message.slice(0, 600) };
    }
  };

  // 1. Baseline, plus the facts fixers need from the live app.
  let basePaths, proofPaths;
  let probes = {};
  // opts.reuseBefore: an earlier fix run's output (its reports/before and
  // work/before kept) whose measurement of the unmodified copy is taken
  // instead of measuring again, only when the copy's files are the same
  // (sourceHash) and so is the list of explored states; otherwise measured
  // fresh. Either way the summary says which (summary.baseline).
  const baseline = { reused: false };
  let before = null;
  if (opts.reuseBefore) {
    const prior = resolve(opts.reuseBefore);
    const why = (() => {
      if (!existsSync(join(prior, 'reports', 'before', 'report.json')) || !existsSync(join(prior, 'work', 'before'))) return 'no measurement kept there';
      if (sourceHash(join(prior, 'work', 'before')) !== sourceHash(repo, build)) return 'the repository changed since';
      const was = JSON.parse(readOwn(process.cwd(), join(prior, 'reports', 'before', 'report.json')));
      const ids = (xs) => [...new Set(xs)].sort().join(',');
      const then = ids(was.pages.map((p) => p.state?.id).filter((id) => id && id !== 'initial'));
      const now = states ? ids(explored(states).all.map((s) => s.id)) : '';
      if (then !== now) return `the explored states differ (${then.split(',').filter(Boolean).length} then, ${now.split(',').filter(Boolean).length} now)`;
      return null;
    })();
    if (why) {
      log(`baseline: not reused from ${prior}: ${why}; measuring`);
      Object.assign(baseline, { from: prior, notReused: why });
    } else {
      // The copy as measured then: this repository's files, its build output from then, its delta store.
      const wb = join(work, 'before');
      copyRepo(repo, wb, build);
      const built = serveDir(join(prior, 'work', 'before'), opts.serve);
      if (built !== join(prior, 'work', 'before')) cpSync(built, join(wb, relative(join(prior, 'work', 'before'), built)), { recursive: true });
      cpSync(join(prior, 'work', 'before-store'), join(work, 'before-store'), { recursive: true });
      rmSync(join(out, 'reports', 'before'), { recursive: true, force: true });
      cpSync(join(prior, 'reports', 'before'), join(out, 'reports', 'before'), { recursive: true });
      before = JSON.parse(readOwn(process.cwd(), join(out, 'reports', 'before', 'report.json')));
      runs.push({ label: 'before', pages: before.pages.length, clean: before.pages.filter((p) => p.status === 'ok' && !p.checkErrors.length).length, findings: before.findings.length, reused: prior });
      Object.assign(baseline, { reused: true, from: prior, date: before.run?.date ?? null, sourceHash: sourceHash(repo, build) });
      log(`baseline: reused from ${prior} (${before.run?.date ?? 'date unknown'}): same files, same ${before.pages.filter((p) => p.state?.id !== 'initial').length} explored states`);
    }
  }
  before ??= await m('before', null);
  basePaths = before.pages.filter((p) => p.status === 'ok').map((p) => p.key);
  if (!basePaths.length) throw new Error('no page of the baseline could be checked, so nothing can be proven');
  log(`baseline: ${before.findings.length} findings on ${basePaths.length} pages`);
  {
    const server = await serve(serveDir(join(work, 'before'), opts.serve), true);
    try {
      probes = await probeFindings(before, before.findings, { serverUrl: server.url, states });
    } finally { server.close(); }
  }

  // 2. Plan: the rule-based fixers first, then the agent for what they left.
  const { fixes: detFixes, ctx } = plan(before, repo, { probes });
  let fixes = detFixes;
  let agent = null;
  if (opts.agent) {
    const a = opts.agent;
    const provider = a.provider ?? providerFrom(a);
    agent = new Agent({
      provider, ledger: new Ledger({ cap: a.cap ?? null, byok: a.byok ?? !!provider.byok, byokBatch: a.byokBatch ?? !!a.batch, file: a.ledgerFile ?? join(out, 'ledger.json') }),
      memory: a.memory === false ? null : new FixMemory(a.memoryFile ?? join(repo, '.wrkr', 'fix-memory.json')),
      models: { ...MODELS, ...a.models }, batch: !!a.batch, estimateOnly: !!a.estimateOnly, log,
    });
    const server = await serve(serveDir(join(work, 'before'), opts.serve), true);
    try { fixes = await agent.propose({ report: before, ctx, fixes: detFixes, serverUrl: server.url, reportDir: join(out, 'reports', 'before'), states }); } finally { server.close(); }
    // Estimate only: the grouped tasks and their context packs, priced; no model call, no proof.
    if (a.estimateOnly) {
      if (!opts.keepWork) rmSync(work, { recursive: true, force: true });
      return { schema: 'wrkr-fix-estimate/1', repo, pages: basePaths, findings: before.findings.length, rulesAuto: detFixes.filter((f) => f.mode === 'auto').length, tasks: agent.tasks.map((t) => ({ id: t.id, source: t.source ?? 'agent', findings: t.findings.length, instances: t.instances, packTokens: t.pack ? Math.round(t.pack.text.length / 3.6) : 0, images: t.pack?.images.length ?? 0 })), skipped: agent.skipped, estimate: agent.estimate ?? { cost: 0, tasks: 0 } };
    }
  }
  let auto = fixes.filter((f) => f.mode === 'auto');
  // The proof's scope: every page as loaded and, with explored states, each
  // route's base states (signed out, signed in), then states added greedily
  // (the one holding most fixes not yet measured TARGET_STATES times) until
  // every fix is measured in up to TARGET_STATES of the states its finding is
  // in; not every variant (vue3: ~300 states, 25 min a scan, a footer finding
  // in nearly all of them). A fix is gone only if gone from all of those, and
  // nothing may regress on any of them. Unchanged without states.
  const baseState = new Set(before.pages.filter((p) => / · base$/.test(p.state?.label ?? '')).map((p) => p.key));
  const targeted = new Set();
  {
    const isOk = new Set(basePaths);
    const need = fixes.filter((x) => x.mode === 'auto').map((f) => ({ in: new Set(f.pages.filter((p) => p.includes(' @') && isOk.has(p))), left: 0 }))
      .filter((n) => n.in.size).map((n) => ({ ...n, left: Math.min(TARGET_STATES, n.in.size) }));
    const take = (k) => { targeted.add(k); for (const n of need) if (n.left && n.in.has(k)) n.left--; };
    for (const k of basePaths) if (baseState.has(k)) take(k);
    while (need.some((n) => n.left)) {
      const gain = new Map();
      for (const n of need) if (n.left) for (const k of n.in) if (!targeted.has(k)) gain.set(k, (gain.get(k) ?? 0) + 1);
      if (!gain.size) break;
      take([...gain].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]);
    }
  }
  proofPaths = basePaths.filter((k) => !k.includes(' @') || targeted.has(k) || baseState.has(k));
  if (states) log(`proof scope: ${proofPaths.length} of ${basePaths.length} pages (as loaded ${proofPaths.filter((k) => !k.includes(' @')).length}, base states ${proofPaths.filter((k) => baseState.has(k)).length}, other states holding a fix target ${proofPaths.filter((k) => targeted.has(k) && !baseState.has(k)).length})`);
  log(`plan: ${auto.length} automatic fixes (${auto.filter((f) => f.source === 'agent').length} by the model, ${auto.filter((f) => f.source === 'memory').length} from fix memory) in ${unitsOf(auto).length} patch units, ${fixes.filter((f) => f.mode === 'suggest').length} suggestions, ${fixes.filter((f) => f.mode === 'none').length} not covered`);

  // Gates beyond the re-scan: the repo's tests (when they pass unmodified),
  // and, for model and memory fixes, screenshots of every page.
  const testCmd = opts.test === undefined ? testCommand(repo) : opts.test || null;
  const tests = { command: testCmd, baseline: null, runs: [] };
  // A test script with end-to-end specs runs as its parts: the unit runs
  // whole, and of the specs those a change can reach (gates.js specsFor); the
  // baseline runs them all.
  const suites = opts.test === undefined && testCmd ? testSuites(repo) : null;
  if (suites) tests.suites = { unit: suites.unit, e2e: suites.e2e.script, specs: suites.e2e.specs.length };
  // (Each run's whole output is kept in <out>/tests/<label>.log.)
  const testRun = (dir, units, label) => {
    const log = join(out, 'tests', `${label}.log`);
    if (!suites) return runTests(dir, testCmd, { log });
    if (!units) return runSuites(dir, suites, suites.e2e.specs, { log });
    const files = [...new Set(units.flatMap((u) => u.edits.map((e) => e.rel)))];
    const pages = [...new Set(units.flatMap((u) => u.fixes.flatMap((fx) => fx.pages)))];
    return runSuites(dir, suites, specsFor(repo, suites.e2e.specs, { files, pages: [...new Set(pages.map(route))], allPages: [...new Set(basePaths.map(route))] }).specs, { log });
  };
  const route = (k) => k.split(' @')[0];
  const ran = (t) => (suites ? { specs: t.specs, e2e: t.e2e } : {});
  if (testCmd) {
    log(`tests: ${suites ? `${[...suites.unit, suites.e2e.script].join(', ')} (${suites.e2e.specs.length} specs)` : testCmd} on the unmodified copy`);
    tests.baseline = testRun(join(work, 'before'), null, 'before');
    // (Unreadable on the unmodified copy, a server that did not start: run once more before giving up the gate.)
    if (!tests.baseline.ok && !tests.baseline.failing) {
      log(`  failing tests unreadable (${(tests.baseline.unreadable ?? [tests.baseline.tail.split('\n')[0]]).join('; ').slice(0, 160)}; see tests/before*.log); running the baseline once more`);
      tests.baseline = testRun(join(work, 'before'), null, 'before-again');
    }
    tests.compare = !tests.baseline.ok && !!tests.baseline.failing;
    log(`  ${tests.baseline.ok ? 'pass' : tests.compare ? `FAIL: ${tests.baseline.failing.length} failing tests by name; a fix may not add any` : 'FAIL, failing tests unreadable (not used as a gate)'} in ${tests.baseline.seconds}s${suites ? `; end-to-end: ${tests.baseline.e2e}` : ''}`);
  }
  const visual = { runs: [], enabled: opts.visual ?? !!agent };
  let beforeShots = null;
  const excerptsOn = (units) => {
    const m = {};
    for (const u of units) for (const fx of u.fixes) {
      const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
      for (const o of f.occurrences) (m[o.page] ??= []).push(f.evidence.excerpt);
    }
    return m;
  };
  // Every capture is kept in <out>/visual/ (with the fixed elements' boxes), for re-scoring by hand.
  let shotN = 0;
  const shootBuild = async (label, units) => {
    const server = await serve(serveDir(join(work, label), opts.serve), true);
    let shots;
    try { shots = await shoot(server.url, proofPaths, before.run.viewport, excerptsOn(units), { states }); } finally { server.close(); }
    const dir = join(out, 'visual');
    mkdirSync(dir, { recursive: true });
    const tag = `${label}${label === 'before' ? `-${++shotN}` : ''}`;
    for (const [page, s] of Object.entries(shots)) {
      const slug = page.replace(/[^\w]+/g, '_').replace(/^_|_$/g, '') || 'root';
      keep(join(dir, `${tag}-${slug}.png`), PNG.sync.write(s.png));
      keep(join(dir, `${tag}-${slug}.boxes.json`), JSON.stringify(s.boxes));
    }
    return shots;
  };
  const gate = async (label, units) => {
    const drop = new Map();
    if (testCmd && (tests.baseline?.ok || tests.compare)) {
      // A failing baseline holds when nothing fails that passed there (null: unreadable, so it fails).
      const broke = (r) => { const n = newFailures(tests.baseline, r); return n === null ? ['(failing tests unreadable)'] : n; };
      const t = testRun(join(work, label), units, label);
      tests.runs.push({ label, ok: t.ok, seconds: t.seconds, ...ran(t), newFailures: broke(t) });
      if (broke(t).length) {
        log(`  ${label}: the repository's tests fail; testing each unit alone`);
        for (const [i, u] of units.entries()) {
          const dir = join(work, `${label}-test-${i + 1}`);
          copyRepo(repo, dir, build);
          applyEdits(u.edits, dir, { join });
          const r = testRun(dir, [u], `${label}-test-${i + 1}`);
          tests.runs.push({ label: `${label}-test-${i + 1}`, ok: r.ok, seconds: r.seconds, ...ran(r), newFailures: broke(r) });
          if (broke(r).length) drop.set(u, `the repository's tests fail with it applied (${broke(r).slice(0, 3).join('; ')}): ${r.tail.split('\n').slice(-3).join(' / ').slice(0, 300)}`);
          if (!opts.keepWork) rmSync(dir, { recursive: true, force: true });
        }
        if (!drop.size) {
          // No unit fails alone: run the set once more before blaming it (a flaky run, e.g. an unhandled error that stops the suite early).
          const again = testRun(join(work, label), units, `${label}-again`);
          tests.runs.push({ label: `${label}-again`, ok: again.ok, seconds: again.seconds, ...ran(again), newFailures: broke(again) });
          if (broke(again).length) for (const u of units) drop.set(u, `the repository's tests fail with the delivered set applied (twice), though no fix fails them alone: ${again.tail.split('\n').slice(-3).join(' / ').slice(0, 300)}`);
          else log(`  ${label}: the set passes the tests on a second run (the first was flaky)`);
        }
      }
    }
    const vu = units.filter((u) => !drop.has(u) && u.fixes.some((fx) => fx.source));
    if (visual.enabled && vu.length) {
      if (!beforeShots) beforeShots = [await shootBuild('before', units), await shootBuild('before', units)];
      const d = visualDiff(beforeShots[0], await shootBuild(label, units), beforeShots[1]);
      const bad = visualRegressed(d);
      visual.runs.push({ label, diff: d, regressed: bad.map((b) => b.page) });
      if (bad.length) {
        log(`  ${label}: pixels changed outside the fixed elements on ${bad.map((b) => b.page).join(', ')}; checking each model/memory unit alone`);
        for (const [i, u] of vu.entries()) {
          const vl = `${label}-visual-${i + 1}`;
          copyRepo(repo, join(work, vl), build);
          applyEdits(u.edits, join(work, vl), { join });
          try { buildCopy(join(work, vl), { build, serveSubdir: opts.serve, log }); } catch (e) { drop.set(u, e.message.slice(0, 300)); continue; }
          const du = visualDiff(beforeShots[0], await shootBuild(vl, [u]), beforeShots[1]);
          const bu = visualRegressed(du);
          visual.runs.push({ label: vl, diff: du, regressed: bu.map((b) => b.page) });
          if (bu.length) drop.set(u, `pixels changed outside the fixed element on ${bu.map((b) => `${b.page} (${b.heightChanged ? 'page height changed' : `${b.outsidePct}% of the page`})`).join(', ')}`);
        }
      }
    }
    return drop;
  };

  // 3-4. Prove a set of automatic fixes: all together; if anything
  // regressed, each patch unit alone; then the delivered set as delivered,
  // through the gates.
  let isolationRuns = 0;
  // Isolation of a set that regressed (ev), measured on a sample of the pages
  // that regressed or stopped checking cleanly (ISOLATE_PAGES: each regressed
  // rule's first page, as loaded and base states first): each unit the
  // regressions point at alone first (a fix in the same landmark as a
  // regressed element: the footer's contrast fix for the footer's links), then
  // the others together, halved until each unit that regresses alone is
  // found. If none does, the regression needs two units together: the units in
  // that order are added until the sample regresses (found by halving), and
  // the one that completes it is rejected. Returns the units left for the
  // delivered-set measurement, which covers the whole proof scope again.
  const isolate = async (units, ev, prefix, status) => {
    const rank = (p) => (!p.includes(' @') ? 0 : / · base$/.test(before.pages.find((x) => x.key === p)?.state?.label ?? '') ? 1 : 2);
    const bad = [...new Set([...ev.regressions.map((r) => r.page), ...ev.lost])].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const sample = [];
    const add = (p) => { if (p && !sample.includes(p) && sample.length < ISOLATE_PAGES) sample.push(p); };
    for (const rule of new Set(ev.regressions.map((r) => r.rule))) add(bad.find((p) => ev.regressions.some((r) => r.rule === rule && r.page === p)));
    ev.lost.forEach(add);
    bad.forEach(add);
    const landmark = (loc) => String(loc ?? '').split(' > ')[0];
    const hit = new Set(ev.regressions.flatMap((r) => r.findings.map((g) => landmark(g.locator))));
    const suspects = units.filter((u) => u.fixes.some((fx) => hit.has(landmark(fx.locator))));
    const ordered = [...suspects, ...units.filter((u) => !suspects.includes(u))];
    log(`  ${ev.regressions.length} regression(s)${ev.lost.length ? `, ${ev.lost.length} page(s) no longer checked cleanly` : ''} on ${bad.length} page(s): isolating on ${sample.length} of them, ${suspects.length} suspect unit(s) first`);
    const culprits = new Map(), undecided = new Set();
    const regresses = async (group, label) => {
      const r = await mPatched(label, group.flatMap((u) => u.edits), sample);
      isolationRuns++;
      const e = evaluate(before, r, group.flatMap((u) => u.fixes));
      return { r, e, bad: !!(e.regressions.length || e.lost.length) };
    };
    const search = async (group, label) => {
      if (isolationRuns >= maxIsolation) { group.forEach((u) => undecided.add(u)); return; }
      const m = await regresses(group, label);
      if (!m.bad) return;
      if (group.length === 1) { culprits.set(group[0], { ...m, why: m.r.buildFailed ? `the build failed with it applied: ${m.r.buildFailed.split('\n').filter(Boolean).slice(-3).join(' / ')}` : 'regressed when applied alone' }); return; }
      const half = Math.ceil(group.length / 2);
      await search(group.slice(0, half), `${label}a`);
      await search(group.slice(half), `${label}b`);
    };
    for (const [i, u] of suspects.entries()) await search([u], `${prefix}suspect-${i + 1}`);
    const rest = units.filter((u) => !suspects.includes(u));
    if (rest.length) await search(rest, `${prefix}rest`);
    if (!culprits.size && !undecided.size && suspects.length && ordered.length > 1) {
      // (lo: a prefix known clean, hi: one known to regress: the whole set, from ev.)
      let lo = 1, hi = ordered.length, last = null;
      while (hi - lo > 1 && isolationRuns < maxIsolation) {
        const mid = Math.floor((lo + hi) / 2);
        const m = await regresses(ordered.slice(0, mid), `${prefix}together-${mid}`);
        if (m.bad) { hi = mid; last = m; } else lo = mid;
      }
      if (hi - lo > 1) ordered.slice(lo).forEach((u) => undecided.add(u));
      else {
        const with_ = ordered.slice(0, hi - 1);
        culprits.set(ordered[hi - 1], { e: last?.e ?? ev, r: last?.r ?? {}, why: `regressed together with ${with_.length} other fix unit(s) (${with_.flatMap((u) => u.fixes.map((fx) => fx.locator)).slice(0, 3).join('; ')}), not alone` });
      }
    }
    for (const [u, { e, why }] of culprits) for (const fx of u.fixes) status.set(fx.fingerprint, { status: 'rejected', why, regressions: e.regressions, lost: e.lost });
    for (const u of undecided) for (const fx of u.fixes) status.set(fx.fingerprint, { status: 'not-proven', why: `the set regressed and isolation stopped after ${maxIsolation} measurements` });
    return units.filter((u) => !culprits.has(u) && !undecided.has(u));
  };

  const proveSet = async (set, prefix) => {
    const status = new Map(); // fingerprint -> { status, why }
    const units = unitsOf(set);
    let accepted = [];
    if (!units.length) return { status, accepted };
    const all = await mPatched(`${prefix}after-all`, units.flatMap((u) => u.edits));
    const ev = evaluate(before, all, set);
    if (!ev.regressions.length && !ev.lost.length) {
      accepted = units.filter((u) => u.fixes.some((fx) => ev.gone.has(fx.fingerprint)));
    } else accepted = await isolate(units, ev, prefix, status);
    // The delivered set, measured as delivered. Units that do not hold up
    // (still measured, or failing a gate) are dropped and the rest measured again.
    for (let round = 1; accepted.length && round <= 4; round++) {
      const label = `${prefix}confirm-${round}`;
      const r = await mPatched(label, accepted.flatMap((u) => u.edits));
      const e = evaluate(before, r, accepted.flatMap((u) => u.fixes));
      if (e.regressions.length || e.lost.length) {
        // Units that passed isolation on its sample but regress as delivered:
        // isolated again on what regressed now (a last round claims nothing).
        if (round < 4 && !r.buildFailed && isolationRuns < maxIsolation) { accepted = await isolate(accepted, e, `${prefix}c${round}-`, status); continue; }
        for (const u of accepted) for (const fx of u.fixes) status.set(fx.fingerprint, { status: 'not-proven', why: r.buildFailed ? 'units built alone but the build failed with all of them applied' : 'units passed alone but regressed together', regressions: e.regressions });
        accepted = [];
        break;
      }
      // Only edits that serve a fix measured gone are delivered: a unit whose
      // other fixes are still measured loses their own edits (slot 77: the
      // tagline's ".banner p", which lost to ".home-page .banner p", came along
      // because its token definition served another fix), and is measured again.
      let trimmed = false;
      const ok = [];
      for (const u of accepted) {
        const kept = u.fixes.filter((fx) => e.gone.has(fx.fingerprint));
        if (!kept.length) { trimmed = true; continue; }
        if (kept.length === u.fixes.length) { ok.push(u); continue; }
        const ids = new Set(kept.flatMap((fx) => fx.edits.map((x) => x.id)));
        const edits = u.edits.filter((x) => ids.has(x.id));
        for (const fx of u.fixes) if (!kept.includes(fx)) status.set(fx.fingerprint, { status: 'not-proven', why: 'applied, but the finding was still measured; its own edits are left out of the patch' });
        ok.push(edits.length === u.edits.length ? { ...u, fixes: kept } : { fixes: kept, edits });
        trimmed ||= edits.length !== u.edits.length;
      }
      if (trimmed) { accepted = ok; continue; }
      accepted = ok;
      const dropped = await gate(label, accepted);
      if (dropped.size) {
        for (const [u, why] of dropped) for (const fx of u.fixes) status.set(fx.fingerprint, { status: 'rejected', why });
        accepted = accepted.filter((u) => !dropped.has(u));
        continue;
      }
      for (const u of accepted) for (const fx of u.fixes) status.set(fx.fingerprint, e.gone.has(fx.fingerprint) ? { status: 'proven', run: label, after: r } : { status: 'not-proven', why: 'its edit is in the patch for another finding, but this finding was still measured after it' });
      break;
    }
    if (accepted.length && !accepted.some((u) => u.fixes.some((fx) => status.get(fx.fingerprint)?.status === 'proven'))) accepted = [];
    for (const fx of set) if (!status.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'not-proven', why: 'applied, but the finding was still measured (or its page was not re-checked cleanly)' });
    return { status, accepted };
  };

  // Cheapest first: with model fixes in the set, the rule-based and memory
  // units are proven on their own first, so a run stopped at its deadline
  // still ends with them; then the model's, together with those that held
  // (kept only if those still hold). opts.deadline (ms since the epoch): no
  // measurement starts after it, and a round that would not end by it is not
  // started (the longest measurement so far as the unit); what that leaves
  // is not proven, and says why.
  const proveOrStop = async (set, prefix) => {
    try { return await proveSet(set, prefix); } catch (e) {
      if (!(e instanceof PastDeadline)) throw e;
      log(`  ${prefix || 'set'}: stopped at the deadline`);
      return null;
    }
  };
  const cheap = auto.filter((f) => f.source !== 'agent'), byModel = auto.filter((f) => f.source === 'agent');
  let status = new Map(), accepted = [];
  // The whole set in one round when the deadline leaves room for it (two
  // measurements of the scope, isolation on samples, the gates), estimated
  // from the baseline's time per page; isolation rejects the units that
  // regress, so the cheap fixes stand on their own there too. Otherwise the
  // cheap ones first (slot 74: that took the slot's two measurements, and the
  // model's 78 fixes were never measured).
  const perPage = (before.run?.seconds ?? 0) / Math.max(1, new Set(before.pages.map((p) => p.key)).size) || 8;
  const scanEst = new Set(proofPaths).size * perPage;
  longest ||= scanEst;
  const roundEst = 3 * scanEst + 4 * ISOLATE_PAGES * perPage + (tests.baseline?.seconds ?? 0);
  const together = !opts.deadline || Date.now() + roundEst * 1000 < opts.deadline;
  if (cheap.length && byModel.length && !together) {
    log(`proving the ${cheap.length} rule-based and memory fixes first, then the model's ${byModel.length}`);
    const r1 = await proveOrStop(cheap, 'cheap-');
    if (r1) ({ status, accepted } = r1);
    const held = new Set([...status].filter(([, s]) => s?.status === 'proven').map(([fp]) => fp));
    const set2 = auto.filter((f) => held.has(f.fingerprint) || f.source === 'agent');
    const r2 = fits(3) ? await proveOrStop(set2, '') : null;
    const heldAgain = r2 ? [...held].filter((fp) => r2.status.get(fp)?.status === 'proven').length : 0;
    if (r2 && heldAgain === held.size) {
      for (const fx of set2) status.set(fx.fingerprint, r2.status.get(fx.fingerprint));
      accepted = r2.accepted;
    } else {
      const why = !r2 ? 'deferred: not measured before the deadline (the rule-based and memory fixes went first)' : `the model's fixes, with the others, no longer proved ${held.size - heldAgain} fix(es) that had held: the first round's set is delivered`;
      for (const fx of byModel) status.set(fx.fingerprint, { status: 'not-proven', why, ...(r2?.status.get(fx.fingerprint)?.regressions && { regressions: r2.status.get(fx.fingerprint).regressions }) });
    }
  } else {
    if (opts.deadline) log(`proving all ${auto.length} fixes in one round (estimated ${Math.round(roundEst / 60)} min, ${Math.round((opts.deadline - Date.now()) / 60000)} min to the deadline)`);
    const r = await proveOrStop(auto, '');
    if (r) ({ status, accepted } = r);
  }
  for (const fx of auto) if (!status.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'not-proven', why: 'not measured before the deadline' });

  // 6. One retry for model fixes that failed their proof: escalated, with
  // what the measurement saw; the retried fixes are proven with the ones
  // that held (the delivered set is measured again as a whole).
  // (One retry per task in a run, agent.retry; none that could not end by the deadline.)
  if (agent && !fits(4)) log('retry: skipped, it could not end before the deadline');
  if (agent && fits(4)) {
    const failures = new Map();
    for (const fx of auto) {
      if (fx.source !== 'agent' || status.get(fx.fingerprint)?.status === 'proven' || /deadline/.test(status.get(fx.fingerprint)?.why ?? '')) continue;
      const st = status.get(fx.fingerprint);
      failures.set(fx.task, `${st.why}${st.regressions?.length ? `: ${st.regressions.map((x) => `${x.rule} +${x.excess} on ${x.page}${x.findings?.length ? ` (${x.findings.map((g) => g.locator).slice(0, 2).join('; ')})` : ''}`).join('; ')}` : ''}`);
    }
    for (const t of agent.tasks) if (failures.has(t.id)) { t.status = 'failed'; t.why = `proof: ${failures.get(t.id)}`; }
    const retried = failures.size ? await agent.retry(failures) : [];
    fixes = agent.merge(detFixes);
    auto = fixes.filter((f) => f.mode === 'auto');
    if (retried.length) {
      const held = new Set([...status].filter(([, s]) => s?.status === 'proven').map(([fp]) => fp));
      const ids = new Set(retried.map((t) => t.id));
      const set2 = auto.filter((f) => held.has(f.fingerprint) || ids.has(f.task));
      log(`retry: proving ${retried.length} retried task(s) with the ${held.size} fixes that held`);
      const r2 = await proveOrStop(set2, 'retry-');
      const heldAgain = r2 ? [...held].filter((fp) => r2.status.get(fp)?.status === 'proven').length : -1;
      if (heldAgain < held.size) {
        // The retried fixes cost fixes that had held (or ran into the deadline): keep the first round's delivered set.
        log(r2 ? `retry: the retried fixes did not hold with the others (${heldAgain}/${held.size} re-proven); keeping the first round` : 'retry: stopped at the deadline; keeping the first round');
        for (const t of retried) for (const f of t.findings) status.set(f.fingerprint, { status: 'not-proven', why: r2 ? 'retried, but the set with it no longer proved the fixes that had held' : 'retried, but not measured before the deadline' });
      } else {
        for (const fx of set2) status.set(fx.fingerprint, r2.status.get(fx.fingerprint));
        accepted = r2.accepted;
      }
      for (const t of retried) if (!t.findings.some((f) => status.get(f.fingerprint)?.status === 'proven')) { t.status = 'failed'; t.why = `retry: ${status.get(t.findings[0].fingerprint)?.why}`; }
    }
    // Fixes of tasks that failed and were not retried are out of the merged list: keep their round-1 verdict.
    for (const fx of auto) if (!status.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'not-proven', why: 'not measured' });
  }
  if (agent) agent.learn(new Set([...status].filter(([, s]) => s?.status === 'proven').map(([fp]) => fp)));

  // 5. Deliver. Proven alt text the model was not confident about goes to
  // suggestions (with its proof), not into the patch.
  for (const fx of auto) if (fx.review && status.get(fx.fingerprint)?.status === 'proven') status.set(fx.fingerprint, { ...status.get(fx.fingerprint), status: 'proven-review' });
  const proven = auto.filter((fx) => status.get(fx.fingerprint)?.status === 'proven');
  const delivered = accepted.filter((u) => !u.fixes.some((fx) => fx.review));
  const provenEdits = dedupe(delivered.flatMap((u) => u.edits));
  const patch = diffOf(repo, provenEdits, join(work, 'diff-proven'));
  const reviewEdits = accepted.filter((u) => u.fixes.some((fx) => fx.review)).flatMap((u) => u.edits);
  const suggestEdits = [...reviewEdits, ...fixes.filter((f) => f.mode === 'suggest' && f.edits?.length).flatMap((f) => f.edits.map((e) => ({ ...e, fixes: [f.fingerprint] })))];
  const suggestions = diffOf(repo, dedupe(suggestEdits.filter((e) => !overlapsAny(e, provenEdits))), join(work, 'diff-suggest'));
  keep(join(out, 'fixes.patch'), patch);
  keep(join(out, 'suggestions.patch'), suggestions);

  // Before/after evidence for proven fixes.
  const evidenceDir = join(out, 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  if (proven.length) await afterShots(join(work, status.get(proven[0].fingerprint).run), opts.serve, before, proven, evidenceDir, states);
  for (const fx of proven) {
    const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
    const shot = f.evidence.screenshot && join(out, 'reports', 'before', f.evidence.screenshot);
    if (shot && existsSync(shot)) copyFileSync(shot, ownPlace(process.cwd(), join(evidenceDir, `${fx.fingerprint}-before.jpg`)));
  }

  const records = fixes.map((fx) => {
    const st = fx.mode === 'auto' ? status.get(fx.fingerprint) : null;
    const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
    return {
      fingerprint: fx.fingerprint, rule: fx.rule, kind: f.kind, sc: f.sc, family: fx.family, locator: fx.locator, pages: fx.pages,
      by: fx.mode === 'auto' ? fx.source ?? 'rules' : null,
      status: fx.mode === 'auto' ? st.status : fx.mode === 'suggest' ? 'suggested' : 'not-covered',
      ...(st && !st.status.startsWith('proven') ? { why: st.why, ...(st.regressions?.length ? { regressions: st.regressions } : {}) } : {}),
      ...(fx.agent ? { agent: fx.agent } : {}), ...(fx.task ? { task: fx.task } : {}),
      at: fx.at ?? null,
      mapping: fx.mapping ? { status: fx.mapping.status, ...(fx.mapping.status !== 'mapped' ? { reason: fx.mapping.reason, candidates: fx.mapping.candidates } : {}) } : fx.at ? { status: 'mapped' } : null,
      change: fx.change ?? fx.suggestedChange ?? null, basis: fx.basis ?? null, advice: fx.advice ?? null,
      edits: (fx.edits ?? []).map((e) => e.id ?? null).filter(Boolean),
      evidence: st?.status === 'proven' ? {
        before: { page: f.evidence.page, excerpt: f.evidence.excerpt, details: f.occurrences[0]?.details ?? [], screenshot: existsSync(join(evidenceDir, `${fx.fingerprint}-before.jpg`)) ? `evidence/${fx.fingerprint}-before.jpg` : null },
        after: { measured: `not found by the same checks on ${fx.pages.join(', ')} (checked cleanly)`, ...(afterEvidence.get(fx.fingerprint) ?? {}) },
      } : undefined,
    };
  });
  // Findings no fix targeted that the delivered set made go away too (a
  // heading level fixed for heading-order also ends heading-level-skipped).
  // Counted apart, never as proven fixes.
  if (proven.length) {
    const ev = evaluate(before, status.get(proven[0].fingerprint).after, fixes.filter((f) => f.mode !== 'auto'));
    for (const r of records) if (ev.gone.has(r.fingerprint) && (r.status === 'suggested' || r.status === 'not-covered')) r.goneWithPatch = true;
  }
  const count = (s) => records.filter((r) => r.status === s).length;
  const statusOf = (fp) => records.find((r) => r.fingerprint === fp)?.status;
  const provenBy = (by) => records.filter((r) => r.status === 'proven' && r.by === by).length;
  const summary = {
    findings: records.length,
    // (Source edits: the places fixes.patch changes, its hunks; one often resolves the same finding on many pages and states.)
    sourceEdits: (patch.match(/^@@/gm) ?? []).length, sourceFiles: new Set(provenEdits.map((e) => e.rel)).size,
    auto: auto.length, proven: count('proven'), provenReview: count('proven-review'), notProven: count('not-proven'), rejected: count('rejected'), suggested: count('suggested'), notCovered: count('not-covered'),
    provenBy: { rules: provenBy('rules'), agent: provenBy('agent'), memory: provenBy('memory') },
    // Findings on a page as loaded vs only in explored states, and what became
    // of their automatic fixes: proven, not proven (still measured, regressed,
    // or failing a gate), unreadable (their pages were not checked cleanly
    // after, so the fix was not measured either way) or deferred (not
    // measured: the run's deadline came first).
    byScope: Object.fromEntries(['initial', 'explored'].map((sc) => {
      const rs = records.filter((r) => (r.pages.some((p) => !p.includes(' @')) ? 'initial' : 'explored') === sc);
      const a = rs.filter((r) => r.by);
      const proven = a.filter((r) => r.status.startsWith('proven'));
      const deferred = a.filter((r) => !r.status.startsWith('proven') && /deadline/.test(r.why ?? ''));
      const unreadable = a.filter((r) => !r.status.startsWith('proven') && !deferred.includes(r) && /checked cleanly|not measured/.test(r.why ?? ''));
      return [sc, { findings: rs.length, auto: a.length, proven: proven.length, notProven: a.length - proven.length - unreadable.length - deferred.length, unreadable: unreadable.length, deferred: deferred.length }];
    })),
    goneWithPatch: records.filter((r) => r.goneWithPatch).length,
    mapped: records.filter((r) => r.mapping?.status === 'mapped').length,
    ambiguous: records.filter((r) => r.mapping?.status === 'ambiguous').length,
    regressionsDelivered: 0,
    baseline, measurements: runs, isolationRuns,
    // (Which browser our scans launched, and how it was had: engine/browser.js.)
    browser: engineBrowser(),
    tests: testCmd ? { command: testCmd, ...(tests.suites && { suites: tests.suites, e2e: suites.e2eOff ?? 'run', ...(suites.e2eBrowser?.ok && { e2eBrowser: (({ launch, ok, ...rec }) => rec)(suites.e2eBrowser) }) }), baseline: tests.baseline && { ok: tests.baseline.ok, seconds: tests.baseline.seconds, ...(tests.baseline.e2e && { e2e: tests.baseline.e2e }), ...(tests.baseline.passed && { passed: tests.baseline.passed }), ...(tests.baseline.failing?.length && { failing: tests.baseline.failing }), ...(tests.baseline.ok ? {} : { tail: tests.baseline.tail }) }, runs: tests.runs } : null,
    visual: visual.enabled ? visual.runs.map((v) => ({ label: v.label, regressed: v.regressed, pages: Object.fromEntries(Object.entries(v.diff).map(([k, d]) => [k, d.unstable ? 'unstable' : d.error ?? `${d.outsidePct}% outside${d.heightChanged ? ', height changed' : ''}`])) })) : null,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
  if (agent) {
    summary.agent = agent.summary(statusOf);
    const n = summary.provenBy.agent + summary.provenBy.memory;
    const s = summary.agent.ledger;
    summary.agent.perFixed = { findings: n, cost: n ? s.cost / n : null, price: n ? s.price / n : null };
  }
  const result = { schema: 'wrkr-fix/1', repo, patchRoot: patchRoot(repo), build, pages: basePaths, ...(states && { proofPages: proofPaths }), ...(typeof opts.states === 'string' && { states: resolve(opts.states) }), summary, fixes: records };
  keep(join(out, 'fixes.json'), JSON.stringify(result, null, 1));
  keep(join(out, 'FIXES.md'), markdown(result, before));
  if (apply && provenEdits.length) applyEdits(provenEdits, repo, { join });
  if (!opts.keepWork) rmSync(work, { recursive: true, force: true });
  return result;
}

const afterEvidence = new Map();

// Patch units: automatic fixes that share an edit stand or fall together.
function unitsOf(auto) {
  const units = [];
  for (const fx of auto) {
    const ids = new Set(fx.edits.map((e) => e.id));
    const hit = units.filter((u) => u.edits.some((e) => ids.has(e.id)));
    const u = { fixes: [fx, ...hit.flatMap((h) => h.fixes)], edits: dedupe([...fx.edits, ...hit.flatMap((h) => h.edits)]) };
    for (const h of hit) units.splice(units.indexOf(h), 1);
    units.push(u);
  }
  return units;
}

const dedupe = (edits) => [...new Map(edits.map((e) => [`${e.rel}:${e.start}:${e.end}:${e.text}`, e])).values()];
const overlapsAny = (e, list) => list.some((x) => x.rel === e.rel && e.start <= x.end && x.start <= e.end);

// A unified diff (git format, apply with `git apply`) of edits against the repository.
function diffOf(repo, edits, dir) {
  if (!edits.length) return '';
  rmSync(dir, { recursive: true, force: true });
  const rels = [...new Set(edits.map((e) => e.rel))];
  for (const side of ['a', 'b']) for (const rel of rels) { mkdirSync(dirname(join(dir, side, rel)), { recursive: true }); copyFileSync(join(repo, rel), join(dir, side, rel)); }
  applyEdits(edits, join(dir, 'b'), { join });
  let diff;
  try {
    diff = execFileSync('git', ['-c', 'core.longpaths=true', 'diff', '--no-index', '--no-prefix', '--no-color', 'a', 'b'], { cwd: dir, encoding: 'utf8' });
  } catch (e) {
    if (e.status !== 1) throw e;
    diff = e.stdout; // differences found
  }
  // Git on Windows reports unreadable (over-long) paths but still exits 0 with no diff.
  if (!diff.trim()) throw new Error(`no diff for ${edits.length} edits in ${dir}`);
  // Paths relative to the git repository's top level, where `git apply`
  // must run (from a subdirectory it silently skips paths outside it).
  const prefix = patchRoot(repo);
  return prefix ? diff.replace(/^(diff --git a\/|--- a\/|\+\+\+ b\/)(\S+)( b\/)?/gm, (m, head, path, mid) => `${head}${prefix}${path}${mid ?? ''}`).replace(/^(diff --git a\/\S+ b\/)/gm, (m) => m.replace(/ b\//, ` b/${prefix}`)) : diff;
}

// The repository's path below its git top level ('' when it is the top level or not in git).
export function patchRoot(repo) {
  try { return execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

// After a fix: the same element in the delivered build, its markup and a
// screenshot with the element outlined (best effort: the fix may have
// changed the attributes it is matched by, which are then ignored).
async function afterShots(dir, serveSubdir, before, proven, evidenceDir, states) {
  const server = await serve(serveDir(dir, serveSubdir), true);
  const browser = await chromium.launch(launchOptions());
  let opened = null;
  try {
    for (const fx of proven) {
      const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
      if (f.tag === 'html') { afterEvidence.set(fx.fingerprint, {}); continue; }
      try {
        await opened?.close();
        opened = await openKey(browser, server.url, f.evidence.page, { viewport: before.run.viewport, states });
        const { page } = opened;
        const changed = (fx.change?.match(/[\w-]+(?==")/g) ?? []).concat(['style', 'id', 'for']);
        const found = await page.evaluate(([excerpt, changed]) => {
          const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim();
          const openOf = (h) => h.slice(0, h.indexOf('>') + 1);
          const strip = (open) => changed.reduce((s, a) => s.replace(new RegExp(`\\s${a}="[^"]*"`, 'g'), ''), open);
          const want = strip(openOf(excerpt));
          const tag = /^<([\w-]+)/.exec(want)?.[1];
          const el = [...document.getElementsByTagName(tag ?? 'x')].find((e) => strip(openOf(clean(e.outerHTML))) === want);
          if (!el) return null;
          const markup = clean(el.outerHTML).slice(0, 400);
          el.scrollIntoView({ block: 'center' });
          const cs = getComputedStyle(el);
          const color = cs.color;
          el.style.outline = '3px solid #0a7d32';
          const r = el.getBoundingClientRect();
          return { excerpt: markup, color, rect: { x: r.left, y: r.top, width: r.width, height: r.height }, minSize: `${Math.round(r.width)}×${Math.round(r.height)} px` };
        }, [f.evidence.excerpt, changed]);
        if (!found) { afterEvidence.set(fx.fingerprint, { note: 'element not matched in the fixed build for a screenshot' }); continue; }
        const pad = 48, vp = before.run.viewport;
        const clip = { x: Math.max(0, found.rect.x - pad), y: Math.max(0, found.rect.y - pad) };
        clip.width = Math.min(vp.width - clip.x, found.rect.width + 2 * pad);
        clip.height = Math.min(vp.height - clip.y, found.rect.height + 2 * pad);
        if (clip.width > 2 && clip.height > 2) await page.screenshot({ path: ownPlace(process.cwd(), join(evidenceDir, `${fx.fingerprint}-after.jpg`)), clip, type: 'jpeg', quality: 70 });
        afterEvidence.set(fx.fingerprint, { excerpt: found.excerpt, size: found.minSize, color: found.color, screenshot: existsSync(join(evidenceDir, `${fx.fingerprint}-after.jpg`)) ? `evidence/${fx.fingerprint}-after.jpg` : null });
      } catch (e) {
        afterEvidence.set(fx.fingerprint, { note: `no after screenshot: ${e.message.split('\n')[0]}` });
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
}

// The pull-request body / local review summary.
// FIXES.md lists one entry per source line and rule (the same finding in many
// explored states, or on many pages, is one fix), with a count; quoted
// context (a heading, a name) is cut at SHORT characters.
const SHORT = 60;
const short = (t) => String(t ?? '').replace(/"([^"]*)"/g, (m, q) => `"${q.length > SHORT ? `${q.slice(0, SHORT - 1)}…` : q}"`);
const pagesText = (ps) => {
  const u = [...new Set(ps)];
  const loaded = u.filter((p) => !p.includes(' @')), states = u.length - loaded.length;
  return [loaded.length ? `${loaded.slice(0, 5).join(', ')}${loaded.length > 5 ? ` and ${loaded.length - 5} more page(s)` : ''}` : '', states ? `${states} explored state(s)` : ''].filter(Boolean).join(' and ');
};
const grouped = (list) => {
  const m = new Map();
  for (const f of list) {
    const k = `${f.rule}\0${f.at ? `${f.at.rel}:${f.at.line}` : f.locator}\0${f.status}\0${f.change ?? ''}`;
    m.set(k, [...(m.get(k) ?? []), f]);
  }
  return [...m.values()];
};
const countOf = (g) => (g.length > 1 ? ` (${g.length} findings)` : '');

export function markdown(r, before) {
  const s = r.summary;
  const L = [];
  L.push('# wrkr fixes', '');
  if (s.sourceEdits != null) L.push(`**${s.sourceEdits} source edit${s.sourceEdits === 1 ? '' : 's'}** in ${s.sourceFiles} file${s.sourceFiles === 1 ? '' : 's'} (fixes.patch) **resolve ${s.proven} findings**: one edit often resolves the same finding on many pages and states, so the findings count is not a count of fixes.`, '');
  L.push(`${s.proven} of ${s.findings} findings resolved and **re-measured**: the same checks ran on the patched build and the finding was gone, with no new or extra finding on any page checked (${s.measurements.length} measurements${s.isolationRuns ? `, ${s.isolationRuns} of them isolating single fixes` : ''}). ${s.suggested} more are suggestions for a person. This is a set of measured fixes, not a statement of conformance.`, '');
  L.push('| | count |', '|---|---|');
  L.push(`| proven fixes (in this patch) | ${s.proven} |`, `| applied but not proven (left out) | ${s.notProven + s.rejected} |`, `| suggestions (not applied) | ${s.suggested} |`, `| no fixer for the rule | ${s.notCovered} |`, '');
  if (s.baseline?.reused) L.push(`The measurement before any fix is reused from an earlier run (${s.baseline.from}, measured ${s.baseline.date ?? 'at an unknown time'}): the repository's files and the explored states were checked to be the same. The measurements after the fixes are this run's.`, '');
  else if (s.baseline?.notReused) L.push(`The earlier measurement before any fix (${s.baseline.from}) was not reused: ${s.baseline.notReused}. Measured again in this run.`, '');
  if (s.byScope?.explored.findings) L.push('| findings | count | automatic | proven | not proven | unreadable |', '|---|---|---|---|---|---|', ...['initial', 'explored'].map((k) => { const b = s.byScope[k]; return `| ${k === 'initial' ? 'on a page as loaded' : 'only in explored states'} | ${b.findings} | ${b.auto} | ${b.proven} | ${b.notProven} | ${b.unreadable} |`; }), '');
  const proven = r.fixes.filter((f) => f.status === 'proven');
  if (proven.length) {
    L.push('## Proven fixes', '');
    for (const g of grouped(proven)) {
      const f = g[0];
      L.push(`### ${f.rule} · ${short(f.locator)}${countOf(g)}`, '');
      L.push(`- ${g.length > 1 ? `findings ${g.slice(0, 3).map((x) => `\`${x.fingerprint}\``).join(', ')}${g.length > 3 ? ', …' : ''}` : `finding \`${f.fingerprint}\``} on ${pagesText(g.flatMap((x) => x.pages))} (${f.sc.length ? `WCAG ${f.sc.join(', ')}` : 'best practice'})`);
      if (f.at) L.push(`- source: \`${f.at.rel}:${f.at.line}\``);
      L.push(`- change: \`${f.change}\``, `- ${f.by === 'rules' ? 'why this value' : f.by === 'memory' ? 'from fix memory' : 'written by the model'}: ${f.basis}`);
      L.push(`- before: \`${f.evidence.before.excerpt.slice(0, 200)}\`${f.evidence.before.screenshot ? ` (screenshot ${f.evidence.before.screenshot})` : ''}`);
      L.push(`- after: ${f.evidence.after.measured}${f.evidence.after.excerpt ? `; now \`${f.evidence.after.excerpt.slice(0, 200)}\`` : ''}${f.evidence.after.screenshot ? ` (screenshot ${f.evidence.after.screenshot})` : ''}`, '');
    }
  }
  const sug = r.fixes.filter((f) => f.status === 'suggested');
  if (sug.length) {
    L.push('## Suggestions (need a person; not applied)', '');
    for (const f of grouped(sug).map((g) => ({ ...g[0], n: countOf(g), on: pagesText(g.flatMap((x) => x.pages)) }))) L.push(`- **${f.rule}** · ${short(f.locator)}${f.n} on ${f.on}${f.at ? ` · \`${f.at.rel}:${f.at.line}\`` : ''}: ${f.advice}${f.change ? ` Proposed: \`${f.change}\` (in suggestions.patch).` : ''}${f.agent ? ` Fix agent: ${f.agent.status}${f.agent.why ? ` (${String(f.agent.why).slice(0, 200)})` : ''}.` : ''}`);
    L.push('');
  }
  const review = r.fixes.filter((f) => f.status === 'proven-review');
  if (review.length) {
    L.push('## Proven, but the wording needs review (in suggestions.patch)', '');
    for (const f of grouped(review).map((g) => ({ ...g[0], n: countOf(g) }))) L.push(`- **${f.rule}** · ${short(f.locator)}${f.n}${f.at ? ` · \`${f.at.rel}:${f.at.line}\`` : ''}: \`${f.change}\`. ${f.advice}`);
    L.push('');
  }
  const left = r.fixes.filter((f) => f.status === 'not-proven' || f.status === 'rejected');
  if (left.length) {
    L.push('## Generated but not proven (left out of the patch)', '');
    for (const f of grouped(left).map((g) => ({ ...g[0], n: countOf(g), on: pagesText(g.flatMap((x) => x.pages)) }))) L.push(`- **${f.rule}** · ${short(f.locator)}${f.n} on ${f.on}${f.at ? ` · \`${f.at.rel}:${f.at.line}\`` : ''}: \`${String(f.change).slice(0, 160)}\` — ${short(f.why)}${f.regressions?.length ? ` (${f.regressions.slice(0, 3).map((x) => `${x.rule} +${x.excess} on ${x.page}`).join('; ')}${f.regressions.length > 3 ? `; ${f.regressions.length - 3} more` : ''})` : ''}`);
    L.push('');
  }
  if (s.tests) {
    const failingBase = s.tests.runs.some((x) => x.newFailures) && !s.tests.baseline?.ok;
    L.push(`Repository tests (\`${s.tests.suites ? [...s.tests.suites.unit, s.tests.suites.e2e].join(', ') : s.tests.command}\`): ${s.tests.baseline?.ok ? `passed unmodified and were a gate (${s.tests.runs.filter((x) => !x.ok).length} failing run(s) of ${s.tests.runs.length})` : failingBase ? 'failed on the unmodified copy; a gate by name (no test may fail that passed there)' : 'failed on the unmodified copy with failures that could not be read, so they were not a gate'}.${s.tests.e2e && s.tests.e2e !== 'run' ? ` End-to-end tests: ${s.tests.e2e}.` : ''}${s.tests.e2eBrowser ? ` They ran on ${s.tests.e2eBrowser.label}${s.tests.e2eBrowser.how === 'reused' ? '' : ' (not the build their playwright was made for: results can differ)'}, launched through a wrapper config extending the repository's (the app under test unchanged).` : ''}`, '');
  if (s.browser) L.push(`Scans ran on ${s.browser.label}.`, '');
  }
  else L.push('Repository tests: none found (no `test` script), not run.', '');
  if (s.agent) {
    const a = s.agent, g = a.ledger;
    L.push('## Fix agent', '');
    L.push(`${a.tasks.length} tasks (one per source line and rule); ${a.memory?.hits ?? 0} fixed from fix memory at no model cost. Proven: ${s.provenBy.agent} findings by the model, ${s.provenBy.memory} from memory, ${s.provenBy.rules} by the rule-based fixers.`, '');
    L.push('| | |', '|---|---|');
    L.push(`| model calls | ${g.calls}${g.fellBack ? ` (${g.fellBack} on the backup provider)` : ''}${g.simulated ? ' (simulated: mock provider)' : ''} |`);
    L.push(`| tokens | ${g.tokens.input} input, ${g.tokens.cacheWrite} cache write, ${g.tokens.cacheRead} cache read, ${g.tokens.output} output |`);
    L.push(`| estimate before the run | ${usd(a.estimate?.cost)} |`, `| provider cost | ${usd(g.cost)} |`, `| price (${g.paidBy}) | ${usd(g.price)} |`, `| margin | ${usd(g.margin)} |`);
    L.push(`| cost per fixed finding | ${usd(a.perFixed.cost)} |`, '');
    for (const [m, b] of Object.entries(g.byModel)) L.push(`- ${m}: ${b.calls} calls, ${usd(b.cost)}`);
    L.push('');
  }
  L.push(`Measured on ${pagesText(r.pages)}. Pages, states and checks not run here are not covered by this proof.`);
  return `${L.join('\n')}\n`;
}
