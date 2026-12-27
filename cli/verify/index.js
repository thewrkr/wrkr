// Test & verify on this computer: run the app before and after the change, drive the screens the
// change touches the way a person would, and report each flow that broke, with a test that
// reproduces it.
//
//   1. the change      git: the base (--base, else the default branch), the changed files, the diff
//   2. the apps        head: --url, or --start in this folder; base: --base-url, or --start in a git
//                      worktree of the base (its dependencies linked when unchanged); free ports
//   3. sign-in         a configured sign-in form is filled on each side (cookies kept per side)
//   4. the screens     changed files → routes (file-based routing, importers), the app's own links,
//                      and the AI plan (which also writes flows as steps)
//   5. the flows       the engine's discovered tasks (engine/flows: forms, controls, links) and the AI's
//                      flows run on base and head; a flow that worked on base and not on head, or a
//                      screen that throws or fails only on head, is a difference
//   6. the verdict     the AI judges each difference (broken / intended / unsure) with the diff;
//                      with no AI, errors on head are broken and other differences need a look
//   7. the report      findings (check verify) with a repro test each (.wrkr/verify)
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changes, checkoutBase } from './git.js';
import { startApp, reachable } from './apps.js';
import { touchedRoutes, matches } from './routes.js';
import { side, load, signIn, runTask, runSteps, taskSteps } from './drive.js';
import { plan as aiPlan, judge as aiJudge, spentBy } from './ai.js';
import { writeRepro } from './repro.js';
import { newProblems } from './own-address.js';
import { projectEnv } from '../../engine/project.js';
import { Outside } from './outside.js';
import { explore, differences as walkDifferences, cached, actionSteps, severityOf } from './walk.js';
import { detectSurfaces, surfacesSummary } from './surfaces.js';
import { verifyCliSurfaces } from './drivers/run-cli.js';
import { verifyLibrarySurfaces } from './drivers/run-library.js';
import { verifyGuiSurfaces } from './drivers/run-gui.js';

const ORDER = { form: 0, show: 1, hide: 2, route: 3, window: 4, hover: 5 };
const short = (s, n = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const idOf = (...parts) => createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 12);
const hasProblems = (p) => !!(p?.thrown?.length || p?.failed?.length);

// Words one side showed and the other did not (what a flow ended at), for the judge and the report.
function textDiff(a = '', b = '') {
  const wa = a.split(/\s+/), wb = b.split(/\s+/);
  const sa = new Set(wa), sb = new Set(wb);
  return { onlyBase: [...new Set(wa.filter((w) => w && !sb.has(w)))].slice(0, 20), onlyHead: [...new Set(wb.filter((w) => w && !sa.has(w)))].slice(0, 20) };
}

function outcome(r) {
  if (!r) return 'not run';
  const parts = [r.ok ? 'worked' : r.failedAt === undefined && !r.error ? 'did not end as it did on the base' : `failed${r.failedAt !== undefined ? ` at step ${r.failedAt + 1} (${r.step?.do} ${short(r.step?.text ?? r.step?.label ?? r.step?.path ?? '', 60)})` : ''}${r.error ? `: ${short(r.error, 140)}` : ''}`];
  if (r.after?.path) parts.push(`ended at ${r.after.path}`);
  if (r.shown?.length) parts.push(`showed "${r.shown.slice(0, 3).map((s) => short(s, 60)).join('", "')}"`);
  if (r.problems?.thrown?.length) parts.push(`threw: ${short(r.problems.thrown.slice(0, 2).join('; '), 200)}`);
  if (r.problems?.failed?.length) parts.push(`requests failed: ${short(r.problems.failed.slice(0, 3).join('; '), 200)}`);
  return parts.join('; ');
}

const stepsText = (steps) => steps.map((s) => [s.do, s.path ?? s.text ?? s.label ?? s.key ?? '', s.value !== undefined ? `= ${s.value}` : ''].filter(Boolean).join(' ')).join(' → ');

/**
 * opts: { root, base?, url?, baseUrl?, start?, goal?, login?: { path, user, password }, provider?, aiLabel?,
 *         log?, maxRoutes?, maxTasks?, launch?: () => Promise<Browser>, install?: (cmd, dir) => any }
 * Returns the raw result: { target, findings, flows, screens, notes, ai, cost, compared }.
 */
export async function verifyLocal(opts) {
  const { root, goal = null, login = null, provider = null, log = () => {}, maxRoutes = 5, maxTasks = 10 } = opts;
  const t0 = Date.now();
  const change = changes(root, opts.base);
  log(`verify: ${change.files.length} changed file${change.files.length === 1 ? '' : 's'} against ${change.base} (${change.mergeBase.slice(0, 8)})`);
  const notes = [];
  // Multi-surface (MULTI-SURFACE-DESIGN): name every entry point this repo exposes, so breadth is
  // honest — a monorepo's CLI/GUI/library surfaces are visible even while web/api are driven here.
  let surfaces = [];
  try { surfaces = detectSurfaces(root); } catch { /* detection never blocks verify */ }
  if (surfaces.length > 1) notes.push(surfacesSummary(surfaces, ['web', 'api', 'cli', 'library', 'gui']));
  if (!change.files.length) return { target: { base: change.base }, findings: [], flows: [], screens: [], notes: [`nothing changed against ${change.base}`], compared: false, skipped: `nothing changed against ${change.base}` };
  // Phase 2 — drive each CLI surface the change touches on base and head. Diff-guided: a web/api-only
  // repo has no touched CLI surface, so this is a no-op and the paths below are untouched. Additive.
  let cli = { findings: [], notes: [] };
  try { cli = await verifyCliSurfaces({ root, change, surfaces, log }); } catch (e) { cli = { findings: [], notes: [`CLI surface check skipped: ${e.message}`] }; }
  notes.push(...cli.notes);
  // Phase 2c — run each touched library's own test suite on base and head (bruno-js-style
  // behavioural regressions). Diff-guided and additive, like the CLI pass above.
  let lib = { findings: [], notes: [] };
  try { lib = await verifyLibrarySurfaces({ root, change, surfaces, log }); } catch (e) { lib = { findings: [], notes: [`library check skipped: ${e.message}`] }; }
  notes.push(...lib.notes);
  // Phase 2b — drive each touched desktop-GUI surface (Electron now, any framework with a
  // launcher) on base and head. Diff-guided and additive, like the CLI and library passes.
  let gui = { findings: [], notes: [] };
  try { gui = await verifyGuiSurfaces({ root, change, surfaces, log }); } catch (e) { gui = { findings: [], notes: [`GUI surface check skipped: ${e.message}`] }; }
  notes.push(...gui.notes);
  const surfaceFindings = [...cli.findings, ...lib.findings, ...gui.findings];
  // ---- a world when Docker answers (world.js); otherwise the screen diff below, saying why ----
  if (opts.world !== false) {
    const { worldAvailability, verifyInWorld } = await import('./world.js');
    const availability = opts.worldAvailability ?? worldAvailability(root);
    if (availability.ok) {
      const w = await verifyInWorld({ root, change, goal, provider, availability, log, authored: opts.worldAuthored ?? (process.env.WRKR_VERIFY_WORLD_PLAN ? JSON.parse(readFileSync(process.env.WRKR_VERIFY_WORLD_PLAN, 'utf8')) : null),
        ...(opts.worldRun ? { run: opts.worldRun } : {}), ...(opts.worldRunner ? { runner: opts.worldRunner } : {}) });
      // fold in CLI + library + GUI surface findings (the world drives the http service; these are separate surfaces)
      const extraNotes = [...cli.notes, ...lib.notes, ...gui.notes];
      return surfaceFindings.length || extraNotes.length ? { ...w, findings: [...surfaceFindings, ...(w.findings || [])], notes: [...(w.notes || []), ...extraNotes] } : w;
    }
    notes.push(`Ran the screen diff, not a world: ${availability.why}.`);
  }
  const cleanups = [];
  const flows = [];
  const differences = [];
  // (A difference belongs to the flow just recorded.)
  const addDiff = (d) => { differences.push(d); flows.at(-1).id = d.id; };
  try {
    // ---- the apps ----
    let headUrl, baseUrl = opts.baseUrl ?? null;
    if (opts.url) {
      if (!(await reachable(opts.url))) throw new Error(`nothing answers at ${opts.url}: start your app, or give --start "npm run dev" and the wrkr starts it`);
      headUrl = opts.url;
    } else if (opts.start) {
      const h = await startApp({ cmd: opts.start, cwd: root, name: 'head', log });
      cleanups.push(h.stop);
      headUrl = h.url;
    } else throw new Error('no app to verify: give --start "npm run dev" (the wrkr runs base and head) or --url http://localhost:3000');
    if (!baseUrl && opts.start) {
      const dir = join(tmpdir(), `wrkr-verify-base-${change.mergeBase.slice(0, 8)}-${randomBytes(3).toString('hex')}`);
      const install = opts.install ?? ((cmd, cwd) => spawnSync(cmd, { cwd, shell: true, env: projectEnv(), stdio: 'ignore', windowsHide: true, timeout: 15 * 60_000 }).status);
      const co = checkoutBase(root, change.mergeBase, dir, { install, log });
      cleanups.push(co.remove);
      const b = await startApp({ cmd: opts.start, cwd: dir, name: 'base', log });
      cleanups.push(b.stop);
      baseUrl = b.url;
    } else if (baseUrl) {
      if (!(await reachable(baseUrl))) throw new Error(`nothing answers at ${baseUrl} (the base)`);
    } else notes.push('Only the change was run (no base to compare with): give --start and the wrkr runs the base too, or --base-url.');

    // ---- the browser, signed in where a sign-in is configured ----
    const browser = await (opts.launch ?? defaultLaunch)();
    cleanups.push(() => browser.close().catch(() => {}));
    const states = {};
    let signInBroke = null;
    if (login) {
      for (const [name, url] of [['base', baseUrl], ['head', headUrl]].filter(([, u]) => u)) {
        try { states[name] = await signIn(browser, { url, ...login }); log(`  signed in on ${name}`); }
        catch (e) {
          // Signed in on the base and not on the head: the change broke signing in.
          if (name === 'head' && states.base) { signInBroke = e.message; log('  could not sign in on head (it worked on base)'); } else throw new Error(`could not sign in on ${name} at ${login.path}: ${e.message}`);
        }
      }
    }
    const outside = new Outside();
    const H = side(browser, { name: 'head', url: headUrl, storageState: states.head, outside });
    const B = baseUrl ? side(browser, { name: 'base', url: baseUrl, storageState: states.base, outside }) : null;
    const np = (b, h) => newProblems(b, h, { b: B?.origin, h: H.origin }); // each side's own address blanked: they run on different ports

    // ---- the screens ----
    const touched = touchedRoutes(root, change.files);
    const home = await load(B ?? H, '/');
    const known = home.outline?.sameOrigin ?? [];
    const concrete = [];
    for (const t of touched.routes) {
      if (!t.route.includes('[')) concrete.push({ path: t.route, reason: `${t.from} changed${t.via ? ` (used by ${t.via})` : ''}` });
      else { const hit = known.find((k) => matches(t.route, k.split('?')[0])); if (hit) concrete.push({ path: hit, reason: `${t.from} changed (${t.route})` }); }
    }
    if (touched.unmapped.length) log(`  changed files not mapped to a screen by their path: ${touched.unmapped.slice(0, 6).join(', ')}${touched.unmapped.length > 6 ? ', …' : ''}`);
    const screenList = [];
    const addScreen = (p, reason) => { const path = p.replace(/^https?:\/\/[^/]+/, '') || '/'; if (!screenList.some((s) => s.path === path)) screenList.push({ path, reason }); };
    for (const c of concrete) addScreen(c.path, c.reason);
    addScreen('/', 'the start page');
    for (const k of known) if (screenList.length < 8) addScreen(k, 'linked from the start page');
    const screens = [];
    for (const s of screenList.slice(0, 8)) screens.push({ ...s, outline: s.path === '/' ? home.outline : (await load(B ?? H, s.path)).outline });

    // ---- the AI plan ----
    let planned = { routes: [], flows: [] };
    if (provider && (opts.plan || opts.walk === false || !B)) { // (with the walk, the AI judges the differences; it plans flows only when asked)
      log(`  AI plan (${opts.aiLabel ?? provider.name})`);
      try { planned = await aiPlan(provider, { change, goal, screens, signedIn: !!login, before: !!B }); log(`  AI: ${planned.routes.length} screen${planned.routes.length === 1 ? '' : 's'}, ${planned.flows.length} flow${planned.flows.length === 1 ? '' : 's'}`); } catch (e) { notes.push(`The AI plan failed (${short(e.message, 200)}); the engine's flows ran without it.`); }
    }
    const routes = [];
    for (const r of [...concrete.map((c) => c.path), ...planned.routes.map((r) => r.path)]) if (!routes.includes(r)) routes.push(r);
    if (!routes.length) routes.push('/');
    const chosen = routes.slice(0, maxRoutes);
    if (routes.length > maxRoutes) notes.push(`${routes.length} screens touched; the first ${maxRoutes} were driven.`);
    log(`  screens: ${chosen.join(' ')}`);

    // ---- each screen: does it still load cleanly? ----
    for (const route of chosen) {
      const h = await load(H, route);
      const b = B ? await load(B, route) : null;
      const broke = (x) => !!x && (!!x.error || (x.status ?? 200) >= 500 || hasProblems(x.problems) || (x.outline?.textLength ?? 1) === 0);
      const fresh = b ? np(b.problems, h.problems) : h.problems;
      const headBad = !!h.error || (h.status ?? 200) >= 500 || hasProblems(fresh) || ((h.outline?.textLength ?? 1) === 0 && (b?.outline?.textLength ?? 0) > 0);
      flows.push({ kind: 'screen', name: `open ${route}`, route, base: b && (broke(b) ? 'had problems' : 'loaded'), head: headBad ? 'had problems' : 'loaded' });
      if (headBad && !(b && broke(b) && !hasProblems(fresh) && !h.error)) {
        addDiff({ id: idOf('screen', route), kind: 'screen', name: `open ${route}`, route, steps: [{ do: 'goto', path: route }, { do: 'expect_no_errors' }],
          base: b ? (broke(b) ? `loaded with problems: ${short(JSON.stringify(b.problems), 200)}` : `loaded (status ${b.status}, ${b.outline?.textLength ?? 0} characters of text)`) : 'not run',
          head: h.error ? `did not load: ${h.error}` : `status ${h.status}; ${[...fresh.thrown.map((t) => `threw ${t}`), ...fresh.failed].slice(0, 4).join('; ') || 'blank page'}`,
          hard: true });
      }
    }

    if (signInBroke) {
      flows.push({ kind: 'screen', name: 'sign in', route: login.path, base: 'worked', head: 'failed' });
      addDiff({ id: idOf('signin', login.path), kind: 'screen', name: `sign in at ${login.path}`, route: login.path, steps: [{ do: 'goto', path: login.path }, { do: 'fill', label: 'email', value: login.user }, { do: 'fill', label: 'password', value: login.password }, { do: 'press', key: 'Enter' }, { do: 'expect_no_errors' }],
        base: 'signed in', head: `could not sign in: ${short(signInBroke, 160)}`, hard: true });
    }

    // ---- the walk: the states of each screen (data created, controls used), base against head, state by state ----
    if (opts.walk !== false && B) {
      for (const route of chosen) {
        const cache = cached(root, change.mergeBase, route);
        let rec = cache?.read();
        if (rec) log(`  walk ${route}: ${rec.states.length} base states from an earlier run`);
        else {
          const r = await explore(B, route, { log });
          rec = { states: r.states, notes: r.notes };
          if (r.states.length > 1) cache?.write(rec);
          notes.push(...r.notes);
        }
        const diffs = await walkDifferences({ baseSide: B, headSide: H, route, states: rec.states, log });
        // Signed out too, when the app has a sign-in: the sign-in page, the sign-up link and what a visitor sees
        // are states only a signed-out walk reaches.
        if (login && route === chosen[0]) {
          const anon = (s) => side(browser, { name: s.name, url: s.url, outside });
        const A = { b: anon(B), h: anon(H) };
          const cacheA = cached(root, change.mergeBase, `${route}|signed out`);
          let recA = cacheA?.read();
          if (!recA) { const r = await explore(A.b, route, { log, maxActions: 30, budgetMs: 90_000 }); recA = { states: r.states, notes: r.notes }; if (r.states.length > 1) cacheA?.write(recA); }
          log(`  walk ${route} signed out: ${recA.states.length} states`);
          for (const d of await walkDifferences({ baseSide: A.b, headSide: A.h, route, states: recA.states, where: ' (signed out)', log })) diffs.push(d);
        }
        flows.push({ kind: 'walk', name: `walk ${route}`, route, base: `${rec.states.length} states`, head: diffs.length ? `${diffs.length} different` : 'same' });
        for (const d of diffs) {
          addDiff({ id: idOf('walk', route, d.id), kind: 'state', name: d.states > 1 ? `${d.name} (and ${d.states - 1} other state${d.states > 2 ? 's' : ''})` : d.name, route, steps: actionSteps(route, d.actions), base: d.base, head: d.head, words: d.diff ? { onlyBase: d.diff.onlyBase, onlyHead: d.diff.onlyHead } : null, hard: d.kind === 'errors', core: d.core, walkKind: d.kind });
        }
      }
    }

    // ---- the engine's flows: discovered on base (what used to work), run on both ----
    const { discover } = await import('../../engine/flows/discover.js');
    const ref = B ?? H;
    const seen = new Set();
    for (const route of opts.walk === false || !B ? chosen : []) {
      let found;
      try {
        found = await discover(async () => {
          const ctx = await ref.context();
          const page = await ctx.newPage();
          page.once('close', () => ctx.close().catch(() => {}));
          await page.goto(ref.at(route), { waitUntil: 'load', timeout: 30_000 });
          await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
          return { page };
        });
      } catch (e) { notes.push(`Could not explore ${route}: ${short(e.message, 160)}`); continue; }
      const tasks = found.tasks.filter((t) => !seen.has(t.id)).sort((a, b) => (ORDER[a.kind] ?? 9) - (ORDER[b.kind] ?? 9)).slice(0, maxTasks);
      log(`  ${route}: ${found.tasks.length} flow${found.tasks.length === 1 ? '' : 's'} found by the engine, ${tasks.length} driven`);
      for (const task of tasks) {
        seen.add(task.id);
        task.route = route;
        const name = `${task.kind === 'form' ? 'submit the form' : task.kind === 'route' ? 'follow' : task.kind === 'hover' ? 'hover' : 'click'} "${short(task.stages.at(-1).target.name || task.stages.at(-1).target.text || task.stages.at(-1).target.path, 50)}" on ${route}`;
        if (!B) {
          const h = await runTask(H, task);
          flows.push({ kind: 'engine', name, route, head: h.ok && !hasProblems(h.problems) ? 'worked' : 'failed' });
          if (hasProblems(h.problems)) addDiff({ id: idOf('task', route, task.id), kind: 'engine', name, route, task, steps: taskSteps(task, null), base: 'not run', head: outcome(h), headResult: h, hard: true });
          continue;
        }
        const b = await runTask(B, task);
        if (!b.ok || hasProblems(b.problems)) { flows.push({ kind: 'engine', name, route, base: 'did not work', head: 'not compared' }); continue; }
        let h = await runTask(H, task);
        const same = (x) => x.ok && !hasProblems(np(b.problems, x.problems));
        if (!same(h)) h = (await runTask(H, task)); // a difference is believed only if it happens again
        if (same(h)) { flows.push({ kind: 'engine', name, route, base: 'worked', head: 'worked' }); continue; }
        const b2 = await runTask(B, task);
        if (!b2.ok) { flows.push({ kind: 'engine', name, route, base: 'unstable', head: 'not compared' }); continue; }
        const fresh = np(b.problems, h.problems);
        flows.push({ kind: 'engine', name, route, base: 'worked', head: 'different' });
        addDiff({ id: idOf('task', route, task.id), kind: 'engine', name, route, task, steps: taskSteps(task, b), base: outcome(b), head: outcome(h), words: textDiff(b.after?.text, h.after?.text), headResult: h, hard: hasProblems(fresh) });
      }
    }

    // ---- the AI's flows: what the change should do, on both ----
    for (const f of planned.flows) {
      const b = B ? await runSteps(B, f.steps) : null;
      let h = await runSteps(H, f.steps);
      if (!h.ok) h = await runSteps(H, f.steps);
      const route = f.steps.find((s) => s.do === 'goto')?.path ?? '/';
      flows.push({ kind: 'ai', name: f.name, route, base: b ? (b.ok ? 'worked' : 'failed') : 'not run', head: h.ok ? 'worked' : 'failed' });
      // Worked on both: fine. Failed on base and works on head: new behaviour, judged (was it meant?).
      if (h.ok && (!b || b.ok)) continue;
      addDiff({ id: idOf('ai', f.name, JSON.stringify(f.steps)), kind: 'ai', name: f.name, route, steps: f.steps, file: f.file, why: f.why, base: b ? outcome(b) : 'not run', head: outcome(h), words: b ? textDiff(b.after?.text, h.after?.text) : null, headResult: h, hard: !!b?.ok && hasProblems(np(b.problems, h.problems)), baseWorked: !!b?.ok });
    }

    // ---- the verdict ----
    let verdicts = {};
    if (provider && differences.length) {
      log(`  AI judges ${differences.length} difference${differences.length === 1 ? '' : 's'}`);
      try {
        verdicts = await aiJudge(provider, { change, goal, differences: differences.map((d) => ({ ...d, stepsText: stepsText(d.steps), head: `${d.head}${d.words?.onlyHead?.length ? `; words only on head: ${d.words.onlyHead.join(' ')}` : ''}`, base: `${d.base}${d.words?.onlyBase?.length ? `; words only on base: ${d.words.onlyBase.join(' ')}` : ''}` })) });
      } catch (e) { notes.push(`The AI judgment failed (${short(e.message, 200)}); differences are reported for a person to look at.`); }
    }

    const findings = [];
    for (const d of differences) {
      const v = verdicts[d.id];
      const verdict = v?.verdict ?? (d.hard ? 'broken' : 'unsure');
      const flow = flows.find((f) => f.id === d.id);
      if (flow) flow.verdict = verdict;
      const rank = d.kind === 'state' ? severityOf(verdict, { core: d.core, kind: d.walkKind }) : verdict === 'intended' ? null : verdict === 'broken' ? 'high' : 'medium';
      if (!rank) continue;
      const touchedFile = touched.routes.find((t) => t.route === d.route)?.from;
      const file = v?.file ?? d.file ?? touchedFile ?? change.files[0]?.path;
      const repro = writeRepro(root, { id: d.id, signedIn: !!login, name: d.name, route: d.route, steps: d.steps, expected: d.base, why: v?.why ?? d.why ?? null });
      const broke = rank === 'high';
      findings.push({
        id: d.id, rule: d.kind === 'screen' ? 'verify/screen-broken' : broke ? 'verify/broken-flow' : 'verify/changed-flow',
        severity: rank,
        title: verdict === 'broken' ? `Broken: ${d.name}` : `Changed, needs a look: ${d.name}`,
        // A walked state's head text already compares both sides ("the base showed ...; the head shows ..."):
        // say it once. A flow's base and head are each an outcome ("worked", "failed at step 3 ...").
        message: [v?.why, d.kind === 'state' ? `What changed: ${d.head}.` : B ? `Before the change it ${d.base}. With the change it ${d.head}.` : `With the change it ${d.head}.`, `Rerun: ${repro.command}`].filter(Boolean).join(' '),
        ...(file ? { file } : {}), ...(Number.isInteger(v?.line) && v.line > 0 ? { line: v.line } : {}),
        how_checked: `${B ? 'ran on base and head in a browser' : 'ran on the change in a browser'}${v ? `; judged ${verdict} by the AI` : d.hard ? '; the page threw or a request failed' : ''}`,
        url: d.route, repro, evidence: { steps: d.steps, base: d.base, head: d.head, ...(d.words ? { words: d.words } : {}) },
      });
    }
    const held = outside.note();
    if (held) { notes.push(held); log(`verify: ${held}`); }
    const secs = Math.round((Date.now() - t0) / 1000);
    log(`verify: ${flows.length} flows on ${chosen.length} screen${chosen.length === 1 ? '' : 's'}, ${findings.length} problem${findings.length === 1 ? '' : 's'} (${secs} s)`);
    return {
      target: { base: change.base, merge_base: change.mergeBase, url: headUrl, base_url: baseUrl },
      mode: 'screens', compared: !!B, screens: chosen, flows, findings: [...surfaceFindings, ...findings], notes, seconds: secs,
      changed: change.files.map((f) => f.path), cost: { usd: Number(spentBy(provider).toFixed(5)) },
    };
  } finally {
    for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
  }
}

async function defaultLaunch() {
  const { chromium } = await import('playwright');
  const { launchOptions } = await import('../../engine/browser.js');
  return chromium.launch(launchOptions({ headless: true }));
}

/** Rerun a repro test against an app: { ok, ...runSteps result }. */
export async function rerun({ file, url, login = null, launch = defaultLaunch }) {
  const { readRepro } = await import('./repro.js');
  const r = readRepro(file);
  const browser = await launch();
  try {
    const storageState = login ? await signIn(browser, { url, ...login }) : null;
    const s = side(browser, { name: 'app', url, storageState, outside: new Outside() });
    const res = await runSteps(s, r.steps, { start: r.route ?? '/' });
    const note = r.signedIn && !login ? 'This flow ran signed in: set WRKR_VERIFY_LOGIN_PATH, WRKR_VERIFY_USER and WRKR_VERIFY_PASSWORD and run it again.' : null;
    return { name: r.name, expected: r.expected, ...res, outcome: outcome(res), note };
  } finally { await browser.close().catch(() => {}); }
}

export const _test = { textDiff, outcome, stepsText };
