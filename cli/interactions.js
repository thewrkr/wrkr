// Interaction states: every state a user can open by acting on a checked page
// state (engine/flows/reveal.js: dialogs, menus, tabs, disclosures, hover
// cards, validation errors, form result pages) becomes a state of that page,
// checked like the others. A state provider wrapping another (states.js):
//
//   provider = withInteractions(explored(file), { file: 'interactions.json' })
//
// Discovery runs once per page state, in the scan's thread, and its recipes
// are written to `file`; check workers rebuild the provider from that file
// (interactionsFromFile) and only replay. A revealed state's id is stable
// across runs (its start state and recipe), its label is the interaction path
// ("/orders · signed in · base › click "Export" › menu"), and open() says
// whether the replay reached the structure discovery recorded.
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeProject } from '../engine/project.js';
import { observe } from '../engine/flows/observe.js';
import { reveal, replayRecipe, signatureOf, guardPosts, REVEAL } from '../engine/flows/reveal.js';
import { installIdleTracker } from '../engine/idle.js';
import { structureOf } from '../engine/state/render.js';

// How reveal opens a start state again (cli/states.js reopen): 'cold', a new
// context each time, or 'warm', the context of the last open with what actions
// stored cleared (WRKR_REOPEN=warm). WRKR_REOPEN_CHECK=N: every Nth warm
// reopen is compared with two cold opens of the state (RESULTS-reach.md).
export const REOPEN = process.env.WRKR_REOPEN === 'warm' ? 'warm' : 'cold';
const REOPEN_CHECK = Number(process.env.WRKR_REOPEN_CHECK ?? 0);

/**
 * Opens of one start state for reveal(): `open()` returns { page, replay };
 * `close()` closes what is still open. `checks` lists the sampled comparisons.
 */
export function opener(browser, start, { viewport = { width: 1280, height: 800 }, reopen = REOPEN, check = REOPEN_CHECK } = {}) {
  let ctx = null;
  let warm = 0;
  const checks = [];
  const cold = async () => {
    const context = await browser.newContext({ viewport });
    await observe(context);
    return { context, ...(await start.open(context)) };
  };
  const signature = async (page) => (await structureOf(page, start.route)).signature;
  return {
    checks,
    async open() {
      if (reopen === 'warm' && start.reopen && ctx) {
        const r = await start.reopen(ctx);
        warm++;
        // A replay mismatch is opened again cold.
        if (r.replay?.mismatch) { await ctx.close().catch(() => {}); ctx = null; }
        else if (check && warm % check === 0) {
          // (Two cold opens: how much the app itself varies between opens.)
          const a = await cold(), b = await cold();
          const [w, x, y] = [await signature(r.page), await signature(a.page), await signature(b.page)];
          const check = { n: warm, warmRule: r.replay?.rule, coldRules: [a.replay?.rule, b.replay?.rule], warmEqualsCold: w === x || w === y, coldEqualsCold: x === y };
          // (Where the warm page differs: the words it shows that neither cold one does, and the reverse.)
          if (!check.warmEqualsCold) {
            const words = (p) => p.evaluate(() => document.body?.innerText ?? '').then((t) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []), () => new Set());
            const [ww, wa, wb] = [await words(r.page), await words(a.page), await words(b.page)];
            check.onlyWarm = [...ww].filter((t) => !wa.has(t) && !wb.has(t)).slice(0, 20);
            check.onlyCold = [...new Set([...wa].filter((t) => wb.has(t)))].filter((t) => !ww.has(t)).slice(0, 20);
            check.url = [r.page.url(), a.page.url()];
          }
          checks.push(check);
          await a.context.close().catch(() => {});
          await b.context.close().catch(() => {});
        }
        return { page: r.page, replay: r.replay };
      }
      const { context, page, replay } = await cold();
      if (reopen === 'warm' && start.reopen && !replay?.mismatch) { await ctx?.close().catch(() => {}); ctx = context; }
      else page.once('close', () => context.close().catch(() => {}));
      return { page, replay };
    },
    async close() { await ctx?.close().catch(() => {}); ctx = null; },
  };
}

// Run-time budget: revealed states checked per run (each is a full check).
// None by default (RESULTS-reach.md); --max-revealed sets one.
export const RUN_STATES = Infinity;
// Unreached controls listed in the report (all are counted).
const LISTED = 500;

const sha = (s) => createHash('sha256').update(s).digest('hex');
const keyOf = (url, stateId) => `${new URL(url).href} ${stateId}`;
// Interactions start from the page as loaded, or an explored route's base
// states (signed out, signed in), not from its response variants.
const startable = (s) => !s.cls || s.cls === 'signed in' || s.cls === 'signed out';

// What a start state is called in an interaction path: its route for the page as loaded.
const nameOf = (url, start) => (start.id === 'initial' ? (() => { const u = new URL(url); return `${u.pathname}${u.search}${u.hash.startsWith('#/') ? u.hash : ''}`; })() : start.label);

function revealedState(url, start, s, submit) {
  return {
    id: `${start.id === 'initial' ? '' : `${start.id}.`}i${sha(JSON.stringify([start.id, s.stages.map((x) => [x.action, x.target.path, x.mode ?? null, ...(x.arg === undefined ? [] : [x.arg])])])).slice(0, 10)}`,
    label: `${nameOf(url, start)} › ${s.via}`,
    how: `${start.how}; then ${s.via}`,
    via: s.via,
    from: start.id,
    what: s.what,
    ...(start.cls ? { cls: start.cls } : {}),
    async open(context) {
      const opened = await start.open(context);
      const { page } = opened;
      await installIdleTracker(page).catch(() => {});
      if (submit !== 'all') await guardPosts(page);
      const r = await replayRecipe(page, s.stages);
      if (!r.ok) {
        await page.close().catch(() => {});
        throw new Error(`replay: stage ${r.stage + 1} (${s.stages[r.stage].action} ${s.stages[r.stage].target.path}) could not be performed`);
      }
      const same = (await signatureOf(page)) === s.signature;
      return {
        page, response: opened.response,
        // Not the recorded structure: not the state yet (opened again, like a render that did not go idle).
        replay: { ...(opened.replay ?? {}), idle: (opened.replay?.idle ?? true) && same, sameStructure: same },
        // Is the state still there after the check (checks press keys and move the pointer)?
        held: async () => (await signatureOf(page)) === s.signature,
      };
    },
  };
}

/**
 * @param {object} base  state provider (states.js)
 * @param {{ file: string, submit?: 'all' | 'world' | 'empty', viewport?: object, budget?: object, runStates?: number, log?: Function }} o
 */
export function withInteractions(base, { file, submit = 'world', viewport = { width: 1280, height: 800 }, budget = REVEAL, runStates = RUN_STATES, log = () => {} }) {
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { schema: 'wrkr-interactions/1', submit, starts: {} };
  const seen = new Set();
  const covered = new Map();
  let browser = null;
  let used = Object.values(data.starts).reduce((n, x) => n + x.states.length, 0);

  async function discover(url, start) {
    const left = runStates - used;
    if (left <= 0) return { url, label: nameOf(url, start), skipped: `run budget (${runStates} revealed states) reached`, states: [], controls: [], reach: null };
    if (!browser?.isConnected()) browser = await chromium.launch(launchOptions());
    const opens = opener(browser, start, { viewport });
    log(`interactions ${nameOf(url, start)}`);
    try {
      const r = await reveal(opens.open, { seen, covered, submit, budget: { ...budget, states: Math.min(budget.states, left) }, log });
      used += r.states.length;
      log(`  ${r.reach.found} controls, ${r.reach.acted} acted on, ${r.reach.revealing} revealed a new state (${r.seconds.toFixed(0)} s)`);
      return { url, label: nameOf(url, start), reopen: REOPEN, ...(opens.checks.length ? { checks: opens.checks } : {}), ...r };
    } catch (e) {
      log(`  interactions failed: ${e.message}`);
      return { url, label: nameOf(url, start), error: String(e.message ?? e).split('\n')[0].slice(0, 300), states: [], controls: [], reach: null };
    } finally {
      await opens.close();
    }
  }

  return {
    name: `${base.name}+interactions`,
    spec: base.spec ? { module: import.meta.url, name: 'interactionsFromFile', args: [base.spec, file] } : null,
    report: base.report,
    urls: base.urls,
    all: base.all,
    async states(url) {
      const starts = await base.states(url);
      const out = [...starts];
      for (const start of starts.filter(startable)) {
        const key = keyOf(url, start.id);
        if (!data.starts[key]) {
          data.starts[key] = await discover(url, start);
          writeProject(process.cwd(), file, JSON.stringify(data, null, 1));
        }
        out.push(...data.starts[key].states.map((s) => revealedState(url, start, s, data.submit)));
      }
      return out;
    },
    reach: () => reachOf(data),
    async close() { await browser?.close().catch(() => {}); browser = null; },
  };
}

// Interaction reach of a run: controls found, acted on, revealing a new state;
// the unreached ones with the reason.
export function reachOf(data) {
  const starts = Object.values(data.starts);
  const controls = starts.flatMap((s) => s.controls.map((c) => ({ start: s.label, ...c })));
  const count = (f) => controls.filter(f).length;
  const unreached = controls.filter((c) => c.result === 'not acted');
  const why = {};
  for (const c of controls.filter((x) => x.result !== 'revealed' && x.result !== 'covered')) why[c.reason] = (why[c.reason] ?? 0) + 1;
  // By kind of action (reveal.js KINDS): what clicking, choosing, toggling and each key reached.
  const kinds = {};
  for (const c of controls) {
    const k = (kinds[c.kind ?? c.action] ??= { found: 0, acted: 0, revealing: 0 });
    k.found++;
    if (c.result !== 'not acted' && c.result !== 'covered') k.acted++;
    if (c.result === 'revealed') k.revealing++;
  }
  return {
    starts: starts.length,
    found: controls.length,
    acted: count((c) => c.result !== 'not acted' && c.result !== 'covered'),
    // Layout targets acted on from an earlier page state (reveal.js covered).
    covered: count((c) => c.result === 'covered'),
    revealing: count((c) => c.result === 'revealed'),
    states: starts.reduce((n, s) => n + s.states.length, 0),
    reasons: why,
    kinds,
    // Controls the time ceiling (--reveal-minutes) left, per start state.
    ceilings: starts.map((s) => ({ start: s.label, left: s.controls.filter((c) => /^time ceiling/.test(c.reason ?? '')).length })).filter((x) => x.left),
    notExplored: starts.filter((s) => s.skipped || s.error).map((s) => ({ start: s.label, reason: s.skipped ?? `failed: ${s.error}` })),
    unreached: unreached.slice(0, LISTED).map(({ start, via, action, path, text, reason }) => ({ start, via, action, path, text, reason })),
    unreachedTotal: unreached.length,
  };
}

// The same provider in a check worker: recipes from the file, no discovery.
export function interactionsFromFile(baseSpec, file) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  let base = null;
  const baseOf = async () => (base ??= (await import(baseSpec.module))[baseSpec.name](...baseSpec.args));
  return {
    name: 'interactions (replay)',
    async states(url) {
      const starts = await (await baseOf()).states(url);
      return [...starts, ...starts.flatMap((start) => (data.starts[keyOf(url, start.id)]?.states ?? []).map((s) => revealedState(url, start, s, data.submit)))];
    },
  };
}
