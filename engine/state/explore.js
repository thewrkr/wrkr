// State explorer: renders a running UI with synthesized data and keeps every
// state (route x stored login x response variant) that reaches app code no
// earlier state reached, or has an accessibility structure not seen yet.
// Coverage comes from Chrome's precise block coverage, so it works for any
// framework or bundler.
//   node engine/state/explore.js <app-url> [--routes N] [--out dir]
//
// Learning is separate from exploring. Learning finds the shape of every
// payload (what the app reads) and the type of every leaf (infer.js: valid
// candidates by observation, primary value by evidence). It happens once per
// field; every route and world that uses the endpoint reuses it. Exploring
// renders each route signed out and signed in, then every variant of every
// payload it used, one change at a time: error statuses, loading, list sizes,
// edge values per type and every alternative value the app treats
// differently. Coverage and structure novelty decide which states are kept.
//
// states.json records each kept state's route and whole world (every body
// it was rendered with, by content hash into the shared `bodies`, the stored
// login and the override), so the state can be opened again with
// render.js openInWorld (cli/states.js does, to check every state).
import '../env.js'; // .env, then .env.local
import { ownPlace, readOwn, writeProject } from '../project.js';
import { mkdirSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { lockstep } from './lockstep.js';
import { Renderer, plantedPath, cookieSentinel, MemoryBudget, RouteBudget, Stalled, SEARCH_STALE_RENDERS, operationOf, isGraphQL } from './render.js';
import { Shapes, typeHint, variants, VARIANT_RANKS, ERROR_STATUSES, DEFAULT_STATUSES, listBody, identityFields, isPlaceholder, placeholder, OBJECT_SENTINEL, MAX_LIST_NESTING, protocol, protocolField } from './shape.js';
import { candidates, decide, SINK_TYPE, VALUES, GARBAGE } from './infer.js';
import { comparisonsAt, candidatesFrom, literal, usageAt } from './compare.js';
import { makeVendorClassifier } from '../static/vendor-classifier.mjs';
import { serverDataOf, bootFor } from './serverdata.js';
import { setRpcSchemas, rpcAnswered } from './rpc.js';
import { collectChunks } from '../static/extract-routes.mjs';
import { brokenReason } from '../static/coverage-from-run.mjs';

// The error statuses worth rendering for an app: DEFAULT_STATUSES, and each other one its own code
// compares a status with (status === 403, 422 !== res.status, case 409: in a status switch).
async function statusesOf(appUrl) {
  const got = await collectChunks(appUrl, { max: 400 }).catch(() => null);
  const found = new Set();
  for (const c of got?.code?.values() ?? []) {
    if (!c) continue;
    for (const m of c.matchAll(/\bstatus(?:Code)?\s*[!=]==?\s*(\d{3})\b|\b(\d{3})\s*[!=]==?\s*[\w$.]*\bstatus(?:Code)?\b/g)) found.add(Number(m[1] ?? m[2]));
    // (A status read into a variable first: let n = e?.status | 0; (n == 401 || n == 403), PocketBase.)
    for (const m of c.matchAll(/\bstatus(?:Code)?\b(.{0,120})/g)) for (const n of m[1].matchAll(/[!=]==?\s*([45]\d\d)\b/g)) found.add(Number(n[1]));
    for (const m of c.matchAll(/switch\s*\([^)]*status[^)]*\)\s*\{([^}]{0,400})/g)) for (const n of m[1].matchAll(/case\s+(\d{3})\s*:/g)) found.add(Number(n[1]));
  }
  return ERROR_STATUSES.filter((s) => DEFAULT_STATUSES.includes(s) || found.has(s));
}

// Cookie names an app declares where it keeps them: a setting whose name
// says auth, token or session in the page's inline config (Mealie's Nuxt
// runtime config: AUTH_TOKEN:"mealie.access_token", read by
// useCookie(config.public.AUTH_TOKEN)), and a literal name handed to a
// cookie helper (useCookie('token'), Cookies.get('jwt'), getCookie('sid')).
// The stack's string arguments (discoverCookies) miss a name a helper got
// from a variable.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{2,64}$/;
export function cookieNamesIn(html = '', code = []) {
  const out = new Set();
  for (const m of html.matchAll(/["']?([A-Za-z_$][\w$]*(?:token|auth|session|jwt|cookie)[\w$]*)["']?\s*:\s*["']([^"'\s]{2,64})["']/gi)) {
    if (COOKIE_NAME.test(m[2]) && /[A-Za-z]/.test(m[2]) && !/^(https?|true|false|null|undefined)$/i.test(m[2])) out.add(m[2]);
  }
  for (const c of code) {
    if (!c) continue;
    for (const m of c.matchAll(/\b(?:useCookie|getCookie|readCookie|Cookies?\.get|cookies\.get|\$cookies\.get|cookie\.get)\(\s*["'`]([^"'`]{2,64})["'`]/g)) if (COOKIE_NAME.test(m[1])) out.add(m[1]);
  }
  return [...out];
}
// Guards that compare a route parameter with a field of the data, read from
// the app's code: Mealie's group-only middleware,
// `if (t.params.groupSlug !== r.value?.groupSlug) return navigateTo('/')`.
// A route the engine fills with one value and a user that has another is
// sent away; filled from the field's value, the route and the user agree
// (seed). Returns [{ param, field }].
export function guardEqualitiesIn(code = []) {
  const out = new Map();
  const add = (param, field) => { if (param && field) out.set(`${param}|${field}`, { param, field }); };
  for (const c of code) {
    if (!c) continue;
    // (params.X !== a?.b?.Y, or the other way round; == and != too.)
    for (const m of c.matchAll(/\bparams\??\.([A-Za-z_$][\w$]*)\s*[!=]==?\s*[\w$]+(?:\??\.[\w$]+)*\??\.([A-Za-z_$][\w$]*)\b/g)) add(m[1], m[2]);
    for (const m of c.matchAll(/[\w$]+(?:\??\.[\w$]+)*\??\.([A-Za-z_$][\w$]*)\s*[!=]==?\s*[\w$]+\.params\??\.([A-Za-z_$][\w$]*)\b/g)) add(m[2], m[1]);
  }
  return [...out.values()];
}
// (Cookie names and guard equalities from one download of the app's code.)
async function fromCode(appUrl) {
  const got = await collectChunks(appUrl, { max: 400 }).catch(() => null);
  const code = [...(got?.code?.values() ?? [])];
  return { cookies: cookieNamesIn(got?.html ?? '', code), equalities: guardEqualitiesIn(code) };
}

// A Playwright/CDP transport error thrown asynchronously (on an Immediate or a
// microtask, outside any awaited call) escapes every try/catch and would kill
// the whole process before states.json is written. The clearest case: a
// data-heavy page whose coverage/console/network payload makes one CDP protocol
// message exceed the transport's 64 KB buffer, which playwright-core then fails
// to parse ("Unterminated string in JSON at position 65536"). The process-level
// guard in explore() converts such an error into this, scoped to the route in
// flight, so the route is skipped like any other failure and the run goes on.
class TransportCrash extends Error {}
const isTransportCrash = (e) => /coreBundle|playwright|Protocol error|Target (?:closed|crashed)|Unterminated string in JSON|JSON at position \d|Connection closed|browser has been closed|WebSocket/i.test(String(e?.stack ?? e?.message ?? e ?? ''));

// Run-time budgets (renders), so a page that keeps changing can't stall a run.
// (Breadth first, pass 0 step 1: the flips tried on a route sent elsewhere signed in, the
// ones that let a route in first; the depth phase tries GUARD_TRIES. Mealie's slot 29:
// every flip on every redirect, and step 1 never finished in its run budget.)
const PASS0_GUARD_TRIES = 2;
// (Breadth first, the start page before pass 0: its search's renders, signed out and in.)
const START_LEARN_RENDERS = Number(process.env.WRKR_START_LEARN_RENDERS ?? 60);
// A path none of an app's routes match: what the host itself serves there
// (its own 404, its own scripts) when the app doesn't take every path.
const HOST_PROBE = '/__wrkr-host';
const PASS0_LEARN_RENDERS = Number(process.env.WRKR_PASS0_LEARN_RENDERS ?? 15); // breadth first, pass 0 step 2: one route's search
const LEARN_BUDGET = 25; // learning one route's payloads
const LOOKAHEAD_BUDGET = 8; // learning one hypothetical world
const VARIANT_BUDGET = 6; // learning one error body
const NESTING_BUDGET = 1; // hypothetical worlds typed field by field inside hypothetical worlds
const COMPARE_BUDGET = 16;
// Variants rendered at once. Every variant of a route is rendered, up to
// the pass's time budget (a ceiling: what it leaves unrendered is logged).
// WRKR_STALE_RENDERS=n stops a rank of variants once n rendered in a row
// kept nothing; off by default, since stopping early lost states: on
// SvelteKit's /profile/@johndoe signed in, n = 12 kept 5 of the 15 states
// rendering all of them keeps, for 19% less time.
const VARIANT_BATCH = Math.max(4, availableParallelism());
const STALE_RENDERS = Number(process.env.WRKR_STALE_RENDERS ?? Infinity);
// A replayed state still matches if it misses no more of the functions it
// ran than render noise (a timer that fired or not): this many, or this
// fraction of them, whichever is larger.
const REPLAY_NOISE_FUNCTIONS = 2;
const REPLAY_NOISE_FRACTION = 0.02;
// states.json format: 3 adds the session, each state's fingerprint (the
// functions it ran) and the links of each route, so a later run can replay
// instead of re-learning.
const FORMAT = 3;
// Rounds of repairing a learned world whose page throws (explore.js repair).
const REPAIR_ROUNDS = 3;
// (Repair tries in a row, in field order, that leave exactly the same throw, before it stops.)
const REPAIR_SAME = Number(process.env.WRKR_REPAIR_SAME ?? 24);
// Renders a route's repairing may make (a count, the same in every run).
const REPAIR_TRIES = Number(process.env.WRKR_REPAIR_TRIES ?? 300);
// Whole rounds a search may take (checkRound).
const SEARCH_ROUNDS = Number(process.env.WRKR_SEARCH_ROUNDS ?? 3);
// Fields typed at once in a search round, in key order, and how many such
// batches in a row may reach nothing new before the search stops (staleBatch).
// One field at a time: a field's candidate worlds each learn their own world
// (about 70 renders a field on SvelteKit's /profile), so batches of 8 with 3
// stale ones meant nearly a whole round before any stop (28 fields, the 30
// min ceiling); by field it stopped after 5 fields, no ceiling hit.
const FIELD_BATCH = Number(process.env.WRKR_FIELD_BATCH ?? 1);
const STALE_BATCHES = Number(process.env.WRKR_STALE_BATCHES ?? 3);
// Values of other kinds a field the page throws on is tried with, in order:
// a number, an empty list, a language tag (a locale), an object, empty
// text, a flag, nothing. (A number first: a count that sizes a list is
// also "fixed" by a list, Math.ceil([] / 10) being 0, but a list iterated
// isn't fixed by a number.)
const REPAIR_VALUES = [0, [], 'en', 'object', '', true, null];
// Time claims of a decoded token (RFC 7519), from the time now in seconds.
const TOKEN_TIMES = { exp: (t) => t + 365 * 86400, iat: (t) => t - 60, nbf: (t) => t - 60, auth_time: (t) => t - 60 };
// Fields of a world tried in one repair round (the shallowest first), and
// value changes kept per round.
const REPAIR_FIELDS = 80;
const REPAIR_SWAPS = 6;
// Wall-clock budget of one search (a route signed out, or signed in), and how often progress is logged.
const ROUTE_BUDGET_MS = Number(process.env.WRKR_ROUTE_BUDGET_MS ?? 30 * 60 * 1000);
// Wall-clock budget of a route pass's variants (the search's, unless set).
const VARIANTS_BUDGET_MS = Number(process.env.WRKR_VARIANTS_BUDGET_MS ?? ROUTE_BUDGET_MS);
// The first signed-in pass of a run searches for the session itself (the
// values a sign-in check compares a token's claims with, Vikunja's
// `type === USER`), once per app: it gets at least this budget, so a short
// per-route budget doesn't leave every signed-in page signed out.
const SESSION_BUDGET_MS = Number(process.env.WRKR_SESSION_BUDGET_MS ?? 10 * 60 * 1000);
const PROGRESS_MS = 60 * 1000;
// A stored key named as signing in (isCookieAuthActiveState, isLoggedIn, auth_session).
const SIGN_IN_KEY = /auth|logged|log_?in|signed|session/i;
const SIGN_OUT_KEY = /log_?out|sign_?out/i;
// (By the key's name, not its store's: sessionStorage:x is no session.)
const signsIn = (id) => { const name = id.slice(id.indexOf(':') + 1); return SIGN_IN_KEY.test(name) && !SIGN_OUT_KEY.test(name); };
// Wall-clock limit of a whole run (none unless set): spent, the run writes
// what it found and stops (exit 124, as timeout's).
const RUN_BUDGET_MS = Number(process.env.WRKR_RUN_BUDGET_MS ?? 0);
// Distinct depths at which one call site must look up a missing property for
// it to count as a framework's protocol (a field, its child, its grandchild).
const PROTOCOL_DEPTHS = 3; // worlds combining the values fields are compared with, per round

// One marker per field, derived from the field itself, so it is the same
// whatever order fields are discovered in (renders run in parallel).
const markerOf = (key) => `zq${parseInt(createHash('sha1').update(key).digest('hex').slice(0, 10), 16)}x`;
const debug = (...a) => process.env.WRKR_DEBUG && console.log(...a);

// Entries are "<endpoint>|<path>[|<prop>]"; is the entry's path inside field (endpoint, path)?
const split = (entry) => { const i = entry.indexOf('|'); const rest = entry.slice(i + 1); const j = rest.indexOf('|'); return [entry.slice(0, i), j < 0 ? rest : rest.slice(0, j), j < 0 ? null : rest.slice(j + 1)]; };

// Structure evidence for a list or object hypothesis at field (endpoint, path),
// from every render of its world: the app reads into it (iterates or indexes
// a list, reads named fields of an object), or a field a library read from
// the object put its value on the page. Built-ins walking a value (join behind
// a template literal) and frameworks rendering it don't count.
function structureEvidence(kind, endpoint, path, history, confirmed) {
  const elem = `${path}[]`;
  const child = (p) => (path ? p.startsWith(`${path}.`) : p !== '' && !p.startsWith('[]') && !p.startsWith('.'));
  for (const m of history) {
    for (const e of m.touched.app) {
      const [ep, p] = split(e);
      if (ep !== endpoint) continue;
      if (kind === 'list' && (p === elem || p.startsWith(`${elem}.`) || p.startsWith(`${elem}[]`) || p === `${path}.@iterate`)) return 'app reads its elements';
      if (kind === 'object' && child(p) && !p.endsWith(`.${OBJECT_SENTINEL}`) && p !== OBJECT_SENTINEL && !p.endsWith('@iterate')) return 'app reads its fields';
    }
    for (const e of m.missing.app) {
      const [ep, p, prop] = split(e);
      if (ep !== endpoint) continue;
      if (kind === 'list' && (p === elem || p.startsWith(elem))) return 'app reads its elements';
      // (A method only strings or numbers have, called on it, is no field: typeHint.)
      if (kind === 'object' && ((p === path && prop !== '@array' && prop !== OBJECT_SENTINEL && !typeHint(prop)) || child(p))) return 'app reads its fields';
    }
  }
  if (kind === 'object' && confirmed.some((e) => { const [ep, p] = split(e); return ep === endpoint && (p === path || child(p)); })) return 'a library shows its fields';
  return null;
}

// A kept state's world with its bodies filled in from the report's shared bodies.
// The candidate a session search keeps, from tries [{ m, ... }] in candidate
// order: one past the sign-in wall before any that lands on the sign-in
// page, then the most app code, where tries within render noise of the
// most count as equal and the first in candidate order wins. (Which render
// finished first, or a block or two of noise, never decides; nor does a
// candidate that runs more code on the sign-in page: Vikunja's token sid = 3
// did, and the run never signed in.) Null if every try crashed.
export function pickSession(tries) {
  const ok = tries.filter((t) => !t.m.crashed);
  const past = ok.filter((t) => !t.m.signIn);
  const pool = past.length ? past : ok;
  if (!pool.length) return null;
  const most = Math.max(...pool.map((t) => t.m.blocks.size));
  const near = pool.filter((t) => t.m.blocks.size >= most - noiseOf(most));
  // (Of those, one the app let stay on the route asked for, not one its
  // guard sent elsewhere: Vikunja's token type 2 and 1 ran as much code, 2
  // sent every page to /login.)
  const path = (u) => String(u ?? '').split(/[?#]/)[0].replace(/\/$/, '') || '/';
  return near.find((t) => t.m.route && path(t.m.at) === path(t.m.route)) ?? near[0];
}
// (Render noise: a timer that fired or not; as a replay judges it.)
const noiseOf = (n) => Math.max(REPLAY_NOISE_FUNCTIONS, n * REPLAY_NOISE_FRACTION);
// The value a session field keeps (explore.js climb), from tries [{ v, m }]
// in candidate order, while the page stands at the sign-in wall (base): the
// first that gets past it without crashing. Past the wall nothing is picked
// by rendering: how much more code a value runs depends on what the search
// typed before, and three Vikunja runs kept three sids that way. Code
// evidence (comparisons, time claims, presence, usage) decides those fields;
// the rest keep their marker. Null if none gets past the wall, or the page
// is past it already.
export function pickValue(tries, base) {
  if (!base.signIn) return null;
  return tries.find(({ m }) => !m.crashed && !m.signIn) ?? null;
}

export const worldOfState = (report, state) => ({
  bodies: Object.fromEntries(Object.entries(state.world.bodies).map(([k, h]) => [k, report.bodies[h]])),
  storage: state.world.storage, override: state.world.override,
  ...(state.world.serverData && { serverData: state.world.serverData }),
});

// Where a page threw, the fields it read just before: the same script and
// line (a bundle is one line), the nearest columns first. Each read gives
// the value read from, then the field read (in v?.length then [...v], v).
// thrownAt: [{ message, at: url|line|col }] (probe.js); sites: entry ->
// [url|line|col] of the app's reads (render.js).
export const REPAIR_NEAR = 3, REPAIR_REACH = 4000;
export function fieldsReadBefore(thrownAt = [], sites = {}) {
  const out = [];
  const add = (endpoint, path) => {
    const p = path.replace(/\[\d+\]/g, '[]');
    if (!out.some((o) => o.endpoint === endpoint && o.path === p)) out.push({ endpoint, path: p });
  };
  for (const { at } of thrownAt) {
    const [url, line, col] = String(at).split('|');
    const near = [];
    for (const [entry, callers] of Object.entries(sites)) {
      for (const c of callers) {
        const [u, l, k] = c.split('|');
        const d = Number(col) - Number(k);
        if (u === url && l === line && d >= 0 && d <= REPAIR_REACH) near.push({ entry, d });
      }
    }
    near.sort((a, b) => a.d - b.d);
    for (const { entry } of near) {
      const [endpoint, path, prop] = split(entry);
      // (A list's or text's own length is no field of the data: the value read from is.)
      if (prop) { add(endpoint, path); if (!prop.startsWith('@') && prop !== 'length') add(endpoint, path ? `${path}.${prop}` : prop); }
      else { add(endpoint, path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : ''); if (!/(^|\.)length$/.test(path)) add(endpoint, path); }
    }
  }
  return out;
}
// A throw no data causes: the browser refusing a permission or a feature
// (Mealie asks for a wake lock: "Wake Lock permission request denied";
// autoplay, clipboard, notifications). Repair skips it: changing a field
// that happens to stop it (Mealie's allowPasswordLogin, after 80 tries) is
// no fix of the data, only a page that stopped asking.
export const NOT_DATA = /Wake Lock|NotAllowedError|permission (request )?(was )?denied|Permissions? ?Policy|Feature ?Policy|not allowed by the user agent|user (has )?denied|denied permission|play\(\) (request|failed)|user didn't interact/i;
export const dataThrows = (m) => (m.thrown ?? []).filter((e) => !NOT_DATA.test(e));
// The kinds a throw asks of the value it was about: "is not iterable" a list,
// "reading 'x' of undefined" an object.
export const throwKinds = (message = '') =>
  /is not iterable|\.(map|forEach|filter|reduce|some|every|find|flatMap|join|sort|slice|includes) is not a function/.test(message) ? [[]]
    // (A length read from nothing: a list's, mostly; an object's has none to read.)
    : /\(reading 'length'\)|undefined is not an object \(evaluating '[^']*\.length'\)/.test(message) ? [[], 'object']
    : /Cannot read propert(y|ies) of (undefined|null)|is not an object|cannot be converted to object|Cannot convert undefined or null to object/.test(message) ? ['object']
      : /is not a function/.test(message) ? ['object', []]
        : [[], 'object'];

export async function explore(appUrl, { maxRoutes = 12, outDir = 'out/explore', log = console.log, seedRoutes = [], firstRoutes = [], relearn = false, contract = null } = {}) {
  const started = Date.now();
  ownPlace(process.cwd(), join(outDir, 'states.json'));
  mkdirSync(outDir, { recursive: true });
  // (The GraphQL operation each endpoint was asked for: what the contract's
  // generated operation types declare it answers.)
  if (contract) contract.operationOf ??= operationOf;
  protocol.graphql = isGraphQL;
  // (RPC answers are encoded by the protobuf schemas the code embeds.)
  setRpcSchemas(contract?.protos ?? []);
  // Which served chunks are a framework's runtime (engine/static): with no
  // source map, their reads and coverage aren't the app's.
  const classifier = await makeVendorClassifier(appUrl).catch((e) => { log(`  vendor classifier unavailable: ${e.message}`); return null; });
  if (classifier?.runtimeChunks.length) log(`  ${classifier.framework} runtime chunks: ${classifier.runtimeChunks.map((u) => u.split('/').pop()).join(' ')}`);
  const renderer = await new Renderer(appUrl, { log, vendor: classifier && ((url, source) => classifier.vendor(url, source)) }).start();
  // (WRKR_DEBUG: every 30 s, where the renders are: a run that goes quiet
  // says which step it waits in and what its pages still have pending.)
  if (process.env.WRKR_DEBUG) setInterval(async () => {
    const sessions = await Promise.all((renderer.live?.pool ?? []).map(async (s) => `${s.route}${s.busy ? ' busy' : ''} after ${s.lastLap ?? 'nothing'} at ${s.page?.url?.() ?? '-'} pending ${JSON.stringify(await s.page?.evaluate(() => window.__wrkrState?.pending ?? null).catch((e) => e.message.slice(0, 60)) ?? null)}`));
    console.log(`    heartbeat: ${renderer.stats.renders} renders, cold after ${renderer.lastLap ?? 'nothing'}; sessions: ${sessions.join(' | ') || 'none'}`);
  }, 30000).unref();
  // A hydrating server-rendered app's server data (serverdata.js): signed in,
  // routes are reached by client navigation with that data synthesized.
  const serverData = await serverDataOf(appUrl);
  if (serverData) log(`  server data: ${serverData.channel}, fields its client code reads: ${serverData.keys.join(' ') || 'none'}`);
  // Error statuses: the classes apps tell apart (shape.js DEFAULT_STATUSES), and any other its
  // own code compares a status with (`status === 403`, `case 422:` beside a status), read from
  // its chunks.
  const statuses = await statusesOf(appUrl);
  log(`  error statuses rendered: ${statuses.join(' ')} (${statuses.filter((s) => !DEFAULT_STATUSES.includes(s)).join(' ') || 'none'} found compared in the app's code)`);
  // (Cookie names the app declares: tried as its session cookies, discoverCookies.)
  const { cookies: declaredCookies, equalities } = await fromCode(appUrl);
  if (equalities.length) log(`  guards comparing a route parameter with a field: ${equalities.map((e) => `${e.param} = ${e.field}`).join(', ')}`);
  if (declaredCookies.length) log(`  cookie names the app declares: ${declaredCookies.join(', ')}`);
  // WRKR_LAYOUT_FIELDS: a field read only at sites that read on every route passed so far
  // (the app bar's user name, the theme: one component on every page) is the layout's: its
  // variants (long, empty, null) render on the first route that varied it, not again.
  // Errors and the route's own fields vary on every route.
  const LAYOUT_FIELDS = !!process.env.WRKR_LAYOUT_FIELDS;
  const passesBy = new Map(); // auth -> routes passed
  const siteRoutes = new Map(); // `${auth}|${read site}` -> routes whose base read there
  const fieldVaried = new Set(); // `${endpoint}|${path}|${auth}`: varied in full already
  const shapes = new Shapes();
  const covered = new Set();
  const signatures = new Set();
  // (What states where the page threw reached: they don't make healthy
  // renders of the same code old.)
  const coveredThrew = new Set();
  const signaturesThrew = new Set();
  const converged = [];
  // Per route pass: which variants (positions in their fixed order) were rendered and which kept a state.
  const variantRuns = [];
  const threwBases = [];
  // Service workers that controlled the page, and data requests answered in
  // the browser (never reaching the engine): an in-browser mock such as MSW.
  const serviceWorkers = new Set();
  const inBrowser = new Set();
  const noteServiceWorker = (m) => {
    for (const e of m.answeredInBrowser ?? []) inBrowser.add(e);
    if (!m.serviceWorker || serviceWorkers.has(m.serviceWorker)) return;
    serviceWorkers.add(m.serviceWorker);
    log(`  data: the page is controlled by its own service worker (${m.serviceWorker}); ${m.answeredInBrowser?.length ? `${m.answeredInBrowser.length} of its data requests were answered in the browser (${m.answeredInBrowser.slice(0, 3).join(', ')}${m.answeredInBrowser.length > 3 ? ', …' : ''}): that data is the app's own mock, not synthesized` : 'no data request was answered in the browser'}`);
  };
  const states = [];
  // Where each route's first render ended, signed out and signed in (kept or
  // not): a route that only redirects shows nothing of its own, and coverage
  // names it with where it went (engine/static/coverage-from-run.mjs).
  const landings = [];
  // (A broken landing keeps what broke it: its first errors and where the
  // page threw, so the code that read it can be found in the bundle.)
  const landingOf = (route, auth, m) => ({ route, auth, at: m.at, ...(m.signIn && { signIn: true }), ...((m.errors?.length || (m.textLength ?? 0) < 20) && { broken: true, ...(m.errors?.length && { errors: m.errors.slice(0, 2).map((e) => String(e).slice(0, 200)) }), ...(m.thrownAt?.length && { thrownAt: m.thrownAt.slice(0, 2) }), ...(!m.errors?.length && { textLength: m.textLength ?? 0 }) }) });
  const storageKeys = new Set();
  const storageLayers = {};

  // (cookie:* = the page read document.cookie; a session cookie the server
  // reads is cookie:<name>, see server-probe.mjs.)
  // Signed in, the stored keys the app's sign-in check reads hold a value, and
  // no others. Until the first signed-in page is seen, that is every key read
  // (the session can't be told apart yet); then it is decided once
  // (decideSession) and later keys (a list's column settings, a scroll
  // position) stay the app's default: unset, as for anyone who just signed in.
  // A value planted in such a key isn't a login; it is data the app trusts,
  // and a synthesized one can break the page (react-admin's column ranks).
  let session = null;
  // Stored keys a render used as the host of its own requests: the app's
  // server address. Planted, it names a server that doesn't exist (Vikunja
  // throws "Invalid client API URL"), so from the render that shows it on,
  // it is never planted: not while the session is still undecided either,
  // where the throw would be "repaired" by changing the session's own data.
  const addresses = new Set();
  let sessionSearched = false;
  const storageFor = (auth) => (auth ? (session ?? [...storageKeys].filter((k) => k !== 'cookie:*' && !signsOut.has(k))).slice().sort() : null);
  // The session is the smallest set of stored keys the page is still signed
  // in with. One key at a time, in order: a key goes if, without it (the
  // others as decided so far), the page is still not the signed-out page and
  // throws nothing the full world doesn't. Signed out = a signed-out render
  // of the route (same place, same structure; rendered twice, since a page
  // that is still loading has another structure), or a page that lost most
  // of the code being signed in reached. The page counts as signed in only
  // if, with every key, it reaches more code than two signed-out renders
  // differ by: otherwise it is decided on a later route. A stored value the
  // page used as the host of its own requests is the app's server address:
  // planted, it names a server that doesn't exist, so it is never part of
  // the session.
  // (`left`: the renders the pass has left, START_LEARN_RENDERS on a start
  // page: its session is decided within them. Too few for the three it
  // starts with, it is decided on a later route; spent while keys are tried
  // one by one, the keys not tried stay in the session, provisional, and are
  // tried on later routes' passes (refineSession).)
  let provisional = new Set();
  // (The page with `all` planted against two signed-out renders of it: null
  // when that tells nothing, else whether a world is signed out.)
  // Stored keys whose presence signs the page out (a "logged out" flag):
  // planted with the rest, the page is signed out however the others are
  // set. Found when every key planted is signed out, a group of keys at a
  // time, halved toward the one that, left out, lets the page in; left out
  // of every signed-in world from then on.
  const signsOut = new Set();
  async function withoutFlags(route, all, full0, outs, render, left) {
    const outBlocks = new Set(outs.flatMap((o) => [...o.blocks]));
    const noise = [...outBlocks].filter((b) => !outs.every((o) => o.blocks.has(b))).length;
    // (Left out, the page goes further than signed out: it reaches code no
    // signed-out render does (it decodes the token the flag kept it from),
    // whether or not it is signed in yet: the token's claims may still be
    // learned, from the code the flag hid.)
    const signedIn = (m) => !m.crashed && [...m.blocks].filter((b) => !outBlocks.has(b) && !full0.blocks.has(b)).length > noise;
    let group = all, found = null;
    while (group.length && left() > 0) {
      const half = group.length > 1 ? group.slice(0, group.length >> 1) : group;
      const m = await render(all.filter((k) => !half.includes(k)));
      if (signedIn(m)) { if (half.length === 1) { found = half[0]; break; } group = half; continue; }
      if (group.length === 1) break;
      // (Not in the first half: in the second, if anywhere.)
      group = group.slice(group.length >> 1);
      if (group.length === 1) {
        const m2 = await render(all.filter((k) => k !== group[0]));
        if (signedIn(m2)) found = group[0];
        break;
      }
    }
    if (!found) return null;
    signsOut.add(found);
    log(`    ${found}: planted, it keeps the page signed out (a "logged out" flag: left out, the page reaches code it didn't), left out of every signed-in world`);
    return all.filter((k) => k !== found);
  }
  async function signInJudge(route, all0, render, left = () => Infinity) {
    let all = all0.filter((k) => !signsOut.has(k));
    let [full, ...outs] = await Promise.all([render(all), render(null), render(null)]);
    if (!full.crashed && !outs.some((o) => o.crashed) && outs.some((o) => o.at === full.at && o.signature === full.signature)) {
      const fewer = await withoutFlags(route, all, full, outs, render, left);
      if (fewer) { all = fewer; full = await render(all); }
    }
    // (A render that crashed, its browser out of memory, measured nothing:
    // not a signed-out page. Decided on a later route.)
    if (full.crashed || outs.some((o) => o.crashed)) { log(`    session: undecided on ${route} (a render crashed: ${[full, ...outs].find((x) => x.crashed).errors[0]?.slice(0, 80)})`); return null; }
    const outBlocks = new Set(outs.flatMap((o) => [...o.blocks]));
    const noise = [...outBlocks].filter((b) => !outs.every((o) => o.blocks.has(b))).length;
    const gained = [...full.blocks].filter((b) => !outBlocks.has(b));
    // (A full world that throws, e.g. on a planted list setting, ran its
    // error path: the code it gained isn't what signing in reaches, so only
    // place and structure tell signed out apart, and a key whose absence
    // ends the throw goes.)
    const signedOut = (m) => m.crashed || outs.some((o) => o.at === m.at && o.signature === m.signature)
      || (!full.thrown.length && gained.filter((b) => !m.blocks.has(b)).length * 2 > gained.length);
    if (signedOut(full) || gained.length <= noise) { log(`    session: undecided on ${route} (${signedOut(full) ? `every stored key planted, the page is still signed out (at ${full.at})` : `signed in reaches ${gained.length} blocks, no more than two signed-out renders differ by`})`); return null; }
    const out = (m) => signedOut(m) || m.thrown.some((e) => !full.thrown.includes(e));
    out.keys = all;
    return out;
  }
  // (`keys` tried out of `kept` while the pass has renders left, a group at
  // a time: a group the page is signed in without goes whole, one it isn't
  // is halved. One key needed of 24 takes about ten renders, not 24. The
  // keys not tried are returned.)
  async function tryKeys(keys, kept, out, render, left) {
    const groups = keys.length ? [keys] : [];
    while (groups.length) {
      if (left() <= 0) return { kept, untried: groups.flat() };
      const g = groups.shift();
      const trial = kept.filter((x) => !g.includes(x));
      if (!out(await render(trial))) kept = trial;
      else if (g.length > 1) groups.unshift(g.slice(0, g.length >> 1), g.slice(g.length >> 1));
    }
    return { kept, untried: [] };
  }
  // (Session values chosen by rendering were judged with those keys in:
  // they are searched again. Not those the app's own comparisons named:
  // that evidence is in its code, whichever keys were planted. Reset, a
  // Vikunja token's id and type ended typed "none" though 3 and 1 came
  // from its comparisons.)
  const searchSessionAgain = () => { for (const [k, f] of shapes.fields) if (/^opens the session/.test(f.evidence)) shapes.fields.set(k, { ...f, evidence: 'none', contexts: [] }); };
  // (A session decision's renders, counted by itself: the budget it was
  // given less the renders it asked for. Not the run's render count: breadth
  // first, other routes render at the same time (2.4 at once on Mealie), and
  // its three judging renders read as 14 of its 15, every key left untried,
  // the session undecided (slot 129).)
  function ownRenders(route, left) {
    const budget = left();
    let used = 0;
    return { render: (storage) => { used++; return renderer.render(route, worldOf({ storage }), { cache: false, probe: true }); }, left: () => budget - used };
  }
  async function decideSession(route, keys = null, left = () => Infinity) {
    if (session) return false;
    const all = keys ?? storageFor(true);
    // (Signed in by server data alone, serverdata.js: no stored key to decide.)
    if (!all.length) return false;
    if (left() < 3) { log(`    session: undecided on ${route} (the pass's ${START_LEARN_RENDERS} renders spent: decided on a later route)`); return false; }
    const own = ownRenders(route, left), render = own.render;
    left = own.left;
    const out = await signInJudge(route, all, render, left);
    if (!out) return false;
    for (const k of all.filter((x) => addresses.has(x))) log(`    signed in without ${k}: the page used its value as the host of its own requests (a server address)`);
    const candidates = out.keys.filter((k) => !addresses.has(k));
    const tried = await tryKeys(candidates, candidates, out, render, left);
    const kept = tried.kept;
    provisional = new Set(tried.untried);
    // (No key needed to be signed in is a contradiction, signed out being
    // no keys at all: the renders disagreed. Decided on a later route.)
    if (!kept.length) { log(`    session: undecided on ${route} (signed in without any stored key: the renders disagree)`); return false; }
    session = kept;
    log(`    session: ${kept.filter((k) => !provisional.has(k)).join(', ') || 'none'}${provisional.size ? `, provisional: ${[...provisional].join(', ')} (untried, the pass's ${START_LEARN_RENDERS} renders spent: tried on later routes)` : ''} (${all.length - kept.length} of ${all.length} stored keys left unset: the page is signed in without them)`);
    const changed = kept.length < all.length;
    if (changed) searchSessionAgain();
    return changed;
  }
  // The session's provisional keys, tried on a later route's signed-in pass
  // within its renders (`left`), until none is left: the session is decided.
  async function refineSession(route, left) {
    if (!session || !provisional.size || left() < 4) return false;
    const own = ownRenders(route, left), render = own.render;
    left = own.left;
    const out = await signInJudge(route, session, render, left);
    if (!out) return false;
    const before = session.length;
    const tried = await tryKeys([...provisional], session, out, render, left);
    session = tried.kept;
    provisional = new Set(tried.untried);
    log(`    session: ${session.filter((k) => !provisional.has(k)).join(', ') || 'none'}${provisional.size ? `, provisional: ${provisional.size} keys untried (tried on later routes)` : ' (decided)'}; ${before - session.length} provisional keys left unset on ${route}`);
    const changed = session.length < before;
    if (changed) searchSessionAgain();
    return changed;
  }
  // (A route whose guard lets only some users in, readGuard: the fields that
  // let them in, set for that route alone.)
  const guardFlips = new Map();
  const flipped = (route, source) => { const w = source.clone(); for (const f of guardFlips.get(route)) w.setAt(f.endpoint, f.path, f.value); return w; };
  // A session the app's code names: stored keys the contract knows the app
  // keeps, named as signing in (Twenty's isCookieAuthActiveState, an atom
  // false by default). The contract is the evidence: they are the session,
  // planted with the contract's values (a flag set), with no comparison
  // renders and nothing searched (Twenty's search of every stored key spent
  // 10 min and decided nothing; judging the named keys by rendering, 6 min,
  // slot 36). The search is for when no key is named.
  // (The keys the contract names as signing in: those renders have seen
  // the app read, and those its code reads, before any render reads them:
  // Twenty's first route, signed out, never read isCookieAuthActiveState,
  // and signed in never came first (slot 34).)
  const namedKeys = () => (contract ? [...new Set([...storageFor(true), ...(contract.storedIds?.() ?? [])])].filter((id) => !addresses.has(id) && signsIn(id) && contract.stored(id)).sort() : []);
  function sessionFromContract() {
    if (session || !contract) return false;
    const keys = namedKeys();
    if (!keys.length) return false;
    for (const id of keys) if (contract.stored(id).type === 'boolean' && isPlaceholder(shapes.get(`storage:${id}`))) shapes.setAt(`storage:${id}`, '', true);
    session = keys;
    return true;
  }
  const worldOf = (scope, source = shapes, override = null) => ({ bodies: (guardFlips.has(scope.route) ? flipped(scope.route, source) : source).bodies(), storage: scope.storage?.filter((k) => !addresses.has(k)) ?? null, override, ...(serverData && (scope.auth || serverData.signedOut) && { serverData: serverWorld(scope) }) });
  // (Signed in, the session fields are mocked like the rest; signed out, they are the ones a server with no one signed in answers null.)
  const serverWorld = (scope) => { const { signedOut, ...sd } = serverData; return { ...sd, boot: bootFor(scope.route, start), ...(!scope.auth && { signedOut }) }; };
  // (Sinks where the app cloned data the probe records: logged once each,
  // so reads on the copies, which aren't traced, aren't lost silently.)
  const clonedAt = new Set();
  const noteCloned = (m) => { for (const sink of Object.keys(m?.cloned ?? {})) if (!clonedAt.has(sink)) { clonedAt.add(sink); log(`    cloned at ${sink}: the app copied data the probe records; reads on the copy aren't traced (a structuredClone is traced again)`); } };
  // (A string-only or number-only method the app called on an unknown, in
  // any render the run makes, types that field in the run's world at once
  // (shape.js record, typeHint): it is the field's type whatever world showed
  // it. Recorded only by the learning loop, a field it never reached stayed a
  // marker object: Vikunja's projects' hex_color, read by the sidebar of
  // every signed-in page, was never in a learned render, and 40 of a short
  // run's 82 states showed "e.hex_color.startsWith is not a function", slot 149.)
  // (Returns how many of those fields the world now types: the render saw
  // them unknown, so it is out of date. A pass-0 batch's routes take their
  // world when they start: one typed by another route's render while they
  // queued still showed the throw, slot 151.)
  const hinted = (m) => {
    let n = 0;
    for (const e of m?.missing?.app ?? []) {
      const [endpoint, path, prop] = split(e);
      if (!typeHint(prop)) continue;
      shapes.record(e);
      if (!isPlaceholder(shapes.at(endpoint, path))) n++;
    }
    return n;
  };
  const absorb = (m) => {
    noteCloned(m);
    hinted(m);
    m.storage.forEach((k) => storageKeys.add(k));
    Object.assign(storageLayers, m.storageLayers);
    for (const k of m.addressKeys ?? []) addresses.add(k.replace(/^storage:/, ''));
  };
  // Numbers the app put in its requests for an endpoint, in a given render.
  const requestNumbers = (m, endpoint) => m.numbers[endpoint] ?? [];

  // Fields a library read from a known object: kept as fields only if a value
  // put there reaches the page (e.g. a form library filling inputs from it).
  // A property library code looks up on more than one object of one
  // payload (a framework checking every object it walks, nested ones too,
  // for its own markers) is the library's protocol, not a field: it isn't
  // tried, in any payload. (A library reading the same property on objects
  // of different payloads, e.g. a form library reading a user's fields from
  // a stored login and from an endpoint, is reading fields.)
  async function confirmLibraryReads(scope, world, m) {
    const objects = new Map();
    for (const e of m.missing.other) {
      const [endpoint, path, prop] = split(e);
      if (prop) objects.set(`${endpoint}|${prop}`, (objects.get(`${endpoint}|${prop}`) ?? new Set()).add(path));
    }
    // (A property known as a field is not rejected: knownField, below.)
    for (const [k, paths] of objects) if (paths.size > 1 && !knownField(k.slice(k.lastIndexOf('|') + 1))) world.rejected.add(`*|${k.slice(k.lastIndexOf('|') + 1)}`);
    const tries = [];
    for (const e of m.missing.other) {
      if (world.rejected.has(e)) continue;
      const [endpoint, path, prop] = split(e);
      if (!prop || prop.startsWith('@') || protocolField(endpoint, path, prop)) continue;
      if (world.rejected.has(`*|${prop}`)) { world.rejected.add(e); continue; }
      const node = world.at(endpoint, path);
      // (A stored session nothing but a library has read yet is still an
      // unknown: the library's reads of its fields are what to try.)
      const unknownSession = isPlaceholder(node) && !path && (endpoint.startsWith('storage:') || endpoint.startsWith('decoded:'));
      if (!node || typeof node !== 'object' || Array.isArray(node) || (isPlaceholder(node) && !unknownSession) || prop in node) continue;
      tries.push(e);
    }
    // A value is used if it reaches the page, or the library decodes it (a
    // token an SDK checks), or, in a stored session (whose fields an SDK
    // hands to the app), app code reads into it.
    const session = (endpoint) => endpoint.startsWith('storage:') || endpoint.startsWith('decoded:');
    const shown = await Promise.all(tries.map(async (e) => {
      const [endpoint, path, prop] = split(e);
      const fieldPath = path ? `${path}.${prop}` : prop;
      const key = `${endpoint}|${fieldPath}`;
      const trial = world.clone();
      trial.record(e);
      trial.setAt(endpoint, fieldPath, markerOf(key));
      const t = await renderer.render(scope.route, worldOf(scope, trial));
      if (t.sinks[markerOf(key)] || t.encoded?.includes(key)) return true;
      if (!session(endpoint)) return false;
      const obj = world.clone();
      obj.record(e);
      obj.setAt(endpoint, fieldPath, 'object');
      const o = await renderer.render(scope.route, worldOf(scope, obj));
      return o.missing.app.some((x) => x.startsWith(`${key}|`) && !x.endsWith(`|${OBJECT_SENTINEL}`)) || o.touched.app.some((x) => x.startsWith(`${key}.`) && !x.endsWith('|.@text'));
    }));
    const confirmed = [];
    tries.forEach((e, i) => {
      if (!shown[i]) return world.rejected.add(e);
      const [endpoint, path, prop] = split(e);
      world.record(e);
      world.viaLibrary.add(`${endpoint}|${path ? `${path}.${prop}` : prop}`);
      confirmed.push(e);
    });
    if (confirmed.length) debug(`    library reads shown on the page: ${confirmed.join(', ')}`);
    return confirmed;
  }

  // Render a world until it stops changing: record what the app reads,
  // confirm what libraries read. With fill (async, fields -> sets them),
  // newly reached unknowns are filled in so the world is complete before it
  // is judged.
  // A token's time claims are dates by definition (RFC 7519 NumericDate,
  // seconds since 1970): a session the app checks is valid now, issued now
  // and expiring in a year. (A marker there reads as expired: the app
  // compares it with the clock, not with a constant the search could find.)
  // They are set as soon as they are read, not searched: a search that
  // spends its time budget first would leave the session expired. A token
  // is a payload decoded out of a field, or a stored value the app split as
  // a JWT (Vikunja's localStorage token).
  const timeClaim = (f) => (f.endpoint.startsWith('decoded:') || storageLayers[f.endpoint]?.includes('jwt')) && Object.hasOwn(TOKEN_TIMES, f.path);
  const setClaims = (world, open, ctx) => {
    const claims = open.filter(timeClaim);
    for (const f of claims) {
      const v = TOKEN_TIMES[f.path](Math.floor(Date.now() / 1000));
      f.set(v);
      register(world, f.key, { type: 'number', value: v, evidence: 'a token time claim (RFC 7519)' }, ctx);
    }
    return claims.length;
  };
  async function settle(scope, world, budget, { fill = null } = {}) {
    const learned = [], confirmed = [], history = [];
    let m;
    for (let i = 0; i < budget; i++) {
      m = await renderer.render(scope.route, worldOf(scope, world));
      absorb(m);
      history.push(m);
      let changed = encode(world, m, scope.ctx);
      protocolOf(world, m);
      for (const e of m.missing.app) if ((typeHint(split(e)[2]) || !world.rejected.has(`*|${split(e)[2]}`)) && world.record(e)) { learned.push(e); changed = true; }
      if (setClaims(world, world.open(m, scope.ctx, { placeholdersOnly: true, declared }), scope.ctx)) changed = true;
      if (changed) continue;
      const lib = await confirmLibraryReads(scope, world, m);
      if (lib.length) { learned.push(...lib); confirmed.push(...lib); continue; }
      if (!fill) break;
      const fresh = world.open(m, scope.ctx, { placeholdersOnly: true, declared });
      if (!fresh.length) break;
      await fill(fresh);
    }
    return { m, learned, confirmed, history };
  }

  // A field whose marker the app decodes (splits as a JWT, base64-decodes)
  // holds an encoded payload: it gets a sentinel, and what the app parses
  // out of it is the payload "decoded:<endpoint> > <path>", learned like any
  // other (the probe traces the decoding, as for a stored value).
  const decodedId = (key) => `decoded:${key.replace('|', ' > ')}`;
  function encode(world, m, ctx) {
    let changed = false;
    for (const key of m.encoded ?? []) {
      if (world.fields.get(key)?.type === 'encoded') continue;
      const [endpoint, path] = split(key);
      if (world.at(endpoint, path) === undefined) continue;
      const id = decodedId(key);
      world.setAt(endpoint, path, cookieSentinel(id));
      world.get(id);
      register(world, key, { type: 'encoded', value: cookieSentinel(id), evidence: `decoded by the app (${id})` }, ctx);
      debug(`    ${key}: encoded payload, decoded as ${id}`);
      changed = true;
    }
    return changed;
  }

  // A framework's own protocol reads (Vue checking __v_isRef on everything it
  // makes reactive) look like app reads when no source map tells library
  // code apart. Seen from where they happen: one call site looking up the
  // same missing property at several depths of a payload is walking values
  // generically, not reading a field (code reading a field reads it where
  // that field is; a shared fetch helper reads `items` at roots only). Such
  // a property is rejected in every payload.
  // (Across the whole run: a framework looks a property up on whatever values
  // exist yet, and deeper values appear render by render.)
  // (Never a property the run already knows is a field: the contract declares
  // it, the page printed a value put there, or the value is the route's. An
  // app's own helper walking a tree (Vikunja finding a project by id among
  // child projects) reads one field at every depth from one call site; taken
  // for a protocol, id was pruned from every payload, every signed-in page
  // said "Project response is missing an id", and the run scored 11 where it
  // had 43; whether it happened hung on which route was learned first, slot
  // 192.)
  const FIELD_EVIDENCE = /^(contract: |printed as text by the page|marker in |equal to the route)/;
  const knownField = (prop) => [...shapes.fields].some(([k, f]) => FIELD_EVIDENCE.test(f.evidence ?? '') && k.slice(k.indexOf('|') + 1).split(/\.|\[\]/).filter(Boolean).pop() === prop);
  const bySite = new Map();
  function protocolOf(world, m) {
    for (const e of m.missing.app) {
      const [endpoint, path, prop] = split(e);
      if (!prop || prop.startsWith('@')) continue;
      for (const site of m.sites?.[e] ?? []) {
        const k = `${site}|${prop}`;
        if (!bySite.has(k)) bySite.set(k, { prop, depths: new Set() });
        bySite.get(k).depths.add(path ? path.split(/\.|\[\]/).filter(Boolean).length + (path.match(/\[\]/g)?.length ?? 0) : 0);
      }
    }
    for (const b of bySite.values()) {
      if (b.depths.size >= PROTOCOL_DEPTHS && !world.rejected.has(`*|${b.prop}`) && !knownField(b.prop)) {
        world.rejected.add(`*|${b.prop}`);
        shapes.rejected.add(`*|${b.prop}`);
        // (What was learned of it before it was recognised goes.)
        world.prune(b.prop);
        if (world !== shapes) shapes.prune(b.prop);
        debug(`    protocol read (one call site, depths ${[...b.depths].sort().join(',')}): ${b.prop}`);
      }
    }
  }

  const register = (world, key, d, ctx) => {
    const old = world.fields.get(key);
    // (What was observed about the field elsewhere stays: the kinds of
    // element its text landed in, its use as a list element's identity.)
    world.fields.set(key, {
      type: d.type, value: d.value, evidence: d.evidence, alternatives: d.alternatives ?? [], contexts: [...(old?.contexts ?? []), ctx],
      ...(d.equivalent && { equivalent: d.equivalent }),
      ...((d.at ?? old?.at) && { at: [...new Set([...(old?.at ?? []), ...(d.at ?? [])])].sort() }),
      ...(old?.identity && { identity: old.identity }), ...(old?.identityTried && { identityTried: old.identityTried }),
    });
  };

  // One candidate value for field f, in its own copy of the world. The world
  // is learned until it stops changing, including the types of anything the
  // value opens (a list's elements, an object's fields, an endpoint fetched
  // only in that world), so it is judged complete. A structure nothing reads
  // into is invalid without going further.
  async function tryCandidate(scope, world0, f, c, depth) {
    const world = world0.clone();
    world.setAt(f.endpoint, f.path, c.value);
    let evidence = null;
    if (c.kind === 'list' || c.kind === 'object') {
      const s = await settle(scope, world, LOOKAHEAD_BUDGET);
      evidence = structureEvidence(c.kind, f.endpoint, f.path, s.history, s.confirmed);
      // A list only a framework walks (a template loop over it, no app read
      // of its elements) is a list if a value put in its element reaches the
      // page; the element is typed by where it landed.
      if (!evidence && c.kind === 'list') {
        const elem = `${f.path}[]`;
        const trial = world.clone();
        trial.setAt(f.endpoint, elem, markerOf(`${f.endpoint}|${elem}`));
        const t = await renderer.render(scope.route, worldOf(scope, trial));
        // (Printed in quotes, the list was shown as JSON text, as Vue shows
        // any value it is given: Vikunja's user name as ["zq1x"]. That is
        // text, not a list something shows the elements of.)
        const printed = !!t.printed?.[markerOf(`${f.endpoint}|${elem}`)];
        const sink = !printed && t.sinks[markerOf(`${f.endpoint}|${elem}`)];
        if (sink) {
          evidence = 'a library shows its elements';
          const type = SINK_TYPE[sink];
          world.setAt(f.endpoint, elem, VALUES[type](1));
          register(world, `${f.endpoint}|${elem}`, { type, value: VALUES[type](1), evidence: `marker in ${sink}`, at: t.sinkAt?.[markerOf(`${f.endpoint}|${elem}`)] }, scope.ctx);
        }
      }
      if (!evidence) return { ...c, m: s.m, evidence, world };
    }
    const m = await learnWorld(scope, world, depth + 1);
    return { ...c, m, evidence, world, sink: c.kind === 'text' ? m.sinks[c.value] : null };
  }

  // The served scripts, for finding comparisons at read sites.
  const scripts = new Map();
  const scriptText = (url) => { if (!scripts.has(url)) scripts.set(url, fetch(url).then((r) => (r.ok ? r.text() : null)).catch(() => null)); return scripts.get(url); };
  const offsetOf = (src, line, col) => { let o = 0; for (let l = 1; l < line; l++) { o = src.indexOf('\n', o) + 1; if (!o) return -1; } return o + col - 1; };

  // What the app compares each field with where it reads it (compare.js):
  // literals from the code, other expressions evaluated by the debugger in
  // the reading frame. Map field handle -> candidate values.
  // A field compared with one member of an object (`type !== AUTH.LINK_SHARE`)
  // is a value of that enum: its other members are candidates too. (Vikunja
  // checks `type === USER` on a copy of the token the probe doesn't see, so
  // only the LINK_SHARE comparison names the enum.) An enum: 2 to 16
  // members, each a distinct number or text.
  const EQUALITY = new Set(['===', '!==', '==', '!=']);
  const ENUM_MEMBER = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.[A-Za-z_$][\w$]*$/;
  const enumValues = (o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return [];
    const vs = Object.values(o);
    return vs.length >= 2 && vs.length <= 16 && vs.every((v) => typeof v === 'number' || typeof v === 'string') && new Set(vs).size === vs.length ? vs : [];
  };
  async function compared(scope, world, fields, m) {
    const probes = [];
    for (const f of fields) {
      const prop = f.path.split('.').pop().replace(/\[\]/g, '');
      if (!prop) continue;
      for (const c of m.sites?.[f.key] ?? []) {
        const [url, line, col] = c.split('|');
        const src = await scriptText(url);
        const at = src ? offsetOf(src, Number(line), Number(col)) : -1;
        if (at < 0) continue;
        const cmps = comparisonsAt(src, at, prop);
        const enums = [...new Set(cmps.filter((x) => EQUALITY.has(x.op) && !x.typeof).map((x) => x.expr.match(ENUM_MEMBER)?.[1]).filter(Boolean))];
        if (cmps.length) probes.push({ f, url, line: Number(line), col: Number(col), cmps, enums, exprs: [...cmps.map((x) => x.expr), ...enums] });
      }
    }
    if (!probes.length) return new Map();
    const needs = probes.filter((p) => p.cmps.some((x) => !literal(x.expr).ok));
    const got = needs.length ? await renderer.inspect(scope.route, worldOf(scope, world), { probes: needs }) : { values: [] };
    const evaluated = new Map();
    needs.forEach((p, i) => p.exprs.forEach((x, k) => evaluated.set(k < p.cmps.length ? p.cmps[k] : `${p.url}|${p.line}|${p.col}|${x}`, got.values[i]?.[k])));
    const out = new Map();
    for (const p of probes) {
      const vals = candidatesFrom(p.cmps, (x) => { const l = literal(x.expr); return l.ok ? l.value : evaluated.get(x); });
      for (const e of p.enums) for (const v of enumValues(evaluated.get(`${p.url}|${p.line}|${p.col}|${e}`))) if (!vals.some((x) => Object.is(x, v))) vals.push(v);
      if (vals.length) out.set(p.f, [...new Set([...(out.get(p.f) ?? []), ...vals])]);
      debug(`    ${p.f.key}: compared with ${p.cmps.map((x) => `${x.typeof ? 'typeof ' : ''}${x.op} ${x.expr}`).join(', ')} -> ${JSON.stringify(vals)}`);
    }
    return out;
  }

  // Checks that must all pass (a token's type and its expiry) can't be met
  // one field at a time: the values the fields are compared with are tried
  // together, every combination up to a budget, and the combination that
  // runs the most app code is kept. The app's own code named these values,
  // so they decide the fields unless they measurably lose: run less app
  // code than the world as it stands by more than that world's own spread
  // over repeated renders (a slow or loaded page measures differently each
  // time; noise doesn't veto evidence).
  const kindOfValue = (v) => (v === null ? 'nothing' : typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'text');
  // (decided: the contract's decision for a field, kept as its evidence.)
  async function together(scope, world, cands, decided = null) {
    const fields = [...cands.keys()];
    const lists = fields.map((f) => cands.get(f));
    const combos = [];
    const walk = (i, acc) => { if (combos.length >= COMPARE_BUDGET) return; if (i === fields.length) { combos.push(acc); return; } for (const v of lists[i]) walk(i + 1, [...acc, v]); };
    walk(0, []);
    const bases = await Promise.all([0, 1].map(() => renderer.render(scope.route, worldOf(scope, world), { cache: false })));
    const sizes = bases.map((b) => b.blocks.size);
    const spread = Math.max(...sizes) - Math.min(...sizes);
    const base = bases[0];
    // (Each combination is learned until it stops changing before it is
    // judged: a mode the session opens fetches what the app needs there.)
    const tries = await Promise.all(combos.map(async (vals) => {
      const w = world.clone();
      fields.forEach((f, i) => w.setAt(f.endpoint, f.path, vals[i]));
      return { vals, w, m: (await settle(scope, w, LOOKAHEAD_BUDGET)).m };
    }));
    const best = pickSession(tries);
    debug(`    together tries: ${tries.map((t) => `${JSON.stringify(t.vals)} ${t.m.blocks.size} at ${t.m.at}${t.m.thrown?.length ? ` threw ${t.m.thrown[0].slice(0, 60)}` : ''}`).join(' | ')}`);
    if (!best || best.m.blocks.size < Math.min(...sizes) - spread) {
      debug(`    compared values together lose: ${best ? best.m.blocks.size : 'all crashed'} blocks against ${sizes.join('/')}`);
      return new Set();
    }
    world.adopt(best.w);
    fields.forEach((f, i) => {
      const v = best.vals[i];
      f.set(v);
      const d = decided?.get(f.key);
      register(world, f.key, d ? { ...d, value: v, alternatives: lists[i].filter((x) => !Object.is(x, v)) } : { type: kindOfValue(v), value: v, evidence: 'compared with in app code', alternatives: lists[i].filter((x) => !Object.is(x, v)) }, scope.ctx);
    });
    debug(`    compared values together: ${fields.map((f, i) => `${f.key} = ${JSON.stringify(best.vals[i])}`).join(', ')} (${best.m.blocks.size} blocks against ${sizes.join('/')})`);
    return new Set(fields);
  }

  // A session gates the app behind checks of several of its fields at once
  // (a token valid AND a record with an id). Decided one field at a time,
  // with the others unknown, no single value passes them. So, once per
  // round: each session field (stored or decoded) is tried with each
  // candidate value, the others as they now stand, and a value is kept if
  // it runs more app code without errors of its own (one pass, in field order).
  const sessionPayload = (endpoint) => endpoint.startsWith('storage:') || endpoint.startsWith('decoded:');
  async function climb(scope, world, fields, cands) {
    const decided = new Set();
    let base = await renderer.render(scope.route, worldOf(scope, world));
    for (const f of fields) {
      // (Leaves only: a payload's root and structures are what decoding and reads made them.)
      const current = f.get();
      // (Nor a field the app's own comparisons decided: a single render's
      // gain doesn't overrule that evidence.)
      if (!sessionPayload(f.endpoint) || !f.path || world.fields.get(f.key)?.type === 'encoded' || world.fields.get(f.key)?.evidence === 'compared with in app code' || (current && typeof current === 'object')) continue;
      // (The values compared with, in a fixed order: read sites are seen in
      // the order code ran, which async work changes.)
      const compared = [...(cands.get(f) ?? [])].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
      const values = [...compared, ...candidates(markerOf(f.key)).filter((c) => !['list', 'object'].includes(c.kind)).map((c) => (c.kind === 'text' ? VALUES.text(1) : c.value))]
        .filter((v, i, all) => !Object.is(v, current) && all.findIndex((x) => Object.is(x, v)) === i);
      // A field the app reads only for presence, with a default for when it
      // is absent (Vikunja's c.value = t.sid ?? null), opens the session with
      // any value: the first candidate that is a value (not nothing, not
      // false), fixed, whatever the world the search built around it. No
      // render decides it: how much code one runs depends on that world, and
      // three runs kept three sids.
      const { kinds, where } = await usageOf(f, base);
      if (kinds.has('present') && [...kinds].every((k) => k === 'present' || k === 'flag')) {
        const v = values.find((x) => x !== null && x !== undefined && x !== false);
        if (v !== undefined) {
          f.set(v);
          register(world, f.key, { type: kindOfValue(v), value: v, evidence: `read for presence in app code (${where}): any value` }, scope.ctx);
          debug(`    session: ${f.key} = ${JSON.stringify(v)} (read for presence at ${where})`);
          decided.add(f);
          continue;
        }
      }
      // (Past the sign-in wall, the session is frozen: no value is picked by
      // rendering, pickValue.)
      if (!base.signIn) continue;
      const tries = await Promise.all(values.map(async (v) => {
        const w = world.clone();
        w.setAt(f.endpoint, f.path, v);
        return { v, m: await renderer.render(scope.route, worldOf(scope, w)) };
      }));
      // (Errors are allowed: past the gate, the app reads data not typed yet.)
      const best = pickValue(tries, base);
      if (!best) continue;
      f.set(best.v);
      const d = world.fields.get(f.key);
      register(world, f.key, { type: kindOfValue(best.v), value: best.v, evidence: 'opens the session (gets past the sign-in page)', alternatives: [...new Set([...(d?.alternatives ?? []), current].filter((x) => !Object.is(x, best.v)))] }, scope.ctx);
      debug(`    session: ${f.key} = ${JSON.stringify(best.v)} (+${best.m.blocks.size - base.blocks.size} blocks)`);
      decided.add(f);
      base = best.m;
    }
    return decided;
  }

  // Type the open fields of a world, in rounds: a field that showed nothing
  // may become observable once its siblings are typed, so fields left
  // without evidence are tried again for as long as a round decides
  // something with evidence.
  // A search ends when a whole round of it (every candidate world of every
  // field it was typing, learned) reached no app code the route hadn't
  // reached before: searching on would only repeat what it has seen. (Within
  // a round, most candidate worlds add nothing; only the round is judged.)
  // A search also ends after SEARCH_ROUNDS whole rounds: a budget counted
  // in work, the same in every run (a budget in seconds ends it wherever a
  // loaded machine or a slow site has got to: three Vikunja runs typed 39,
  // 43 and 32 fields).
  const roundStart = new Map();
  const roundsDone = new Map();
  function checkRound(scope, depth) {
    if (depth !== 0 || !renderer.seen) return;
    const before = roundStart.get(scope.ctx);
    roundStart.set(scope.ctx, renderer.seen.size);
    if (before !== undefined && renderer.seen.size === before) throw new Stalled(`a round of the search reached no new app code (${renderer.seen.size} blocks)`);
    const n = (roundsDone.get(scope.ctx) ?? 0) + 1;
    roundsDone.set(scope.ctx, n);
    if (n > SEARCH_ROUNDS) throw new Stalled(`its ${SEARCH_ROUNDS} rounds are done`);
  }

  async function infer(scope, world, open, depth) {
    setClaims(world, open, scope.ctx);
    let pending = open.filter((f) => !timeClaim(f));
    while (pending.length) {
      checkRound(scope, depth);
      // Pass 1: one marker per field, one render: fields whose marker lands
      // on the page are typed by where it landed.
      for (const f of pending) f.set(markerOf(f.key));
      const m = await renderer.render(scope.route, worldOf(scope, world));
      encode(world, m, scope.ctx);
      const hidden = [];
      for (const f of pending) {
        if (world.fields.get(f.key)?.type === 'encoded') continue;
        const sink = m.sinks[markerOf(f.key)];
        if (!sink) { hidden.push(f); continue; }
        const type = SINK_TYPE[sink];
        f.set(VALUES[type](1));
        register(world, f.key, { type, value: VALUES[type](1), evidence: `marker in ${sink}`, at: m.sinkAt?.[markerOf(f.key)], alternatives: contractText.get(f.key)?.alternatives }, scope.ctx);
        debug(`    ${'  '.repeat(depth)}${f.key}: ${type} (marker in ${sink})`);
      }
      if (!hidden.length) return;
      // (What the hidden fields are compared with, where they're read: tried together below.)
      const cands = depth === 0 ? await compared(scope, world, hidden, m) : new Map();
      // (A field whose property was recognised as a framework's protocol
      // during the round isn't decided: it isn't a field.)
      const protocolKey = (key) => world.rejected.has(`*|${key.slice(key.indexOf('|') + 1).split(/\.|\[\]/).filter(Boolean).pop()}`);
      // The values the app's own code compares fields with are the most
      // specific evidence there is: they're tried first, together, then a
      // session's fields one at a time (climb), and the fields they decide
      // aren't typed blindly below. (A session's checks open the pages
      // behind them; typing the rest there sees more.)
      for (const f of [...cands.keys()]) if (protocolKey(f.key)) cands.delete(f);
      const byComparison = cands.size ? await together(scope, world, cands) : new Set();
      if (depth === 0 && hidden.some((f) => sessionPayload(f.endpoint))) for (const f of await climb(scope, world, hidden.filter((f) => !protocolKey(f.key)), cands)) byComparison.add(f);
      // (Text the contract declares, used in logic only: neutral text, the
      // values it is compared with as alternatives, not searched.)
      for (const f of hidden) {
        const d = contractText.get(f.key);
        if (!d || byComparison.has(f)) continue;
        f.set(VALUES.text(1));
        register(world, f.key, { ...d, type: 'text', value: VALUES.text(1) }, scope.ctx);
        byComparison.add(f);
      }
      // A session's leaves no code evidence typed (the app's comparisons,
      // time claims, presence, usage) keep their marker, as text: which
      // candidate runs the most code there depends on what the search typed
      // before (a Vikunja token's username was 3 in one run, text in
      // another), and the session must come out the same in every run.
      // (Not a payload's root: a stored list is typed by its use.)
      const frozen = depth === 0 ? hidden.filter((f) => sessionPayload(f.endpoint) && f.path && !byComparison.has(f) && world.fields.get(f.key)?.type !== 'encoded') : [];
      for (const f of frozen) {
        register(world, f.key, { type: 'text', value: f.get(), evidence: 'a session field no code evidence types: kept as text' }, scope.ctx);
        debug(`    ${f.key}: text (a session field no code evidence types)`);
      }
      const typing = hidden.filter((f) => !byComparison.has(f) && !frozen.includes(f));
      // Pass 2: fields used in logic only. Every candidate of every field gets
      // its own world, all rendered in parallel against the same siblings
      // (other hidden fields keep their markers), so no decision depends on
      // the order fields are visited.
      search.fields += typing.length;
      debug(`    typing ${typing.length} fields in logic (${typing.length} x ${candidates('x').length} candidate worlds)`);
      // (Fields a batch at a time, in key order, each batch's candidate worlds
      // in parallel. Decisions are applied after the loop, so every field is
      // still judged against the same siblings.)
      const decisions = [];
      let stopped = null;
      for (let b = 0; b < typing.length; b += FIELD_BATCH) {
        const batch = await Promise.all(typing.slice(b, b + FIELD_BATCH).map(async (f) => {
          const deep = f.path.endsWith('[]'.repeat(MAX_LIST_NESTING));
          // (A field the app called a string-only or number-only method on
          // is that type, or absent: typeHint, shape.js record.)
          const hint = world.hints.get(f.key);
          const fits = (c) => !hint || c.kind === 'nothing' || (hint === 'string' ? c.kind === 'text' || c.kind === 'date' : c.kind === 'number');
          const results = await Promise.all(candidates(markerOf(f.key), requestNumbers(m, f.endpoint)).filter((c) => !(deep && c.kind === 'list') && fits(c)).map((c) => tryCandidate(scope, world, f, c, depth)));
          return { f, d: decide(results, { byCoverage: f.endpoint.startsWith('storage:') || f.endpoint.startsWith('decoded:') }), ms: results.map((r) => r.m) };
        }));
        decisions.push(...batch);
        if (depth === 0 && (stopped = staleBatch(scope, m, batch.flatMap((x) => x.ms)))) break;
      }
      for (const { f, d } of decisions) {
        if (protocolKey(f.key)) { world.prune(f.key.slice(f.key.indexOf('|') + 1).split(/\.|\[\]/).filter(Boolean).pop()); continue; }
        // A structure keeps what its world learned inside it.
        f.set(d.type === 'list' || d.type === 'object' ? d.winner.world.at(f.endpoint, f.path) : d.value);
        register(world, f.key, d, scope.ctx);
        debug(`    ${'  '.repeat(depth)}${f.key}: ${d.type} (${d.evidence})${d.alternatives.length ? ` alternatives ${JSON.stringify(d.alternatives)}` : ''}  [${d.trace}]`);
      }
      // What the chosen worlds learned elsewhere (endpoints they opened,
      // fields typed there) is learned for good.
      for (const { d } of decisions) if (d.winner?.world) world.adopt(d.winner.world);
      // (Stopped: the fields its batches decided are kept; the rest keep their markers.)
      if (stopped) throw new Stalled(stopped);
      const progress = hidden.length < pending.length || byComparison.size > 0 || decisions.some(({ d }) => d.evidence !== 'none');
      pending = progress ? decisions.filter(({ f, d }) => d.evidence === 'none' && !protocolKey(f.key)).map(({ f }) => f) : [];
    }
  }

  // A search stops after STALE_BATCHES batches of fields in a row, in field
  // order, whose candidate worlds reached no app code (beyond render noise)
  // and no structure that the search's earlier batches, in that order, had
  // not: the same work in every run, whatever order renders finish in
  // (render.js SEARCH_STALE_RENDERS counts them as they finish). Judged
  // against what the round's first render and earlier batches reached.
  const judged = new Map(); // search ctx -> { blocks, signatures, stale }
  function staleBatch(scope, first, ms) {
    const j = judged.get(scope.ctx) ?? judged.set(scope.ctx, { blocks: new Set(first.blocks), signatures: new Set([first.signature]), stale: 0 }).get(scope.ctx);
    let fresh = 0, structure = false;
    for (const x of ms) {
      if (!x || x.crashed) continue;
      for (const b of x.blocks) if (!j.blocks.has(b)) { j.blocks.add(b); fresh++; }
      if (!j.signatures.has(x.signature)) { j.signatures.add(x.signature); structure = true; }
    }
    j.stale = structure || fresh > Math.max(REPLAY_NOISE_FUNCTIONS, j.blocks.size * REPLAY_NOISE_FRACTION) ? 0 : j.stale + 1;
    debug(`    batch of ${ms.length} worlds: +${fresh} blocks${structure ? ', a new structure' : ''}; ${j.stale} in a row with nothing new`);
    return j.stale >= STALE_BATCHES ? `${STALE_BATCHES} batches of ${FIELD_BATCH} fields in a row reached no new app code or structure` : null;
  }

  // Learn a world until nothing in it is unknown: what the app reads, then
  // the types of what it reached. Nested hypothetical worlds stop at a depth
  // budget, where unknowns get neutral markers.
  // Type fields by the app's contract (engine/contract): what its own code
  // declares a payload holds and how it uses each property. A field the
  // contract types isn't searched; the values the UI compares it with are
  // its alternatives, rendered as variants (planned worlds). Plain text is
  // left to the marker pass (where it lands: text, image, link), then typed
  // without the search. Sessions (stored and decoded payloads) are searched
  // as before. Returns the fields left; none when something was typed (the
  // world is learned again: a list or object opens what it holds).
  const contractText = new Map();
  // (A response the contract declares whole: its root is opened once parsed, Shapes.open.)
  const declaredWhole = new Map();
  const declared = (endpoint) => {
    if (!contract || sessionPayload(endpoint)) return false;
    if (!declaredWhole.has(endpoint)) declaredWhole.set(endpoint, !!contract.response(endpoint));
    return declaredWhole.get(endpoint);
  };
  function byContract(scope, world, fields) {
    const left = [];
    for (const f of fields) {
      // (A stored value the code reads by key, typed by what it declares there,
      // not a session's fields: those are searched as before.)
      let stored = f.endpoint.startsWith('storage:') && !f.path && isPlaceholder(f.get()) ? contract.stored(f.endpoint.slice('storage:'.length)) : null;
      // (Signed in, a stored key holds a value: a flag is set. Its default,
      // unset, is how the app starts for anyone signed out; Twenty is signed
      // in when isCookieAuthActiveState, false by default, is true. A key
      // the page is signed in without is not planted, decideSession. Only a
      // key named as signing in: Twenty's isPendingServerSignOutState, set,
      // signs the page out.)
      if (scope.auth && stored?.type === 'boolean' && stored.value === false && signsIn(f.endpoint.slice('storage:'.length))) stored = { ...stored, value: true, alternatives: [false], evidence: `${stored.evidence}; signed in: set` };
      if (stored && stored.type !== 'string') {
        f.set(stored.value);
        register(world, f.key, stored, scope.ctx);
        debug(`    ${f.key}: ${stored.type} (${stored.evidence})`);
        continue;
      }
      // (A GraphQL operation's response, or an RPC method's output message,
      // declared whole: every field, typed; plain text left to the marker pass.)
      const response = !f.path && !sessionPayload(f.endpoint) && isPlaceholder(f.get()) ? contract.response(f.endpoint) : null;
      if (response) {
        f.set(fillTree(scope, world, f.endpoint, response, ''));
        const of = contract.operationOf(f.endpoint) ? `GraphQL response of ${contract.operationOf(f.endpoint)}` : `RPC response of ${contract.endpointType(f.endpoint).path}`;
        register(world, f.key, { type: 'object', value: 'object', alternatives: [], evidence: `contract: ${of}` }, scope.ctx);
        debug(`    ${f.key}: ${of} (contract)`);
        continue;
      }
      const d = !sessionPayload(f.endpoint) && isPlaceholder(f.get()) ? contract.field(f.endpoint, f.path, siblingsOf(world, f)) : null;
      if (!d || d.type === 'string') { if (d) contractText.set(f.key, d); left.push(f); continue; }
      // (An object whose fields the contract declares holds them, not the
      // engine's "some object" sentinel: there is nothing to search. Typed at
      // once where its endpoint declares it; otherwise unknown, opened as the
      // app reads them.)
      const declared = d.type === 'object' ? contract.object(f.endpoint, f.path) : null;
      f.set(declared ? fillTree(scope, world, f.endpoint, declared, f.path) : d.type === 'object' && d.fields?.length ? Object.fromEntries(d.fields.map((k) => [k, placeholder()])) : d.value);
      register(world, f.key, d, scope.ctx);
      debug(`    ${f.key}: ${d.type} (${d.evidence})`);
    }
    return left.length < fields.length ? [] : left;
  }
  // The contract decides a field's type and its first value; the values the
  // app's code compares it with are its alternatives. Rendered one at a time
  // from that first value, a page whose branches each test another field
  // (urgent by priority, blocked by status) never shows them together, and
  // every other variant is then rendered with every branch off. So, as the
  // search does with compared values (together()): a world's number and text
  // fields the contract gives such values are tried together, and the
  // combination that runs the most app code becomes the first values, still
  // typed by the contract, the others still alternatives. Once per world.
  const contractTogether = new Set();
  async function byContractTogether(scope, world) {
    if (contractTogether.has(scope.ctx)) return false;
    contractTogether.add(scope.ctx);
    const cands = new Map();
    const decided = new Map();
    for (const [key, d] of world.fields) {
      if (!d.evidence?.startsWith('contract:') || !['number', 'text'].includes(d.type) || !d.alternatives?.length) continue;
      if (d.alternatives.some((v) => v !== null && typeof v === 'object')) continue;
      const at = key.indexOf('|');
      const endpoint = key.slice(0, at), path = key.slice(at + 1);
      if (sessionPayload(endpoint) || world.at(endpoint, path) === undefined) continue;
      const f = { endpoint, path, key, set: (v) => world.setAt(endpoint, path, v) };
      // (The values the code compares the field with first, as the search
      // tries them: among combinations that run as much code, the first wins,
      // and a compared value is a branch the page shows.)
      const all = [d.value, ...d.alternatives];
      const compared = contract.compared(path).filter((v) => all.some((x) => Object.is(x, v)));
      cands.set(f, [...compared, ...all.filter((x) => !compared.some((v) => Object.is(v, x)))]);
      decided.set(key, d);
    }
    if (!cands.size) return false;
    const before = [...cands.keys()].map((f) => world.at(f.endpoint, f.path));
    await together(scope, world, cands, decided);
    // (Learned again only if the first values changed.)
    return [...cands.keys()].some((f, i) => !Object.is(world.at(f.endpoint, f.path), before[i]));
  }
  // A value from a contract's tree (contract.response, contract.object):
  // typed leaves registered, a list as one element, plain text as neutral
  // text (a response read whole never opens its fields to the marker pass),
  // what the contract leaves unknown as the engine's unknowns.
  const fillTree = (scope, world, endpoint, n, path) => {
    const key = `${endpoint}|${path}`;
    if (n.kind === 'object') return Object.fromEntries(Object.entries(n.fields).map(([k, c]) => [k, fillTree(scope, world, endpoint, c, path ? `${path}.${k}` : k)]));
    if (n.kind === 'list') return [fillTree(scope, world, endpoint, n.of, `${path}[]`)];
    if (n.kind !== 'leaf') return placeholder();
    const d = n.d.type === 'string' ? { ...n.d, type: 'text', value: VALUES.text(1) } : n.d;
    register(world, key, d, scope.ctx);
    return d.value;
  };
  const siblingsOf = (world, f) => {
    const parent = f.path.endsWith('[]') ? null : f.path.includes('.') ? f.path.slice(0, f.path.lastIndexOf('.')) : '';
    const node = parent === null ? null : world.at(f.endpoint, parent);
    return node && typeof node === 'object' && !Array.isArray(node) ? Object.keys(node).filter((k) => k !== OBJECT_SENTINEL) : [];
  };

  // Type fields by how the app's code uses them where it reads them
  // (compare.js usageAt): an ordering or arithmetic is a number, an array
  // method a list, new Date() a date. Code states these; a marker there
  // would break the code it guesses about (Vikunja's "until n >=
  // total_pages" never ends on text). Only a field whose reads agree on one
  // of those kinds is typed here; text and encoded values are still found
  // by markers (where text lands, what the app decodes), and a field used
  // as a condition by trying it present and absent. Returns the fields left.
  const USED_AS = { number: VALUES.number(1), list: 'list', date: VALUES.date(1) };
  // The kinds of use of a field at the read sites a render saw (compare.js
  // usageAt), and where the first one that types it is.
  async function usageOf(f, m) {
    const prop = f.path.split('.').pop().replace(/\[\]/g, '');
    const kinds = new Set();
    let where = null;
    for (const c of (prop && m.sites?.[f.key]) || []) {
      const [url, line, col] = c.split('|');
      const src = await scriptText(url);
      const at = src ? offsetOf(src, Number(line), Number(col)) : -1;
      if (at < 0) continue;
      const used = usageAt(src, at, prop);
      if (used.some((k) => k in USED_AS || k === 'present')) where ??= `${url.split('/').pop()}:${line}`;
      used.forEach((k) => kinds.add(k));
    }
    return { kinds, where };
  }
  // A value handed to a date library is a date: dayjs(x) first asks whether
  // x is already one of its objects (x.$isDayjsObject, x.clone), moment
  // (x._isAMomentObject), Luxon (x.isLuxonDateTime). Read on an unknown,
  // those looked like fields of an object: refine's order createdAt became
  // {$isDayjsObject, clone}, shown as "Invalid Date". Returns whether it
  // typed one (the caller learns the world again).
  const DATE_BRAND = /^(\$isDayjsObject|_isAMomentObject|isLuxonDateTime)$/;
  function byDateLibrary(scope, world, fields) {
    const parents = new Map();
    for (const f of fields) {
      const i = f.path.lastIndexOf('.');
      if (i > 0 && DATE_BRAND.test(f.path.slice(i + 1))) parents.set(`${f.endpoint}|${f.path.slice(0, i)}`, { endpoint: f.endpoint, path: f.path.slice(0, i), brand: f.path.slice(i + 1) });
    }
    for (const [key, p] of parents) {
      world.setAt(p.endpoint, p.path, VALUES.date(1));
      register(world, key, { type: 'date', value: VALUES.date(1), evidence: `handed to a date library (it read ${p.brand})` }, scope.ctx);
      debug(`    ${key}: date (a date library read ${p.brand})`);
    }
    return parents.size > 0;
  }

  async function byUsage(scope, world, fields, m) {
    const left = [];
    for (const f of fields) {
      const { kinds, where } = await usageOf(f, m);
      const decided = Object.keys(USED_AS).filter((k) => kinds.has(k));
      if (decided.length !== 1 || kinds.has('text') || kinds.has('encoded')) { left.push(f); continue; }
      const [type] = decided;
      f.set(USED_AS[type]);
      register(world, f.key, { type, value: USED_AS[type], evidence: `used as a ${type} in app code (${where})` }, scope.ctx);
      debug(`    ${f.key}: ${type} (used as a ${type} at ${where})`);
    }
    // (A field typed here opens what it holds (a list's elements): the
    // caller learns the world again.)
    return left.length < fields.length ? [] : left;
  }

  async function learnWorld(scope, world, depth) {
    let m;
    for (let i = 0; i < LEARN_BUDGET; i++) {
      ({ m } = await settle(scope, world, LEARN_BUDGET));
      const unknown = world.open(m, scope.ctx, { placeholdersOnly: depth > 0, declared });
      if (!unknown.length) {
        // (Once learned: the values the contract's fields are compared with,
        // tried together, as the search's are; the world learned again if
        // they open more.)
        if (contract && !scope.noContract && depth === 0 && (await byContractTogether(scope, world))) continue;
        return m;
      }
      const typed = contract && !scope.noContract ? byContract(scope, world, unknown) : unknown;
      if (!typed.length) continue;
      const open = byDateLibrary(scope, world, typed) ? [] : await byUsage(scope, world, typed, m);
      if (!open.length) continue;
      if (depth >= NESTING_BUDGET) return complete(scope, world, open);
      await infer(scope, world, open, depth);
    }
    return m;
  }

  // Past the nesting budget a hypothetical world isn't typed field by field.
  // Fields whose marker lands on the page are typed by where it landed (one
  // render); the rest are filled twice, with markers and with no value, and
  // fields those values make the app reach are typed the same way. Errors
  // and garbage that appear either way don't depend on the unknowns, so they
  // belong to the value being judged. A filling that crashes the page
  // (errors the other filling doesn't have) shows nothing, so its missing
  // garbage proves nothing.
  // The world itself is left as it is (judging only): its unknowns are typed
  // properly if it is chosen.
  async function complete(scope, world0, open) {
    const world = world0.clone();
    const rest = (await bySinks(scope, world, open)).map((f) => f.key);
    const fills = await Promise.all([(f) => markerOf(f.key), () => null].map((value) => {
      const w = world.clone();
      for (const key of rest) { const [e, p] = split(key); w.setAt(e, p, value({ key })); }
      const fill = async (fresh) => { for (const f of await bySinks(scope, w, fresh)) f.set(value(f)); };
      return settle(scope, w, LOOKAHEAD_BUDGET, { fill }).then((s) => s.m);
    }));
    const errors = fills[0].errors.filter((e) => fills.every((x) => x.errors.includes(e)));
    const crashed = (x) => x.errors.some((e) => !errors.includes(e));
    const judged = fills.filter((x) => !crashed(x));
    const pool = judged.length ? judged : fills;
    const garbage = Object.fromEntries(Object.keys(fills[0].garbage).map((s) => [s, Math.min(...pool.map((x) => x.garbage[s] ?? 0))]));
    return { ...fills[0], errors, garbage };
  }

  // Type fields of a world by where their markers land (one render), in
  // place; returns the fields whose marker didn't land (left as markers).
  // A marker one field can't take (a date formatter throwing on text) can
  // stop the page rendering, so no other marker lands either: the fields
  // whose markers cause errors no value at all causes are found by halving,
  // and get no value while the others are typed.
  async function bySinks(scope, world, fields) {
    const at = (f) => world.setAt(f.endpoint, f.path, markerOf(f.key));
    fields.forEach(at);
    let m = await renderer.render(scope.route, worldOf(scope, world));
    if (m.errors.length && fields.length > 1) {
      const empty = world.clone();
      for (const f of fields) empty.setAt(f.endpoint, f.path, null);
      const none = await renderer.render(scope.route, worldOf(scope, empty));
      const crash = m.errors.filter((e) => !none.errors.includes(e));
      const culprits = crash.length ? await crashing(scope, world, fields, fields, crash) : fields;
      if (culprits.length < fields.length) {
        for (const f of culprits) world.setAt(f.endpoint, f.path, null);
        m = await renderer.render(scope.route, worldOf(scope, world));
        culprits.forEach(at);
        debug(`    markers that crash the page: ${culprits.map((f) => f.key).join(', ')}`);
      }
    }
    const rest = [];
    for (const f of fields) {
      const sink = m.sinks[markerOf(f.key)];
      if (sink) world.setAt(f.endpoint, f.path, VALUES[SINK_TYPE[sink]](1));
      else rest.push(f);
    }
    return rest;
  }

  // The fields among `among` whose markers alone (every other open field
  // without a value) cause one of the errors `crash`: halves are rendered
  // separately and the crashing ones split further. If no half crashes on
  // its own (fields that crash only together), all of them.
  async function crashing(scope, world0, open, among, crash) {
    if (among.length === 1) return among;
    const halves = [among.slice(0, among.length >> 1), among.slice(among.length >> 1)];
    const hits = await Promise.all(halves.map(async (half) => {
      const w = world0.clone();
      for (const f of open) w.setAt(f.endpoint, f.path, half.includes(f) ? markerOf(f.key) : null);
      const m = await renderer.render(scope.route, worldOf(scope, w));
      return m.errors.some((e) => crash.includes(e));
    }));
    if (!hits.some(Boolean)) return among;
    return (await Promise.all(halves.map((h, i) => (hits[i] ? crashing(scope, world0, open, h, crash) : [])))).flat();
  }

  // (Only learning is an open-ended search, stopped when coverage stops
  // growing; a route's variants are a finite list and all rendered.)
  const stalls = [];
  // (Passes where the contract's world threw and the learned one didn't: the contract fields that differ where it threw.)
  const contractFaults = [];
  // (GraphQL operations the app asked for that the contract doesn't declare:
  // the gap list, what an app's contract still lacks to type every response.)
  const contractGaps = () => [...new Set([...shapes.byEndpoint.keys()].filter((e) => isGraphQL(e) && operationOf(e) && !contract.response(e)).map((e) => operationOf(e)))].sort();
  const learn = async (route, auth, end = renderer.now() + ROUTE_BUDGET_MS) => {
    const scope = { route, auth, storage: storageFor(auth), ctx: `${route}|${auth ? 'in' : 'out'}` };
    renderer.searching = true;
    roundStart.delete(scope.ctx);
    roundsDone.delete(scope.ctx);
    judged.delete(scope.ctx);
    // (Each pass of a route, signed out and signed in, has one time budget
    // for all its searches, end; its variants have their own.)
    renderer.deadline = end;
    // (With a contract, the world it types gets half the pass's time; the
    // other half is kept for a world learned without it. If the contract's
    // world throws what the one learned without it doesn't, the learned one
    // is kept, and the contract's fields that differ where the page threw
    // are recorded (contractFaults in states.json): a typing bug found, not
    // hidden. The contract saves its renders where it is right and never
    // costs a render the run learns clean on its own (Mealie with the
    // contract: [NUXT_E1005] on every state, 0/62 against 14/62 without).)
    if (!contract) return learnOnce(scope, shapes);
    const before = shapes.clone();
    renderer.deadline = renderer.now() + (end - renderer.now()) / 2;
    const m = await learnOnce(scope, shapes);
    renderer.deadline = end;
    if (!m?.errors?.length || renderer.now() >= end) return m;
    let m2;
    try { m2 = await learnOnce({ ...scope, noContract: true }, before); } catch (e) { if (e instanceof RouteBudget) return m; throw e; }
    const own = m.errors.filter((e) => !(m2?.errors ?? []).includes(e));
    if (!m2 || !own.length) return m;
    const show = (v) => JSON.stringify(v)?.slice(0, 60);
    const fields = fieldsReadBefore(m.thrownAt, m.sites).filter((f) => show(shapes.at(f.endpoint, f.path)) !== show(before.at(f.endpoint, f.path)))
      .map((f) => ({ field: `${f.endpoint}|${f.path}`, contract: show(shapes.at(f.endpoint, f.path)), learned: show(before.at(f.endpoint, f.path)), evidence: shapes.fields.get(`${f.endpoint}|${f.path}`)?.evidence ?? null }));
    // (The learned world is kept only if it also reaches as much of the
    // app's code: one that throws less because it never got as far is no
    // cleaner render of the same page. Twenty signed in: the contract's world
    // threw on a URL deep in the signed-in app; the learned one, with no
    // current user, never reached it, and the run lost its signed-in pages,
    // slot 49.)
    const further = (m.blocks?.size ?? 0) > (m2.blocks?.size ?? 0);
    contractFaults.push({ route: scope.ctx, threw: own[0].slice(0, 200), fields, kept: further ? 'contract' : 'learned' });
    const where = fields.length ? `contract fields where it threw: ${fields.map((f) => `${f.field} ${f.contract} (learned ${f.learned})`).join('; ')}` : 'no differing field read where it threw';
    if (further) { log(`    ${scope.ctx}: the contract's world threw what the one learned without it doesn't (${own[0].slice(0, 80)}), but reaches more of the app's code (${m.blocks.size} blocks against ${m2.blocks?.size ?? 0}): kept the contract's; ${where}`); return m; }
    log(`    ${scope.ctx}: the contract's world threw what the one learned without it doesn't (${own[0].slice(0, 80)}): kept the learned one; ${where}`);
    shapes.replaceWith(before);
    return m2;
  };
  const learnOnce = async (scope, world) => {
    renderer.searching = true;
    try { return await learnWorld(scope, world, 0); } catch (e) {
      if (!(e instanceof Stalled)) throw e;
      // The search ends; the route goes on with the world as learned so far.
      stalls.push({ route: scope.ctx, why: e.message, appBlocksReached: renderer.seen?.size ?? null });
      log(`  ! ${scope.ctx}: search stopped, ${e.message}`);
      renderer.searching = false;
      // (Fields the search never reached, opened by what it decided (a list's
      // elements once it is a list), are still unknowns, printed "[object
      // Object]": they get their markers, typed where they land, as fields do
      // before a search (realworld's signed-out profile: its articles' titles
      // and authors).)
      const open = world.open(await renderer.render(scope.route, worldOf(scope, world), { budget: false }), scope.ctx, { placeholdersOnly: true });
      // (The contract first: a GraphQL operation it knows is typed whole,
      // never a marker at its root. Twenty's metadata queries, left to the
      // markers, were text, then data null, and its shell stayed a loading
      // skeleton, slot 41.)
      const left = contract && !scope.noContract ? byContract(scope, world, open) : open;
      if (left.length) {
        debug(`    ${scope.ctx}: ${left.length} fields the search didn't reach, typed by their markers`);
        await bySinks(scope, world, left).catch((x) => { if (!(x instanceof RouteBudget)) throw x; });
      }
      return renderer.render(scope.route, worldOf(scope, world), { screenshot: true, budget: false });
    } finally { renderer.searching = false; }
  };


  // A state's fingerprint: the content of every function of app code it ran
  // (render.js functions), whatever the files are called now.
  const fingerprintOf = (m) => ({ functions: [...(m.functions ?? [])].sort() });
  // Links each explored route showed (persisted: a replayed route's links
  // are its replay's).
  const routeLinks = new Map();
  const noteLinks = (route, links) => routeLinks.set(route, [...new Set([...(routeLinks.get(route) ?? []), ...links])].sort());
  let incremental = null;

  // Repair. A learned world can hold a value of the wrong kind: a marker
  // text where the page iterates a list (Angular's "Error trying to diff",
  // react-admin's "x.map is not a function"), an object where a list is
  // iterated, text where a count sizes an array, a placeholder handed to
  // appendChild, a marker where a locale is read. The page then throws, and
  // every state built on that world is the engine's own crash, not the
  // app's. So, while the base throws: each field (the payloads' fields at
  // every depth, shallowest first) is tried with a value of another kind
  // (REPAIR_VALUES, one kind at a time, every field at once), and the change
  // that leaves the fewest faults (distinct errors, the base's or new ones:
  // a change that trades one throw for another fixes nothing, unless the
  // page gets past every error it threw and runs more app code: a page that
  // stops at its first error, as Angular's change detection does, shows the
  // next one only once the first is fixed; then the most app code run) is
  // kept, until the page no longer throws or no
  // change helps; then the world is learned again (a list's elements, an
  // object's fields). One field at a time, the others as learned: emptying
  // the others instead makes the page fail earlier, on them, and hides the
  // fault.
  const childrenOf = (n) => {
    const node = shapes.at(n.endpoint, n.path);
    if (Array.isArray(node)) return node.length ? [{ endpoint: n.endpoint, path: `${n.path}[]` }] : [];
    if (node && typeof node === 'object' && !isPlaceholder(node)) return Object.keys(node).map((k) => ({ endpoint: n.endpoint, path: n.path ? `${n.path}.${k}` : k }));
    return [];
  };
  const repairFieldsOf = (base, scope) => {
    const endpoints = [...new Set([...base.endpoints, ...(scope.storage ?? []).map((id) => `storage:${id}`), ...[...shapes.byEndpoint.keys()].filter((e) => e.startsWith('decoded:'))])].filter((e) => shapes.byEndpoint.has(e));
    const out = [];
    // (A payload that is an object is tried field by field, never replaced whole.)
    const roots = endpoints.map((endpoint) => ({ endpoint, path: '' }));
    out.push(...roots.filter((r) => !childrenOf(r).length || Array.isArray(shapes.at(r.endpoint, ''))));
    for (let level = roots.flatMap(childrenOf); level.length && out.length < REPAIR_FIELDS; level = level.flatMap(childrenOf)) out.push(...level);
    // (A token's time claims are valid by definition, infer: another kind
    // there signs the page out, which "fixes" any throw of signed-in code.)
    return out.filter((f) => !timeClaim(f)).slice(0, REPAIR_FIELDS);
  };
  // Where the page threw says which field to repair: the fields the app read
  // just before that place (the same script and line, the nearest columns
  // first: a bundle is one line), and the kind its use there asks for ("is
  // not iterable": a list; "reading 'x' of undefined": an object). These are
  // tried first, alone; field order after. (Mealie's every page threw "Z.value
  // is not iterable" on the cookbooks it spread; ordered repair tried 0 first
  // everywhere and made them the number 0.)
  const throwSiteFields = (base) => {
    const out = [];
    for (const f of fieldsReadBefore(base.thrownAt, base.sites)) {
      if (shapes.at(f.endpoint, f.path) === undefined || timeClaim(f)) continue;
      out.push(f);
      if (out.length >= REPAIR_NEAR) break;
    }
    return out;
  };
  const kindOf = (v) => (Array.isArray(v) ? 'list' : v === null ? 'null' : isPlaceholder(v) ? 'unknown' : typeof v);
  // A capped pass's page that throws where it read a field: that field, with
  // the kinds its use asks for, is repaired first, one render at a time,
  // before the search spends the cap. (Mealie's signed-in / threw "reading
  // 'length'" and was repaired or not by which of the search's renders, 3 at
  // once, fit in its 15.)
  // (`given`: a render that threw already, the pass's learned base; the
  // render that repaired it is returned.)
  async function siteRepair(route, auth, left, given = null) {
    const scope = { route, auth, storage: storageFor(auth), ctx: `${route}|${auth ? 'in' : 'out'}` };
    const base = given ?? (await renderer.render(route, worldOf(scope)));
    // (Its reads recorded, as a search's are: the field can be set.)
    for (const e of base.missing?.app ?? []) if (typeHint(split(e)[2]) || !shapes.rejected.has(`*|${split(e)[2]}`)) shapes.record(e);
    const message = base.thrownAt?.find((t) => !NOT_DATA.test(t.message))?.message;
    // (The fields read where it threw, known to the shapes yet or not: on a
    // start page's first render nothing is learned, and throwSiteFields
    // keeps only known ones.)
    const sited = dataThrows(base).length && !base.crashed ? fieldsReadBefore(base.thrownAt, base.sites).filter((f) => !timeClaim(f)).slice(0, REPAIR_NEAR) : [];
    const faults = (m) => (m.crashed ? Infinity : new Set(dataThrows(m)).size);
    for (const v of sited.length ? throwKinds(message) : []) {
      for (const f of sited) {
        if (left() <= 0) return;
        if (kindOf(shapes.at(f.endpoint, f.path)) === kindOf(Array.isArray(v) ? [] : v === 'object' ? {} : v)) continue;
        const w = shapes.clone();
        w.setAt(f.endpoint, f.path, Array.isArray(v) ? [] : v);
        const m = await renderer.render(route, worldOf(scope, w));
        if (faults(m) >= faults(base)) continue;
        const current = shapes.at(f.endpoint, f.path);
        shapes.setAt(f.endpoint, f.path, Array.isArray(v) ? [] : v);
        register(shapes, `${f.endpoint}|${f.path}`, { type: Array.isArray(v) ? 'list' : v === 'object' ? 'object' : kindOfValue(v), value: v, evidence: `repaired: the page threw on ${JSON.stringify(current)?.slice(0, 40)} (${base.thrown[0].slice(0, 80)})` }, scope.ctx);
        log(`    repaired ${f.endpoint}|${f.path} ${given ? 'after the capped search' : 'first'}, a field read where the page threw: ${JSON.stringify(current)?.slice(0, 40)} -> ${JSON.stringify(v)} (${base.thrown[0].slice(0, 80)})`);
        return m;
      }
    }
  }
  // A capped pass's session claims: the fields of a stored session payload
  // (a token's claims) the page left unset, given the values the app's own
  // code compares them with, before the search spends the cap. (Vikunja's
  // route guard lets in only `authenticated && session.type === AUTH.USER`:
  // the token's type left a marker, every signed-in page went to /login,
  // and the comparison that names USER was the search's, past its 15.)
  async function sessionClaims(route, auth) {
    const scope = { route, auth, storage: storageFor(auth), ctx: `${route}|in` };
    // (A payload is opened a level a render: the token, then its claims.)
    let open = [];
    for (let i = 0; i < 3 && !open.some((f) => f.path); i++) {
      const m = await renderer.render(route, worldOf(scope));
      if (m.crashed) return;
      encode(shapes, m, scope.ctx);
      // (Its claims read, recorded as a search's are: the payload's fields.)
      for (const e of m.missing?.app ?? []) if (sessionPayload(split(e)[0])) shapes.record(e);
      open = shapes.open(m, scope.ctx).filter((f) => sessionPayload(f.endpoint) && shapes.fields.get(f.key)?.type !== 'encoded');
    }
    // (Its time claims first, valid by definition, as the search sets them:
    // an exp left a marker is expired, and every value compared loses.)
    setClaims(shapes, open, scope.ctx);
    const fields = open.filter((f) => !timeClaim(f));
    debug(`    session claims on ${route}: ${open.map((f) => f.key).join(', ') || 'none open'} `);
    if (!fields.length) return;
    const cands = await compared(scope, shapes, fields, await renderer.render(route, worldOf(scope)));
    if (!cands.size) return;
    const decided = await together(scope, shapes, cands);
    if (decided.size) log(`    session claims set first, the values the app's code compares them with: ${[...decided].map((f) => `${f.key} = ${JSON.stringify(shapes.at(f.endpoint, f.path))}`).join(', ')}`);
  }
  async function repair(route, auth, base, end) {
    const scope = { route, auth, storage: storageFor(auth), ctx: `${route}|${auth ? 'in' : 'out'}` };
    // (A field is changed once per route: changing it back is a cycle.)
    const tried = new Set();
    // (Repairing has a budget of its own, counted in renders: REPAIR_TRIES,
    // in field order. A page no field fixes would otherwise try every field
    // with every value: over 15 minutes on SvelteKit's /profile/@, where no
    // value stops the throw. The pass's time ceiling, end, still bounds it.)
    let late = false, made = 0, unchanged = 0;
    for (let round = 0; round < REPAIR_ROUNDS && dataThrows(base).length && !base.crashed && !late; round++) {
      // (Distinct messages: two lists that are text throw twice, each quoting its own value.
      // A browser's refusal isn't one: no data fixes it, dataThrows.)
      const faults = (m) => new Set(dataThrows(m)).size;
      const score = (m) => (m.crashed ? [Infinity] : [faults(m), -m.blocks.size]);
      const better = (x, y) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };
      let now = score(base), at = base;
      // (A try that ends the throw by sending the page elsewhere fixed nothing: the throwing
      // page isn't drawn. Mealie's gate run: users/self groupSlug "item-1" -> 0 "repaired"
      // S.value.find on /g/<slug>, the group guard sent the user away, and every signed-in
      // route after it went home: 6 of 65 against 27.)
      const stays = (m) => !base.at || (!!m.at && !m.signIn === !base.signIn && routeKey(m.at) === routeKey(base.at));
      const progress = (t) => stays(t.m) && (t.s[0] < now[0] || (t.s[0] === now[0] && t.m.blocks.size > at.blocks.size && !t.m.thrown.some((e) => at.thrown.includes(e))));
      let fixed = 0;
      for (let swap = 0; swap < REPAIR_SWAPS && now[0] > 0; swap++) {
        const fields = repairFieldsOf(base, scope);
        // (The fields read where the page threw, with the kinds its use asks
        // for, first and alone; then every value over the fields in order.)
        const sited = throwSiteFields(base);
        const plan = [...(sited.length ? throwKinds(base.thrownAt?.find((t) => !NOT_DATA.test(t.message))?.message).map((v) => [v, sited]) : []), ...REPAIR_VALUES.map((v) => [v, fields])];
        let best = null;
        for (const [v, these] of plan) {
          // (The tries left in the budget, in field order; all are waited
          // for, so none is left queued. Past the pass's ceiling none starts.)
          const todo = these.filter((f) => !tried.has(`${f.endpoint}|${f.path}`) && kindOf(shapes.at(f.endpoint, f.path)) !== kindOf(Array.isArray(v) ? [] : v === 'object' ? {} : v));
          const allowed = todo.slice(0, Math.max(0, REPAIR_TRIES - made));
          made += allowed.length;
          renderer.passEnd = end;
          const settled = await Promise.allSettled(allowed.map(async (f) => {
            const w = shapes.clone();
            w.setAt(f.endpoint, f.path, Array.isArray(v) ? [] : v);
            const m = await renderer.render(route, worldOf(scope, w));
            return { f, v, m, s: score(m) };
          }));
          renderer.passEnd = null;
          const failed = settled.find((s) => s.status === 'rejected' && !(s.reason instanceof RouteBudget));
          if (failed) throw failed.reason;
          late = allowed.length < todo.length || settled.some((s) => s.status === 'rejected');
          for (const t of settled.filter((s) => s.status === 'fulfilled').map((s) => s.value)) if (progress(t) && (!best || better(t.s, best.s))) best = t;
          // (Tries in field order that left exactly the same throw, in a row: past REPAIR_SAME of
          // them, the page throws whatever this data holds. Mealie's / threw the same TypeError
          // on every try.)
          if (!best) {
            const same = (m) => !m.crashed && m.thrown.length === base.thrown.length && m.thrown.every((e) => base.thrown.includes(e));
            for (const s of settled) unchanged = s.status === 'fulfilled' && same(s.value.m) ? unchanged + 1 : 0;
            if (unchanged >= REPAIR_SAME) { log(`  ! ${scope.ctx}: repair stopped, ${unchanged} tries in a row left the same throw (${base.thrown[0].slice(0, 100)})`); late = 'same'; break; }
          }
          if (best || late) break;
        }
        if (late === 'same') break;
        if (late && !best) { log(`  ! ${scope.ctx}: repair stopped, its budget spent (${made} tries; the page still throws: ${base.thrown[0].slice(0, 100)})`); break; }
        if (!best) break;
        const { f, v } = best;
        const key = `${f.endpoint}|${f.path}`;
        tried.add(key);
        const current = shapes.at(f.endpoint, f.path);
        shapes.setAt(f.endpoint, f.path, Array.isArray(v) ? [] : v);
        const type = Array.isArray(v) ? 'list' : v === 'object' ? 'object' : kindOfValue(v);
        register(shapes, key, { type, value: v, evidence: `repaired: the page threw on ${JSON.stringify(current)?.slice(0, 40)} (${base.thrown[0].slice(0, 80)})` }, scope.ctx);
        log(`    repaired ${key}: ${JSON.stringify(current)?.slice(0, 40)} -> ${JSON.stringify(v)} (${best.s[0]} faults left of ${faults(base)}; the page threw: ${base.thrown[0].slice(0, 80)}; ${made} tries${sited.some((x) => x.endpoint === f.endpoint && x.path === f.path) ? ', a field read where it threw' : ''})`);
        now = best.s;
        at = best.m;
        fixed++;
      }
      if (!fixed && late) break;
      if (!fixed) { log(`    ${scope.ctx}: no field of another kind stops the page throwing (${base.thrown[0].slice(0, 100)}): not the data's kind`); break; }
      base = await learn(route, auth, end);
    }
    return base;
  }

  // Bodies of kept states' worlds, by content hash.
  const bodies = {};
  const share = (body) => { const json = JSON.stringify(body); const h = createHash('sha1').update(json).digest('hex').slice(0, 16); bodies[h] ??= JSON.parse(json); return h; };

  // Keep a state if it ran app code no earlier state ran, or if its
  // accessibility tree has a structure not seen yet.
  // A layout-stress state (layout: its kind) is kept without either: it
  // changes layout, not code or structure (see the layout pass below).
  // A page that threw (an exception, uncaught or caught and shown by an error
  // boundary) is an error state whatever data it was given: it is kept
  // labelled (threw), judged against other such states only, and what it
  // reached isn't counted as covered, so a healthy render of the same code is
  // still kept, and never stands in for a base.
  let nextStateId = 0;
  // An unknown the page turned into text (a template, textContent, JSON) is
  // printed where text goes: it is text, typed so from then on. (Vikunja's
  // /user name, an unknown on every signed-in page, showed "Keep going, {}"
  // and broke 42 of them.)
  const typePrinted = (m, ctx) => {
    for (const key of m.printedUnknowns ?? []) {
      const [endpoint, path] = split(key);
      if (!path || !isPlaceholder(shapes.at(endpoint, path))) continue;
      shapes.setAt(endpoint, path, VALUES.text(1));
      register(shapes, key, { type: 'text', value: VALUES.text(1), evidence: 'printed as text by the page' }, ctx);
      log(`    ${key}: text (the page printed it as text)`);
    }
  };
  // (A render the scorer would call broken though it threw nothing: an error
  // it shows, garbage, a junk address. coverage-from-run brokenReason.)
  const shownBroken = (m) => !m.thrown?.length && (m.textLength ?? 0) >= 20 && brokenReason({ errors: [], screen: m.screen, text: m.text, textLength: m.textLength, at: m.at, ...(m.garbage?.['{}'] && { printedUnknown: m.garbage['{}'] }) });
  async function keep(m, label, layout = null) {
    // (A base render that saw a field unknown which a hint has typed since
    // (hinted) is the world before it: rendered again, the page as the world
    // is. Vikunja's signed-in start page was kept from its first render, the
    // projects' hex_color still a marker object: "e.hex_color.startsWith is
    // not a function", slot 152.)
    if (label?.route && !label.variant && !label.endpoint && !m.crashed && hinted(m)) m = await renderer.render(label.route, worldOf({ route: label.route, auth: label.auth, storage: storageFor(label.auth) }));
    typePrinted(m, label?.route ? `${label.route}|${label.auth ? 'in' : 'out'}` : 'keep');
    noteCloned(m);
    if (m.crashed) { log(`  ! ${label.route} ${label.variant ?? 'base'}: ${m.errors[0]}`); return false; }
    // (Under WRKR_RENDERER=session a render brings its loading and partial
    // states along: each is judged as a state of its own, after the settled one.)
    if (m.phases?.length) {
      const kept = await keep({ ...m, phases: null }, label, layout);
      for (const p of m.phases) await keep(p, label);
      return kept;
    }
    // (A client navigation that never landed, e.g. its server data held, shows the page it started from.)
    if (m.world.serverData && m.at === plantedPath(m.world.serverData.boot) && m.route !== m.world.serverData.boot) return false;
    const threw = m.thrown?.length ? m.thrown : null;
    const [cov, sigs] = threw ? [coveredThrew, signaturesThrew] : [covered, signatures];
    const fresh = [...m.blocks].filter((b) => !covered.has(b) && !cov.has(b));
    fresh.forEach((b) => cov.add(b));
    const newStructure = !signatures.has(m.signature) && !sigs.has(m.signature);
    sigs.add(m.signature);
    // (A pass's base, signed in or out, is kept when that pass has no state
    // yet, whatever came before: signed in first, a signed-in variant (the
    // session unset) reached the sign-in page, and signed out's own base,
    // the same page, was dropped as nothing new (atom-session, slot 36).)
    const firstOfPass = label.variant == null && !layout && !states.some((s) => s.route === label.route && !!s.auth === !!label.auth);
    // (Nor is the first clean render of a pass whose states are all broken:
    // the pass has the page only as its error. Vikunja's /about, /trash/tasks
    // and 11 more, clean in pass 0b once hex_color was typed, were the same
    // structure as pages kept before and dropped; each route's one state
    // still showed the toast, curve 139.)
    const firstClean = label.variant == null && !layout && !threw && (m.textLength ?? 0) >= 20 && !shownBroken(m) && !states.some((s) => s.route === label.route && !!s.auth === !!label.auth && !brokenReason(s));
    if (!fresh.length && !newStructure && !layout && !firstOfPass && !firstClean) return false;
    // (Taken before the screenshot is awaited: two states kept at once, as
    // pass 0's parallel renders did, each get their own id and picture.
    // Overnight Vikunja had 400 states and 357 ids, a picture under the
    // wrong state's id.)
    const id = String(Math.max(nextStateId, states.length)).padStart(3, '0');
    nextStateId = Number(id) + 1;
    // (A loading or partial state (WRKR_RENDERER=session) is pictured when it is measured, or not at all.)
    // (Pictured in another render of the same world, the state's text is that
    // render's: what coverage reads and what the picture shows are one moment.)
    const pic = m.screenshot ? m : m.phase && m.phase !== 'settled' ? null : await renderer.render(m.route, m.world, { screenshot: true, budget: false });
    const shot = pic?.screenshot ?? null;
    const shown = pic?.screenshot && !pic.crashed ? pic : m;
    if (shot) writeProject(process.cwd(), join(outDir, `${id}.png`), shot);
    // The whole world the state was rendered in, so it can be opened again
    // (cli/states.js): every body by content hash, shared between states.
    const world = { bodies: Object.fromEntries(Object.keys(m.world.bodies).sort().map((k) => [k, share(m.world.bodies[k])])), storage: m.world.storage ?? null, override: m.world.override ?? null, ...(m.world.serverData && { serverData: m.world.serverData }) };
    states.push({ id, ...label, ...(m.phase && m.phase !== 'settled' && { phase: m.phase }), at: m.at, newBlocks: fresh.length, newStructure, ...(layout && !fresh.length && !newStructure && { layout }), ...(threw && { threw }), signature: m.signature, text: shown.snippet, screen: shown.screen, textLength: shown.textLength, ...(shown.alerts?.length && { alerts: shown.alerts }), errors: shown === m ? m.errors : [...new Set([...(m.errors ?? []), ...(shown.errors ?? [])])], ...((m.signIn || shown.signIn) && { signIn: true }), ...(m.garbage?.["{}"] && { printedUnknown: m.garbage["{}"] }), world, fingerprint: fingerprintOf(m) });
    log(`  + state ${id} ${label.route} ${label.auth ? '[auth] ' : ''}${label.endpoint ? `${label.endpoint.split(' ').pop()} ` : ''}${label.variant ?? 'base'}${m.phase && m.phase !== 'settled' ? ` (${m.phase})` : ''}${threw ? ' (page threw)' : ''}: +${fresh.length} blocks${newStructure ? ', new structure' : ''}${layout && !fresh.length && !newStructure ? `, layout stress (${layout})` : ''}${threw ? ` — ${threw[0].slice(0, 400)}` : ''}`);
    return true;
  }

  // One variant: a changed body, an error status (whose body is learned like
  // any payload), or a request that never answers.
  async function runVariant(scope, endpoint, v) {
    if (v.body !== undefined) return renderer.render(scope.route, { ...worldOf(scope), bodies: { ...shapes.bodies(), [endpoint]: v.body } });
    const override = v.pending ? { endpoint, pending: true } : { endpoint, status: v.status, key: v.key };
    let m;
    for (let i = 0; i < VARIANT_BUDGET; i++) {
      m = await renderer.render(scope.route, worldOf(scope, shapes, override));
      let changed = false;
      if (v.key) for (const e of m.missing.app) if (e.startsWith(`${v.key}|`)) changed = shapes.record(e) || changed;
      if (!changed) break;
    }
    return m;
  }

  // Layout-stress groups, per page (signed out and in share them).
  const layoutKept = new Set();
  const layoutGroup = (route, endpoint, layout) => {
    if (!layout) return null;
    if (layout.kind === 'many items') return `${route}|list|${endpoint}|${layout.field}`;
    return `${route}|text|${layout.at?.length ? layout.at.join(',') : `${endpoint}|${layout.field}`}`;
  };

  // List identity, by observation. A field every element of a long list
  // would share (a boolean the app only tests for truthiness, a date, a
  // link) can be what the app tells elements apart by (a list key, a cache
  // key). Each candidate is made distinct per element in a world of its own,
  // with every element's labelling text replaced by sentinels: the field is
  // the elements' identity if more elements' own values reach the page, or
  // fewer errors occur, than when every element shares it.
  async function testIdentity(scope, endpoint, list) {
    const fields = fieldsOf(endpoint);
    const cands = identityFields(shapes.body(endpoint), list.path, fields).filter((p) => !fields.get(p).identityTried?.includes(scope.ctx));
    if (!cands.length) return;
    const owner = new Map();
    const mark = (n, p) => { const t = markerOf(`${endpoint}|${p}|${n}`); owner.set(t, n); return t; };
    const world = (distinct) => ({ ...worldOf(scope), bodies: { ...shapes.bodies(), [endpoint]: listBody(shapes.body(endpoint), list.path, list.n, fields, { distinct, mark }) } });
    const shown = (m) => new Set(Object.keys(m.sinks).map((t) => owner.get(t)).filter(Boolean)).size;
    const own = (a, b) => a.errors.filter((e) => !b.errors.includes(e)).length;
    const [same, ...each] = await Promise.all([new Set(), ...cands.map((p) => new Set([p]))].map((d) => renderer.render(scope.route, world(d))));
    cands.forEach((p, i) => {
      const key = `${endpoint}|${p}`;
      const f = shapes.fields.get(key);
      const more = shown(each[i]) > shown(same), fewer = own(same, each[i]) > own(each[i], same);
      const identity = more ? `${shown(each[i])} of ${list.n} elements' values shown when it differs per element, ${shown(same)} when shared`
        : fewer ? `${own(same, each[i])} errors only when every element shares it` : null;
      shapes.fields.set(key, identity ? { ...f, identity } : { ...f, identityTried: [...(f.identityTried ?? []), scope.ctx] });
      if (identity) log(`    ${key}: identity of list elements (${identity})`);
    });
  }

  const fieldsOf = (endpoint) => new Map([...shapes.fields].filter(([k]) => k.startsWith(`${endpoint}|`)).map(([k, v]) => [k.slice(endpoint.length + 1), v]));

  // Determinism check: the same world rendered N times must measure the same.
  if (process.env.WRKR_STABILITY) {
    const n = Number(process.env.WRKR_STABILITY);
    for (const auth of [false, true]) {
      const base = await learn('/', auth);
      const par = await Promise.all(Array.from({ length: n }, () => renderer.render('/', base.world, { cache: false })));
      const seq = [];
      for (let i = 0; i < n; i++) seq.push(await renderer.render('/', base.world, { cache: false }));
      const show = (rs) => `blocks ${rs.map((r) => r.blocks.size).join(' ')} | errors ${rs.map((r) => r.errors.length).join(' ')} | distinct outcomes ${new Set(rs.map((r) => r.outcome)).size}`;
      log(`stability ${auth ? 'signed in' : 'signed out'} (parallel):   ${show(par)}`);
      log(`stability ${auth ? 'signed in' : 'signed out'} (sequential): ${show(seq)}`);
      log(`stability ${auth ? 'signed in' : 'signed out'}: ${new Set([...par, ...seq].map((r) => r.outcome)).size === 1 ? 'identical' : 'DIFFERENT'}`);
    }
    await renderer.close();
    return { states: [], routes: [], storageKeys: [], storageLayers: {}, endpoints: {}, types: {}, coveredBlocks: 0, seconds: (Date.now() - started) / 1000, renders: renderer.stats };
  }

  // Cookies the page's own code reads in the browser, by name: when a cookie
  // parser builds a null-prototype object no lookup can be recorded, so the
  // names come from where the page reads document.cookie: the string
  // arguments of the functions on the stack (a cookie helper asked for a
  // name), read by the debugger (render.js inspect). A name is kept if,
  // signed in, the page decodes that cookie's sentinel value.
  const cookiesTried = new Set();
  async function discoverCookies(scope, base) {
    if (!(base.storage.includes("cookie:*") || storageKeys.has("cookie:*")) || cookiesTried.has(scope.ctx)) return;
    cookiesTried.add(scope.ctx);
    const got = await renderer.inspect(scope.route, worldOf(scope), { cookieArgs: true });
    const ids = [...new Set([...got.cookieArgs, ...declaredCookies])].filter((a) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(a)).map((a) => `cookie:${a}`).filter((id) => !storageKeys.has(id));
    if (!ids.length) return false;
    const m = await renderer.render(scope.route, { ...worldOf(scope), storage: [...new Set([...(storageFor(true) ?? []), ...ids])].sort() });
    // (Kept if the page decodes its value, or, a name the app declares, if
    // planted it makes the page ask the server for more: a token sent as a
    // header, never decoded (Mealie's mealie.access_token brings
    // /api/users/self). Each such name is checked alone.)
    const decoded = ids.filter((id) => m.storageLayers[`storage:${id}`]?.length);
    const asks = [];
    if (scope.auth) {
      for (const id of ids.filter((x) => !decoded.includes(x) && declaredCookies.includes(x.slice('cookie:'.length)))) {
        const one = await renderer.render(scope.route, { ...worldOf(scope), storage: [...new Set([...(storageFor(true) ?? []), id])].sort() });
        const fresh = one.endpoints.filter((e) => !base.endpoints.includes(e));
        if (fresh.length) { asks.push(id); log(`    cookie ${id.slice('cookie:'.length)}: planted, the page asks for ${fresh.slice(0, 3).join(', ')}`); }
      }
    }
    const read = [...decoded, ...asks];
    read.forEach((id) => storageKeys.add(id));
    if (session) session = [...new Set([...session, ...read])].sort();
    if (read.length) log(`    cookies the page uses: ${read.join(', ')} (names from the callers of its cookie reads, and the app's own declarations)`);
    return read.length > 0;
  }

  // (Exploring starts where the given URL points: a deployed app may live under a path.)
  const start = (() => { const u = new URL(appUrl); return u.pathname + (u.hash.length > 2 && u.hash.startsWith('#/') ? u.hash : ''); })();
  const queue = [start];
  let currentRoute = start;
  let appScripts = null;
  // Progress of the route being explored: renders, time per render, app
  // blocks reached, fields searched; sampled every minute.
  const search = { fields: 0 };
  const notConverged = [];
  const scopePath = new URL(appUrl).pathname.replace(/[^/]*$/, '');
  const visited = new Set();
  // (An app whose routes are hash routes routes no path in the page: a path
  // that loaded cold runs none of its code is the host's, not reached by
  // navigating in the page, where the app shows its own route for the hash.)
  const byHash = () => hashRouter ?? [...visited, ...queue].some((r) => r.includes('#/'));
  // A route is known by its path with planted values as parameters:
  // /profile/item-1 and /profile/Lorem%20ipsum%20dolor%201 are one page.
  const routeKey = (r) => { const [p, h = ''] = r.split('#'); return plantedPath(p) + (h ? `#${plantedPath(h)}` : ''); };
  const known = new Set([start].map(routeKey));
  // Seed routes: the app's OWN route table (extract-routes, URL-only) fed in as
  // entry points, so coverage measures "can every defined route be rendered and
  // checked", not "is every route linked from a page we happened to reach". This
  // is how a product uses the denominator — extract the routes, then check each.
  // Each is a pattern of the table (/customers/create, /profile/@:user). They
  // are queued once the start page has rendered: on a hash router
  // (PocketBase's admin, react-admin) a route is `<base>#/customers/create`,
  // and the start page's links and address say which router it is. A
  // parameter is filled with a readable placeholder (user-1), unless a link of
  // the app's own already names that route; and once a link gives a value
  // (/profile/@johndoe for /profile/@:user), the routes under the same parent
  // are filled with it (/profile/@johndoe/favorites): a placeholder can name
  // nothing the app has (the not-found screen), the app's own value names a
  // real one. (Only under the same parent: an order's id isn't a category's.)
  // A parameter the router constrains with a regex of its own
  // (/projects/:projectId(\d+)/settings/edit, a saved filter's
  // :projectId(-[2-9]\d*|-1\d+)) is filled with a value it matches (1, -2),
  // and an id (:id, :projectId) with a number, as the app's own ids are: a
  // placeholder no route of it matches is the not-found screen, not the route.
  // A catch-all (/:pathMatch(.*)) is seeded only while no route the run found
  // is left to it alone: it is the address no other route of the app takes.
  const PARAM = /:(\w+)(?:\(((?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*)\))?([?*+])?/g;
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = seedRoutes.flatMap((p) => {
    const names = [];
    const res = {};
    let rest = false;
    // (The same pattern with every parameter allowed empty.)
    const empties = [];
    const body = p.split('/').map((seg) => {
      if (seg === '*') { rest = true; empties.push('.*'); return '.*'; }
      let out = '', outEmpty = '', from = 0;
      for (const m of seg.matchAll(PARAM)) {
        out += esc(seg.slice(from, m.index));
        outEmpty += esc(seg.slice(from, m.index));
        from = m.index + m[0].length;
        // (An empty constraint is none: Nuxt writes a parameter :no(), and a
        // regex matching only nothing would never take the app's own link
        // /genre/28/movie, leaving a made-up value in its place.)
        const [, n, given, mod] = m;
        const re = given || '[^/]+';
        names.push(n);
        res[n] = re;
        const any = re === '.*' || mod === '*' || mod === '+';
        if (any) rest = true;
        out += `(?<${n}>${any ? '.*' : `(?:${re})`})`;
        outEmpty += any ? '.*' : `(?:${re})?`;
      }
      empties.push(outEmpty + esc(seg.slice(from)));
      return out + esc(seg.slice(from));
    }).join('/');
    const parent = p.includes(':') ? p.slice(0, p.indexOf(':')) : p;
    try { return [{ pattern: p, names, res, rest, parent, re: new RegExp(`^${body}/?$`), empty: new RegExp(`^${empties.join('/')}/?$`) }]; } catch { return []; }
  });
  const paramValues = new Map(); // parent \0 parameter name -> the first value the app's links gave it
  let hashRouter = null;
  const seedOf = (path) => (hashRouter ? `${scopePath}#${path}` : `${scopePath}${path.slice(1)}`);
  const valueOf = (q, n) => {
    const known = paramValues.get(`${q.parent}\u0000${n}`);
    if (known != null) return known;
    const fits = (v) => { try { return new RegExp(`^(?:${q.res[n]})$`).test(v); } catch { return false; } };
    return [...(/(?:^|[a-z_])(?:id|Id|ID)$/.test(n) ? ['1'] : []), `${n}-1`, '1', '-2', 'a'].find(fits) ?? `${n}-1`;
  };
  const fillOf = (q) => {
    let out = '', from = 0;
    for (const m of q.pattern.matchAll(PARAM)) { out += q.pattern.slice(from, m.index) + valueOf(q, m[1]); from = m.index + m[0].length; }
    return (out + q.pattern.slice(from)).replace(/\*/g, 'all');
  };
  // (A path no pattern of the table takes, one takes with a parameter empty.)
  const emptyParam = (path) => !!path && !patterns.some((q) => q.re.test(path)) && patterns.some((q) => !q.rest && q.names.length && q.empty.test(path));
  // (Whether a route the run has is this pattern's: a catch-all's only when no other pattern takes it.)
  const takes = (q, path) => q.re.test(path) && !(q.rest && patterns.some((o) => !o.rest && o.re.test(path)));
  // (The table pattern with parameters a route is an instance of, or null; and the patterns
  // explored with a full search, signed in or out.)
  const patternOf = (r) => patterns.find((q) => q.names.length && takes(q, pathIn(r)))?.pattern ?? null;
  const explored = new Set();
  const found = []; // every route queued, in order
  const push = (r) => { const k = routeKey(r); if (known.has(k)) return false; known.add(k); queue.push(r); found.push(r); return true; };
  // (The route path a queued route is, within the app: after the base, or the fragment.)
  const pathIn = (r) => { try { return decodeURIComponent(r.includes('#') ? r.slice(r.indexOf('#') + 1).split('?')[0] : `/${r.slice(scopePath.length)}`.replace(/^\/\//, '/')); } catch { return ''; } };
  // A guard the app's code shows comparing a route parameter with a field
  // (guardEqualitiesIn): the routes with that parameter are filled with the
  // field's value, so the route and the data agree from the first render.
  // A field still unknown is given the parameter's value, the same in both.
  // (Mealie: /g/:groupSlug()/r/create… filled from a link's zq…x while
  // users/self.groupSlug was another marker: group-only sent all 10 home.)
  const fieldsNamed = (name) => {
    const out = [];
    const walk = (endpoint, v, path) => {
      if (!v || typeof v !== 'object' || Array.isArray(v) || out.length > 20) return;
      for (const [k, x] of Object.entries(v)) {
        const p = path ? `${path}.${k}` : k;
        if (k === name) out.push({ endpoint, path: p, value: x });
        else walk(endpoint, x, p);
      }
    };
    for (const [endpoint, body] of shapes.byEndpoint) walk(endpoint, body, '');
    return out;
  };
  const agreed = new Set(); // patterns with a parameter filled from a field a guard compares it with
  const agree = () => {
    for (const { param, field } of equalities) {
      const qs = patterns.filter((q) => q.names.includes(param));
      if (!qs.length) continue;
      const fields = fieldsNamed(field);
      if (!fields.length) continue;
      const known = fields.find((f) => typeof f.value === 'string' || typeof f.value === 'number');
      const value = known ? String(known.value) : `${param}-1`;
      if (!known) for (const f of fields) {
        shapes.setAt(f.endpoint, f.path, value);
        register(shapes, `${f.endpoint}|${f.path}`, { type: 'text', value, evidence: `equal to the route's ${param} (a guard compares them)` }, 'seed');
      }
      for (const q of qs) { paramValues.set(`${q.parent}\u0000${param}`, value); agreed.add(q); }
      log(`    ${param}: filled with ${field}'s value (${JSON.stringify(value)}): a guard compares them`);
    }
  };
  const seed = (links) => {
    if (!patterns.length || hashRouter !== null) return;
    // (Or the start page landed on a hash route: react-admin's sign-in page
    // links nothing, but its start lands on <base>#/login; seeded as paths,
    // /react-admin-demo/customers drew #/ like every other, 18 routes one page.)
    hashRouter = links.some((h) => /^#\/|\/#\//.test(h)) || start.includes('#/') || landings.some((l) => l.route === start && /#\//.test(l.at ?? ''));
    log(`  seeding ${patterns.length} routes of the app's route table (${hashRouter ? 'a hash router: <base>#/route' : 'paths'})`);
    agree();
    for (const r of [...found]) learnParams(r);
    // (A route the start page linked with another value is filled anyway: its
    // guard sends the link's value home, /g/other-group/create.)
    for (const q of patterns) if (q.pattern !== '/' && (agreed.has(q) || !found.some((r) => takes(q, pathIn(r))))) push(seedOf(fillOf(q)));
    // (Routes asked for first (--seed-routes) go ahead of the links the start
    // page showed: Twenty's run went / then /welcome and spent itself there,
    // its sidebar's /settings pages never visited, slot 52.)
    for (const first of [...firstRoutes].reverse()) {
      const i = queue.findIndex((r) => pathIn(r) === first);
      if (i > 0) queue.unshift(...queue.splice(i, 1));
    }
  };
  function learnParams(r) {
    if (hashRouter === null) return;
    const path = pathIn(r);
    for (const p of patterns) {
      const g = takes(p, path) ? path.match(p.re)?.groups : null;
      if (!g) continue;
      const fresh = Object.entries(g).filter(([n, v]) => v && !/-1$/.test(v) && !paramValues.has(`${p.parent}\u0000${n}`));
      if (!fresh.length) continue;
      for (const [n, v] of fresh) paramValues.set(`${p.parent}\u0000${n}`, v);
      for (const q of patterns) {
        if (q === p || q.parent !== p.parent || !q.names.every((n) => paramValues.has(`${q.parent}\u0000${n}`))) continue;
        if (push(seedOf(fillOf(q)))) log(`    ${q.pattern}: filled from the app's own link ${r}`);
      }
    }
  }
  const enqueue = (links, route) => {
    for (const href of links) {
      try {
        const u = new URL(href, renderer.origin + route);
        // Hash routes (#/login) are routes of their own; #/ is the page itself.
        const next = u.hash.length > 2 && u.hash.startsWith('#/') ? `${u.pathname}${u.hash}` : u.pathname;
        // (A link built from a value of the wrong type, /profile/@[object
        // Object], is the garbage it shows, not a page.)
        const broken = decodeURIComponent(next).split(/[/#@?=&]/).some((seg) => GARBAGE.includes(seg))
          // (nor is a link value the engine synthesized: data, not a page of the app)
          || [next, u.pathname].some((p) => { const n = Number(p.match(/(\d+)$/)?.[1]); return n && p.endsWith(VALUES.link(n)); })
          // (nor is a link with a parameter left empty, /profile/@ from an
          // empty user name: no route of the table takes it, one would with
          // that parameter empty)
          || emptyParam(pathIn(next));
        // (An app deployed under a path is the pages under it: the rest of the site is another site.)
        const inside = u.pathname.startsWith(scopePath);
        if (u.origin === renderer.origin && inside && !broken && push(next)) learnParams(next);
      } catch {}
    }
  };
  // (A run that reaches its memory budget stops with what it kept, noting where.)
  let stopped = null;

  // Build the report from everything kept so far and write states.json. Called
  // after every route (incremental persistence) and by the crash guard, so no
  // failure — not even an uncaught async one — can leave the run with no output.
  const flush = () => {
    const types = Object.fromEntries([...shapes.fields].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, f]) => [k, { type: f.type, evidence: f.evidence, alternatives: f.alternatives, ...(f.identity && { identity: f.identity }), ...(f.at && { at: f.at }) }]));
    const synthesized = Object.keys(shapes.toJSON()).filter((k) => !k.startsWith('storage:') && !k.startsWith('decoded:') && !k.includes(' ['));
    const report = {
      format: FORMAT, app: appUrl, seconds: (Date.now() - started) / 1000, renders: renderer.stats,
      routes: [...visited], storageKeys: [...storageKeys], session, ...(provisional.size && { provisional: [...provisional] }), ...(contractFaults.length && { contractFaults }), ...(contract && { contractGaps: contractGaps() }), storageLayers, endpoints: shapes.toJSON(), types,
      // Where the data the states show came from: endpoints the engine
      // answered with synthesized data, and requests answered in the browser.
      data: { synthesized, ...(serviceWorkers.size && { serviceWorkers: [...serviceWorkers] }), ...(inBrowser.size && { answeredInBrowser: [...inBrowser].sort() }) },
      coveredBlocks: covered.size, blocks: [...covered].sort(), states, landings, bodies, links: Object.fromEntries(routeLinks),
      ...(incremental && { incremental }), ...(stopped && { stopped }), ...(notConverged.length && { notConverged }), ...(converged.length && { coverageStoppedGrowing: converged }), ...(variantRuns.length && { variantRuns }), ...(threwBases.length && { basesThrew: threwBases }), ...(stalls.length && { searchStopped: stalls }), guards: guardsRead,
    };
    writeProject(process.cwd(), join(outDir, 'states.json'), JSON.stringify(report, null, 2));
    return report;
  };

  // The route currently being explored, as a deferred the guard can reject so an
  // async transport crash is contained to that route. A transport crash with no
  // route in flight (between routes, or during close) can't corrupt our own
  // state, so we flush and carry on rather than die with no output; anything
  // else uncaught is a real fault — flush what we have, then let it stand.
  let active = null;
  const onAsyncCrash = (e) => {
    if (active && isTransportCrash(e)) { const d = active; active = null; d.reject(new TransportCrash(String(e?.message ?? e).split('\n')[0].slice(0, 200))); return; }
    try { flush(); } catch {}
    if (isTransportCrash(e)) { log(`  ! uncaught transport error (no route in flight): ${String(e?.message ?? e).split('\n')[0]}; states flushed`); return; }
    log(`  ! uncaught ${String(e?.message ?? e).split('\n')[0]}; states flushed to ${outDir}${e?.stack ? `\n      ${e.stack.split('\n').slice(1, 4).map((l) => l.trim()).join('\n      ')}` : ''}`);
    process.exit(1);
  };
  process.on('uncaughtException', onAsyncCrash);
  process.on('unhandledRejection', onAsyncCrash);
  // (A run stopped from outside, a timeout's SIGTERM, keeps what it found:
  // slot 25's Twenty and Mealie runs, stopped at their limits, left no
  // states.json to score.)
  const logGaps = () => { const g = contract ? contractGaps() : []; if (g.length) log(`  contract gaps: ${g.length} GraphQL operation(s) the app asked for that the contract doesn't declare: ${g.join(', ')}`); };
  const onStop = (signal) => { try { flush(); logGaps(); } catch {} log(`  ! stopped (${signal}); states flushed to ${outDir}`); process.exit(124); };
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);
  // (On Windows a timeout ends the process with no signal to catch: the run
  // keeps its own limit, WRKR_RUN_BUDGET_MS, and stops itself the same way.
  // Counted from the process's start, not from here: Mealie's boot took 140 s
  // before this line, and the timeout outside ended the run first, with no
  // states.json (slot 31).)
  const runLimit = RUN_BUDGET_MS > 0 ? setTimeout(() => onStop(`run budget ${Math.round(RUN_BUDGET_MS / 1000)} s spent`), Math.max(0, RUN_BUDGET_MS - process.uptime() * 1000)) : null;
  runLimit?.unref();
  const removeGuards = () => { process.off('uncaughtException', onAsyncCrash); process.off('unhandledRejection', onAsyncCrash); process.off('SIGTERM', onStop); process.off('SIGINT', onStop); clearTimeout(runLimit); };

  // Run a route's work racing a crash deferred: an async transport error thrown
  // during it rejects the race with TransportCrash (caught below as a route
  // failure) instead of escaping to kill the process.
  const withCrashGuard = (fn) => {
    const d = {};
    d.promise = new Promise((_, rej) => { d.reject = rej; });
    active = d;
    const work = (async () => fn())();
    work.catch(() => {}); // the route is abandoned on a crash; swallow its late rejection
    return Promise.race([work, d.promise]).finally(() => { if (active === d) active = null; });
  };

  // Incremental exploration. The states an earlier run of this app kept
  // (outDir/states.json; not with relearn) are replayed, each in its saved
  // world, and checked against its fingerprint. A route is learned again
  // only if one of its states no longer matches:
  //   - code it covered changed: a function it ran exists nowhere in the
  //     app's code now (function level: an edit to code it didn't run, in
  //     the same file or not, or a renamed bundle, changes nothing);
  //   - the replay differs: misses more of its functions than render noise,
  //     runs code no saved state of the route ran, has another structure, or
  //     throws where it didn't (or the reverse);
  // and a route no earlier run reached (a link a replay shows) is explored.
  // Everything else is kept as it was, without searching.
  const priorPath = join(outDir, 'states.json');
  let prior = null;
  if (!relearn && existsSync(priorPath)) {
    try { prior = JSON.parse(readOwn(process.cwd(), priorPath)); } catch {}
    if (prior && (prior.app !== appUrl || prior.format !== FORMAT)) { log(`  earlier exploration in ${outDir} is ${prior.app !== appUrl ? `of another app (${prior.app})` : 'from an older engine'}: learning from scratch`); prior = null; }
  }
  if (prior) {
    const t = Date.now();
    log(`replay ${prior.states.length} saved states of ${prior.routes.length} routes`);
    const shots = new Map(prior.states.map((s) => { try { return [s.id, readFileSync(ownPlace(process.cwd(), join(outDir, `${s.id}.png`)))]; } catch { return [s.id, null]; } }));
    renderer.indexCode = true;
    // (A replay that fails sends its route back to be learned.)
    const failed = (e) => ({ crashed: true, errors: [String(e?.message ?? e)], blocks: new Set(), functions: new Set(), code: new Set(), thrown: [], links: [] });
    // (A saved loading or partial state is compared with the same phase of its render.)
    const phaseOf = (s) => (m) => (s.phase && m.phases ? m.phases.find((p) => p.phase === s.phase) ?? m.phases.find((p) => p.signature === s.signature) ?? m : m);
    const replays = await Promise.all(prior.states.map((s) => renderer.render(s.route, worldOfState(prior, s), { cache: false, budget: false }).then(phaseOf(s)).catch(failed)));
    renderer.indexCode = false;
    const stale = new Map();
    const byRoute = new Map();
    prior.states.forEach((s, i) => byRoute.set(s.route, [...(byRoute.get(s.route) ?? []), i]));
    // (The app's code is every function any replay parsed: a lazily loaded
    // chunk one route's replay didn't load is still there.)
    const code = new Set(replays.flatMap((m) => [...m.code]));
    // A difference only counts if it repeats: a state that differs is
    // rendered once more, and differs only in what both renders agree on
    // (an app whose data is random on each load, such as one mocking its
    // server in the browser, shows other rows each time: what changes from
    // load to load isn't a change to the app).
    const whyStale = (s, ms, savedAll) => {
      const saved = s.fingerprint?.functions ?? [];
      const ran = (h) => ms.some((m) => m.functions.has(h));
      const missing = saved.filter((h) => !ran(h));
      const changed = missing.filter((h) => !code.has(h));
      const unseen = [...ms[0].functions].filter((h) => !savedAll.has(h) && ms.every((m) => m.functions.has(h)));
      const noise = Math.max(REPLAY_NOISE_FUNCTIONS, saved.length * REPLAY_NOISE_FRACTION);
      const same = (f) => ms.every((m) => f(m) === f(ms[0]));
      return ms.some((m) => m.crashed) ? `replay failed (${ms.find((m) => m.crashed).errors[0]})`
        : changed.length ? `code it covered changed (${changed.length} of the ${saved.length} functions it ran are gone)`
        : missing.length > noise ? `replay ran ${missing.length} fewer of its ${saved.length} functions`
        : unseen.length > noise ? `replay ran ${unseen.length} functions no saved state of the route ran`
        : same((m) => m.signature) && ms[0].signature !== s.signature ? 'replay has another accessibility structure'
        : same((m) => !!m.thrown.length) && !!ms[0].thrown.length !== !!s.threw ? (s.threw ? 'replay no longer throws' : `replay threw: ${ms[0].thrown[0]}`)
        : null;
    };
    const savedOf = (idx) => new Set(idx.flatMap((i) => prior.states[i].fingerprint?.functions ?? []));
    const doubt = [...byRoute].flatMap(([, idx]) => idx.filter((i) => whyStale(prior.states[i], [replays[i]], savedOf(idx))));
    renderer.indexCode = true;
    const again = new Map(await Promise.all(doubt.map(async (i) => [i, await renderer.render(prior.states[i].route, worldOfState(prior, prior.states[i]), { cache: false, budget: false }).then(phaseOf(prior.states[i])).catch(failed)])));
    renderer.indexCode = false;
    again.forEach((m) => m.code.forEach((h) => code.add(h)));
    for (const [route, idx] of byRoute) {
      const savedAll = savedOf(idx);
      for (const i of idx) {
        const why = again.has(i) && whyStale(prior.states[i], [replays[i], again.get(i)], savedAll);
        if (why) { stale.set(route, `state ${prior.states[i].id}: ${why}`); break; }
      }
    }
    // (A route not reached any more is dropped: the routes kept are those
    // reached again, from the start page's links outwards.)
    for (const [route, idx] of byRoute) {
      if (stale.has(route)) continue;
      visited.add(route);
      known.add(routeKey(route));
      for (const i of idx) {
        const s = prior.states[i], m = replays[i];
        const id = String(states.length).padStart(3, '0');
        const shot = shots.get(s.id);
        if (shot) writeProject(process.cwd(), join(outDir, `${id}.png`), shot);
        const [cov, sigs] = s.threw ? [coveredThrew, signaturesThrew] : [covered, signatures];
        m.blocks.forEach((b) => cov.add(b));
        sigs.add(m.signature);
        noteServiceWorker(m);
        noteLinks(route, m.links);
        states.push({ ...s, id, fingerprint: fingerprintOf(m) });
      }
    }
    for (const route of byRoute.keys()) if (!stale.has(route)) enqueue(routeLinks.get(route) ?? [], route);
    for (const l of prior.landings ?? []) if (byRoute.has(l.route) && !stale.has(l.route)) landings.push(l);
    if (byRoute.has(start) && !stale.has(start)) seed(routeLinks.get(start) ?? []);
    if (byRoute.has(start) && !stale.has(start)) {
      appScripts = new Set(byRoute.get(start).flatMap((i) => [...replays[i].blocks].map((b) => b.slice(0, b.lastIndexOf('#')))));
      session = prior.session ?? null;
      for (const k of prior.storageKeys ?? []) storageKeys.add(k);
      Object.assign(storageLayers, prior.storageLayers ?? {});
    }
    // (Routes learned again keep their place: the start page first.)
    for (const route of [...stale.keys()].sort((a, b) => (a === start ? -1 : b === start ? 1 : 0))) {
      log(`  relearn ${route}: ${stale.get(route)}`);
      if (route !== start) { known.add(routeKey(route)); queue.push(route); }
    }
    incremental = { priorStates: prior.states.length, reusedStates: states.length, reusedRoutes: visited.size, relearned: [...stale].map(([route, why]) => ({ route, why })), replaySeconds: Math.round((Date.now() - t) / 1000) };
    log(`replayed in ${incremental.replaySeconds} s: ${states.length} states on ${visited.size} routes unchanged; ${stale.size} routes to learn again`);
  }

  // Breadth first (WRKR_BREADTH): once the start page is learned (its world,
  // the session, the route table's seeds), every route queued is learned
  // (its search; no repair, no variants), signed out and in: kept if it runs
  // new code or shows a new structure, its links followed, states.json written. That
  // alone is the run's route reach. Then routes are explored in depth, those
  // with the fewest states kept first. (A depth-first run spent its whole
  // time on Mealie's first 7 routes of 62.)
  const BREADTH = !!process.env.WRKR_BREADTH;
  const based = new Set();
  const deferred = new Set();
  const repairedThrows = new Set();
  const pass0 = async () => {
    const t = Date.now(), n0 = states.length, r0 = renderer.stats.renders, k0 = renderer.stats.checks ?? 0;
    // (The files that ran, app code or library (render.js m.ran); a saved state has its blocks' files only.)
    const scriptsOf = (m) => new Set([...(m.ran ?? []), ...[...m.blocks].map((b) => b.slice(0, b.lastIndexOf('#')))]);
    const hasApp = (m) => [...scriptsOf(m)].some((u) => appScripts.has(u));
    const notApp = new Set();
    // (What a render gave, landed, its links followed, kept if new.)
    const took = async (route, auth, m) => {
      hinted(m);
      landings.push(landingOf(route, auth, m));
      enqueue(m.links, route);
      noteLinks(route, m.links);
      noteServiceWorker(m);
      return !m.thrown?.length && (await keep(m, { route, auth }));
    };
    // Step 1: a base render of every route, signed out and in, in the world
    // the start page learned. Most of an app's payloads are its own, asked by
    // every page: on Vikunja this alone reached 44 of 56 routes in 602 s.
    const needs = [];
    // (A batch of routes in lockstep (lockstep.js): their renders at once, a
    // round at a time, each round's worlds made from what the earlier rounds
    // taught, and what each render teaches (hints, states kept, code
    // credited) learned in route order, not in the order renders finish:
    // at the same 1000 renders Vikunja scored 43 and 37, slot 190.)
    const one = async (route, ask) => {
      based.add(route);
      for (const auth of [false, true]) {
        if (auth && !serverData && !storageFor(true).length) continue;
        let m = await ask(() => renderer.render(route, worldOf({ route, auth, storage: storageFor(auth) })));
        // (As the depth pass does: a route loaded cold that runs none of the
        // app's code is reached by navigating in the page; still none, not the app.)
        if (!auth && appScripts && !hasApp(m) && route !== start && !route.includes('#') && !byHash()) {
          renderer.clientNav.add(route);
          m = await ask(() => renderer.render(route, worldOf({ route, auth, storage: storageFor(auth) })));
          if (!hasApp(m)) renderer.clientNav.delete(route);
        }
        if (!auth && appScripts && !hasApp(m)) { notApp.add(route); return; }
        // (Sent elsewhere signed in: its guard read, readGuard. Mealie's admin
        // routes: one flip, user.admin, lets every one of them in.)
        if (auth && m.at && !m.signIn && routeKey(m.at) !== routeKey(route)) m = (await readGuard(route, { route, auth, storage: storageFor(auth) }, m, PASS0_GUARD_TRIES)) ?? m;
        // (A field it saw unknown that a hint has typed, rendered again: the page as the world now is, not the throw.)
        if (hinted(m)) m = await ask(() => renderer.render(route, worldOf({ route, auth, storage: storageFor(auth) })));
        const kept = await took(route, auth, m);
        // (Learned in step 2: a page that threw, is blank, kept nothing, or
        // is broken as the scorer judges a state (coverage-from-run
        // brokenReason): a page that shows an error. Vikunja's every page drew
        // "e.hex_color.startsWith is not a function" in a toast, the projects'
        // fields still unknown: none threw, all were kept, none was learned,
        // and 33 routes were reached only broken, curve 136.)
        const broken = shownBroken(m);
        if (m.thrown?.length || (m.textLength ?? 0) < 20 || !kept || broken) needs.push({ route, auth, why: m.thrown?.length ? `throws (${m.thrown[0].slice(0, 80)})` : (m.textLength ?? 0) < 20 ? 'blank' : broken ? `broken: ${broken}` : 'kept nothing new' });
      }
    };
    // (Links a route shows are rendered too, up to the run's route limit. A
    // batch of routes at once (a render is a browser session of its own: one
    // at a time, Vikunja's slot 20 rendered 30 routes in 17 min, the batched
    // overnight pass 56 in 10), and states.json written after each batch, so
    // a run its limit stops keeps what step 1 reached.)
    for (let todo; (todo = queue.filter((r) => !visited.has(r) && !based.has(r)).slice(0, Math.max(0, maxRoutes - visited.size - based.size))).length;) {
      for (let i = 0; i < todo.length; i += VARIANT_BATCH) {
        await withCrashGuard(() => lockstep(todo.slice(i, i + VARIANT_BATCH), (r, ask) => one(r, ask).catch((e) => {
          if (e instanceof RouteBudget || e instanceof TransportCrash) { log(`  ! pass 0 ${r}: ${e.message}`); return; }
          throw e;
        }))).catch((e) => { if (e instanceof TransportCrash) log(`  ! pass 0: transport crash contained (${e.message})`); else throw e; });
        flush();
      }
    }
    for (const r of notApp) { queue.splice(queue.indexOf(r), 1); log(`route ${r}: runs none of the app's scripts, not explored`); }
    const snapshot = (name, extra) => { const report = flush(); writeProject(process.cwd(), join(outDir, name), JSON.stringify({ ...report, pass0: { ...extra, sinceStart: Math.round((Date.now() - started) / 1000) } }, null, 2)); };
    snapshot('states-pass0.json', { seconds: Math.round((Date.now() - t) / 1000) });
    log(`pass 0: ${based.size} routes, a base render each signed out and in: ${states.length - n0} states kept, ${renderer.stats.renders - r0} renders (${(renderer.stats.checks ?? 0) - k0} of them checks of a swap), ${Math.round((Date.now() - t) / 1000)} s (${Math.round((Date.now() - started) / 1000)} s since the run started); states-pass0.json written. ${needs.length} route passes to learn`);
    // Step 2: those learned, each search capped at PASS0_LEARN_RENDERS renders
    // (one route's payloads can't stall the pass: a signed-in Vikunja learn
    // took 140 s), and a page that still throws repaired once per throw (the
    // payloads are mostly shared: one repair fixes the world the others use;
    // Mealie's every page threw "Z.value is not iterable").
    const t2 = Date.now(), n2 = states.length, r2 = renderer.stats.renders;
    for (const { route, auth, why } of needs) {
      await withCrashGuard(async () => {
        const t0 = Date.now(), c0 = renderer.stats.renders;
        renderer.seen = new Set();
        renderer.seenSignatures = new Set();
        renderer.routeRenders = 0;
        renderer.lastGain = 0;
        renderer.renderCap = PASS0_LEARN_RENDERS;
        let m, repaired = '';
        // (Most payloads are shared: a field one route's learning found
        // fixes the others' base. Rendered again first in the world learned
        // so far (the same world is a cached render), a page now clean is
        // kept as it is, not learned again.)
        if (why.startsWith('broken: ')) {
          const again = await renderer.render(route, worldOf({ route, auth, storage: storageFor(auth) }));
          if (!again.thrown?.length && (again.textLength ?? 0) >= 20 && !shownBroken(again) && (!auth || !again.at || again.signIn || routeKey(again.at) === routeKey(route))) {
            renderer.renderCap = null; renderer.seen = null; renderer.deadline = null; renderer.passEnd = null;
            const kept = await took(route, auth, again);
            log(`  pass 0b ${route}${auth ? ' (signed in)' : ''} (${why}): clean in the world learned since${kept ? '; kept' : ''}`);
            return;
          }
        }
        try {
          m = await learn(route, auth);
          renderer.renderCap = null;
          const throw0 = dataThrows(m)[0];
          if (throw0 && !repairedThrows.has(`${auth}|${throw0}`)) {
            repairedThrows.add(`${auth}|${throw0}`);
            m = await repair(route, auth, m, renderer.now() + ROUTE_BUDGET_MS);
            repaired = m.thrown?.length ? ', repair left it throwing' : ', repaired';
          }
        } finally { renderer.renderCap = null; renderer.seen = null; renderer.deadline = null; renderer.passEnd = null; }
        const kept = await took(route, auth, m);
        log(`  pass 0b ${route}${auth ? ' (signed in)' : ''} (${why}): learned in ${renderer.stats.renders - c0} renders, ${Math.round((Date.now() - t0) / 1000)} s${repaired}${m.thrown?.length ? `; the page throws (${m.thrown[0].slice(0, 100)})` : kept ? '; kept' : ''}`);
      }).catch((e) => {
        if (e instanceof RouteBudget || e instanceof TransportCrash) { log(`  ! pass 0b ${route}: ${e.message}`); return; }
        throw e;
      });
      flush();
    }
    for (const r of deferred) queue.push(r);
    // (Fewest states kept first; the queue's order otherwise.)
    const kept = (r) => states.filter((s) => s.route === r).length;
    const order = new Map(queue.map((r, i) => [r, i]));
    queue.sort((a, b) => kept(a) - kept(b) || order.get(a) - order.get(b));
    snapshot('states-pass0b.json', { seconds: Math.round((Date.now() - t) / 1000), learnSeconds: Math.round((Date.now() - t2) / 1000) });
    log(`pass 0b: ${needs.length} route passes learned (at most ${PASS0_LEARN_RENDERS} renders each): ${states.length - n2} states kept, ${renderer.stats.renders - r2} renders, ${Math.round((Date.now() - t2) / 1000)} s (${Math.round((Date.now() - started) / 1000)} s since the run started); states-pass0b.json written. Now in depth, fewest states first`);
  };

  // A route that sends the signed-in user elsewhere may have a guard that
  // lets only some users in, comparing a field of the user: Mealie's
  // admin-only middleware, if (!user.value?.admin) return navigateTo('/').
  // The fields the redirecting render read whose value lets no one in
  // (false, 0, null, empty, unknown), the names guards compare first
  // (admin, role, is…, can…), are set to a value that does, one at a time,
  // GUARD_TRIES renders at most; the first that keeps the route on its own
  // page is that route's world (guardFlips: for it alone, as a session
  // variant; every other route keeps its user).
  const GUARD_TRIES = 10;
  const GUARD_NAME = /admin|role|permission|perm|^can[A-Z_]|^is[A-Z_]|^has[A-Z_]|advanced|staff|super|owner|manage|privileg|level|plan|tier|pro\b|premium/i;
  const shut = (v) => v === undefined || v === false || v === 0 || v === null || v === '' || isPlaceholder(v);
  // (Every route whose guard was read, and whether a user it lets in was
  // found: states.json guards. A route sent elsewhere signed in counts as
  // a redirect, coverage-from-run, only where its guard was read and none was.)
  const guardsRead = [];
  const passedFlips = [];
  async function readGuard(route, scope, m, limit = GUARD_TRIES) {
    const cands = [];
    for (const e of [...(m.touched?.app ?? []), ...(m.missing?.app ?? [])]) {
      const [endpoint, path, prop] = split(e);
      const p = (prop && !prop.startsWith('@') ? (path ? `${path}.${prop}` : prop) : path).replace(/\[\d+\]/g, '[]');
      // (Not a list's iteration, items.@iterate: no field of the user.)
      if (!p || p.includes('[]') || p.includes('@') || !shapes.byEndpoint.has(endpoint) || !shut(shapes.at(endpoint, p))) continue;
      if (cands.some((c) => c.endpoint === endpoint && c.path === p)) continue;
      cands.push({ endpoint, path: p, named: GUARD_NAME.test(p.split('.').pop()) });
    }
    cands.sort((a, b) => b.named - a.named);
    // (A flip that let another route in first: one guard, Mealie's admin-only, keeps many routes.)
    // (Every flip that let a route in, whether or not this render read its field:
    // a guard that redirects before reading the user, or reads it in code not
    // counted as the app's, still compares the same field. Mealie's
    // /manage/users read none, yet admin-only guards it.)
    const plan = [...passedFlips.filter((f) => shapes.byEndpoint.has(f.endpoint)), ...cands.flatMap((c) => (/role|level|plan|tier/i.test(c.path.split('.').pop()) ? ['admin', true] : [true]).map((value) => ({ ...c, value })))];
    let tries = 0;
    // (First, every field a guard is named for that this redirect read, set
    // at once to a value that lets one in; rendered, the fields that render
    // reads next are added, and so on: a guard is the route's own reads,
    // and one that compares two fields reads the second only once the first
    // lets one past (!me.canManage || !me.advanced). Then those with every
    // flip that let another route in. With the passed flips first, one field
    // at a time, and two tries a route in pass 0, Mealie's /household
    // (canManageHousehold) and /household/webhooks (it and advanced) never
    // had their own fields tried; 17 deep routes stayed out, scoreboard
    // 2026-11-18.)
    const open = (c) => ({ endpoint: c.endpoint, path: c.path, value: /role|level|plan|tier/i.test(c.path.split('.').pop()) ? 'admin' : true });
    const has = (set, f) => set.some((x) => x.endpoint === f.endpoint && x.path === f.path);
    const guardReads = (r) => {
      const out = [];
      for (const e of [...(r?.touched?.app ?? []), ...(r?.missing?.app ?? [])]) {
        const [endpoint, path, prop] = split(e);
        const p = (prop && !prop.startsWith('@') ? (path ? `${path}.${prop}` : prop) : path).replace(/\[\d+\]/g, '[]');
        if (!p || p.includes('[]') || p.includes('@') || !shapes.byEndpoint.has(endpoint) || !GUARD_NAME.test(p.split('.').pop())) continue;
        if (!has(out, { endpoint, path: p })) out.push({ endpoint, path: p });
      }
      return out;
    };
    const tryGuard = async (set) => {
      tries++;
      guardFlips.set(route, set);
      const r = await renderer.render(route, worldOf(scope)).catch(() => null);
      if (r && !r.crashed && !r.signIn && r.at && routeKey(r.at) === routeKey(route)) {
        for (const f of set) if (!passedFlips.some((x) => x.endpoint === f.endpoint && x.path === f.path && x.value === f.value)) passedFlips.push(f);
        guardsRead.push({ route, passed: true, field: set.map((f) => `${f.endpoint}|${f.path}`).join(' + '), value: set.map((f) => f.value), tries });
        log(`    ${route} (signed in): its guard lets ${set.map((f) => `${f.path} = ${JSON.stringify(f.value)}`).join(' and ')} in (${tries} tries): the route's world`);
        return { r };
      }
      guardFlips.delete(route);
      return { next: guardReads(r) };
    };
    let own = cands.filter((c) => c.named).map(open);
    while (own.length && tries < limit) {
      const { r, next } = await tryGuard(own);
      if (r) return r;
      const more = next.filter((f) => !has(own, f) && shut(shapes.at(f.endpoint, f.path))).map(open);
      if (!more.length) break;
      own = [...own, ...more];
    }
    const withPassed = [...own, ...passedFlips.filter((f) => shapes.byEndpoint.has(f.endpoint) && !has(own, f))];
    if (own.length && withPassed.length > own.length && tries < limit) {
      const { r } = await tryGuard(withPassed);
      if (r) return r;
    }
    for (const f of plan) {
      if (tries >= limit) break;
      tries++;
      guardFlips.set(route, [{ endpoint: f.endpoint, path: f.path, value: f.value }]);
      const r = await renderer.render(route, worldOf(scope)).catch(() => null);
      if (r && !r.crashed && !r.signIn && r.at && routeKey(r.at) === routeKey(route)) {
        if (!passedFlips.some((x) => x.endpoint === f.endpoint && x.path === f.path && x.value === f.value)) passedFlips.push({ endpoint: f.endpoint, path: f.path, value: f.value });
        guardsRead.push({ route, passed: true, field: `${f.endpoint}|${f.path}`, value: f.value, tries });
        log(`    ${route} (signed in): its guard lets ${f.path} = ${JSON.stringify(f.value)} in (${f.endpoint}; ${tries} tries): the route's world`);
        return r;
      }
      guardFlips.delete(route);
    }
    // (No one flip: two at once, the ones that let a route in first, then
    // the fields this render read. A route behind two guards needs both:
    // Mealie's /household/webhooks, advanced-only and
    // can-manage-household-only.)
    const pool = [...passedFlips.filter((f) => shapes.byEndpoint.has(f.endpoint)), ...cands.slice(0, 3).map((c) => ({ ...c, value: true }))]
      .filter((f, i, a) => a.findIndex((x) => x.endpoint === f.endpoint && x.path === f.path) === i);
    for (let i = 0; i < pool.length && tries < limit; i++) {
      for (let j = i + 1; j < pool.length && tries < limit; j++) {
        tries++;
        const pair = [pool[i], pool[j]].map((f) => ({ endpoint: f.endpoint, path: f.path, value: f.value }));
        guardFlips.set(route, pair);
        const r = await renderer.render(route, worldOf(scope)).catch(() => null);
        if (r && !r.crashed && !r.signIn && r.at && routeKey(r.at) === routeKey(route)) {
          for (const f of pair) if (!passedFlips.some((x) => x.endpoint === f.endpoint && x.path === f.path && x.value === f.value)) passedFlips.push(f);
          guardsRead.push({ route, passed: true, field: pair.map((f) => `${f.endpoint}|${f.path}`).join(' + '), value: pair.map((f) => f.value), tries });
          log(`    ${route} (signed in): its guard lets ${pair.map((f) => `${f.path} = ${JSON.stringify(f.value)}`).join(' and ')} in (${tries} tries): the route's world`);
          return r;
        }
        guardFlips.delete(route);
      }
    }
    guardsRead.push({ route, passed: false, tries, fields: cands.slice(0, 3).map((x) => x.path) });
    log(`    ${route} (signed in): guard not passed in ${tries} tries (${cands.slice(0, 3).map((x) => x.path).join(', ') || 'no field read lets no one in'})`);
    return null;
  }

  try {
  while (queue.length && (visited.size < maxRoutes || deferred.size)) {
    if (BREADTH && !based.size && visited.has(start)) await pass0();
    if (!queue.length) break;
    const route = queue.shift();
    // (The start page, learned only as far as pass 0 needs, comes back for the rest.)
    const revisit = deferred.delete(route);
    if (revisit) for (const auth of [false, true]) explored.delete(`${patternOf(route) ?? routeKey(route)}|${auth}`);
    if (visited.has(route) && !revisit) continue;
    if (!revisit && visited.size >= maxRoutes) continue;
    // A page that runs none of the scripts the start page runs isn't this
    // app (a CDN's or the host's own pages under the same origin): it isn't
    // explored, and doesn't count as a route.
    // (The files that ran, app code or library (render.js m.ran); a saved state has its blocks' files only.)
    const scriptsOf = (m) => new Set([...(m.ran ?? []), ...[...m.blocks].map((b) => b.slice(0, b.lastIndexOf('#')))]);
    const hasApp = (m) => [...scriptsOf(m)].some((u) => appScripts.has(u));
    let probe = await renderer.render(route, { bodies: shapes.bodies(), storage: null, override: null });
    // (A probe that crashed, or hung and was given up at the render ceiling,
    // ran nothing that tells the app's scripts: rendered once more. Taken as
    // the start page's, its empty scripts made every route "run none of the
    // app's scripts": a Mealie run kept no route past its start page.)
    if (probe.crashed) probe = await renderer.render(route, { bodies: shapes.bodies(), storage: null, override: null }, { cache: false });
    // A client route can return a non-booting page when loaded cold (a host with
    // no SPA fallback): if none of the app's code ran, reach it the way a user
    // would — boot at the entry, then navigate in-page — and probe again. (Not
    // the entry itself, nor a hash route, which already loads the entry doc.)
    if (appScripts && !hasApp(probe) && route !== start && !route.includes('#') && !byHash()) {
      renderer.clientNav.add(route);
      probe = await renderer.render(route, { bodies: shapes.bodies(), storage: null, override: null });
      if (!hasApp(probe)) renderer.clientNav.delete(route);
    }
    if (appScripts && !hasApp(probe)) { log(`route ${route}: runs none of the app's scripts, not explored`); continue; }
    // (The start page's scripts from a render that ran some, less the
    // host's own: the files a page none of the app's routes match runs when
    // no app code runs there, the host's own 404 (an analytics script, a
    // cookie banner on every page of the host). A host that serves the app
    // on any path runs the app there: none are the host's own.)
    if (!appScripts && scriptsOf(probe).size) {
      // (A host that serves the start page's document on any path, its
      // scripts the same, runs the app there: its files aren't the host's.)
      const srcs = (path) => fetch(renderer.origin + path).then((r) => r.text()).then((t) => [...t.matchAll(/<script\b[^>]*\bsrc=["']?([^"'\s>]+)/gi)].map((x) => x[1]).sort().join(' ')).catch(() => null);
      const [startDoc, hostDoc] = await Promise.all([srcs(start), srcs(HOST_PROBE)]);
      const host = hostDoc !== null && hostDoc !== startDoc ? await renderer.render(HOST_PROBE, { bodies: shapes.bodies(), storage: null, override: null }, { budget: false }).catch(() => null) : null;
      const own = host && !host.crashed ? scriptsOf(host) : new Set();
      appScripts = new Set([...scriptsOf(probe)].filter((u) => !own.has(u)));
      if (own.size) log(`    the host's own files (they run on its pages that aren't the app's): ${[...own].map((u) => u.replace(/^.*\//, '')).join(', ')}`);
      // (Every file the start page ran is the host's too: no file tells the app's routes; none is turned away.)
      if (!appScripts.size) appScripts = null;
    }
    visited.add(route);
    const t0 = Date.now(), r0 = renderer.stats.renders, ms0 = renderer.stats.ms;
    renderer.seen = new Set();
    renderer.seenSignatures = new Set();
    renderer.routeRenders = 0;
    renderer.lastGain = 0;
    search.fields = 0;
    const curve = [];
    const tick = setInterval(() => {
      const n = renderer.stats.renders - r0;
      curve.push([Math.round((Date.now() - t0) / 1000), renderer.seen.size]);
      log(`    progress ${route}: ${Math.round((Date.now() - t0) / 1000)} s, ${n} renders, ${n ? ((renderer.stats.ms - ms0) / n / 1000).toFixed(1) : '-'} s each, ${renderer.seen.size} app blocks reached, ${search.fields} fields searched`);
      // (Where a render's time goes, averaged over the run's renders so far.)
      const p = renderer.stats.phases, all = renderer.stats.renders;
      // (held: in its slot, acquire to release; live: in the session renderer;
      // untimed: held less every named phase inside it. at once: slots held
      // on average, against the cap.)
      if (all) {
        const inside = ['open', 'load', 'settle', 'navigate', 'coverage', 'attribute', 'close', 'live', 'inspect'].reduce((a, k) => a + (p[k] ?? 0), 0);
        const { atOnce, cap } = renderer.occupancy();
        log(`      per render: ${Object.entries(p).map(([k, v]) => `${k} ${(v / all / 1000).toFixed(1)}`).join(', ')}, untimed ${(Math.max(0, (p.held ?? 0) - inside) / all / 1000).toFixed(1)} s; ${atOnce.toFixed(1)} at once of ${cap}; ${renderer.stats.incomplete} incomplete, ${renderer.stats.cached} cached`);
      }
    }, PROGRESS_MS);
    try {
    await withCrashGuard(async () => {
    // (A session the contract names is tried first: signed out, there is
    // nothing to search that the sign-in page doesn't show already, and
    // Twenty's signed-out / spent 9.5 of 11.5 min before signed in began.)
    const named = contract && !session && !sessionSearched && namedKeys().length > 0;
    for (const auth of named ? [true, false] : [false, true]) {
      currentRoute = `${route}${auth ? ' (signed in)' : ''}`;
      if (auth && !serverData && !storageFor(true).length && !namedKeys().length) continue;
      renderer.passEnd = null;
      log(`route ${route}${auth ? ' (signed in)' : ''}`);
      if (auth && !session && !sessionSearched && sessionFromContract()) log(`    session decided from the contract: ${session.join(', ')} (its code names them as signing in)`);
      const first = auth && !session && !sessionSearched && storageFor(true).length > 0;
      if (first) sessionSearched = true;
      const end = renderer.now() + (first ? Math.max(ROUTE_BUDGET_MS, SESSION_BUDGET_MS) : ROUTE_BUDGET_MS);
      // One search and one variant pass per pattern of the app's table (and
      // signed in or out): another instance of a pattern already explored,
      // /profile/@ann beside /profile/@item-1, is the same page with other
      // data, which the engine makes anyway. It gets a base render in the
      // world learned, kept if it runs new code or shows a new structure,
      // and its links are followed. (realworld.svelte.dev explored
      // /profile/@user-1, @Lorem ipsum dolor 1 and its favorites tab each
      // with a full search: 1,320 s and more a pass.)
      const pattern = patternOf(route);
      const scope0 = { route, auth, storage: storageFor(auth) };
      // (A base render only: kept if it runs new code or shows a new structure, its links followed.)
      const baseOnly = async (m, why) => {
        log(`  ${route}${auth ? ' (signed in)' : ''}: ${why}: base render only`);
        landings.push(landingOf(route, auth, m));
        enqueue(m.links, route);
        noteLinks(route, m.links);
        if (!m.thrown?.length) await keep(m, { route, auth });
      };
      if (pattern && explored.has(`${pattern}|${auth}`)) {
        await baseOnly(await renderer.render(route, worldOf(scope0)), `an instance of ${pattern}, explored already`);
        continue;
      }
      // A route that only redirects (realworld's /profile, to the signed-in
      // user's profile) shows the page it lands on: when that page (its
      // pattern, or itself) was explored already, the route gets a base
      // render, not a search of that page again. (The sign-in page is no
      // landing: a guard's redirect is searched past.) In the world learned
      // so far, the first render a search makes anyway.
      let first0 = await renderer.render(route, worldOf(scope0));
      let landed = first0.at && !first0.signIn && routeKey(first0.at) !== routeKey(route) ? patternOf(first0.at) ?? routeKey(first0.at) : null;
      // (Sent elsewhere signed in: maybe a guard this user doesn't pass.)
      if (landed && auth) { const g = await readGuard(route, scope0, first0); if (g) { first0 = g; landed = null; } }
      if (landed && explored.has(`${landed}|${auth}`)) {
        await baseOnly(first0, `redirects to ${first0.at}, explored already`);
        continue;
      }
      // (Signed out, with the session decided and signed in explored first, a
      // route sent to the sign-in page, explored already, is that page again:
      // its guard is the session's, passed signed in. Twenty's /settings/profile
      // spent its signed-out pass on /welcome again and the run ended before
      // its signed-in one, slot 55.)
      const toSignIn = !auth && session && first0.signIn && first0.at && routeKey(first0.at) !== routeKey(route) ? patternOf(first0.at) ?? routeKey(first0.at) : null;
      if (toSignIn && explored.has(`${toSignIn}|false`)) {
        await baseOnly(first0, `signed out, sent to the sign-in page ${first0.at}, explored already`);
        continue;
      }
      explored.add(`${pattern ?? routeKey(route)}|${auth}`);
      // (Learned, then repaired if the page throws on what was learned.)
      // (Breadth first, the start page before pass 0: its world, session and
      // links only. Its repair and variants wait for the depth phase.)
      const shallow = BREADTH && route === start && !based.size;
      if (shallow) deferred.add(route);
      // (Its search too has a number of renders, START_LEARN_RENDERS: the rest of
      // it comes with the depth phase. Mealie's / took 60 s signed out and 300 s
      // signed in searching, then the session: pass 0 began at 514 s.)
      // (Every render of the start page's pass counts, its search's, its
      // session's and its search again with the session: react-admin's
      // signed-in session, a render per stored key, went on 600 s past its
      // search's 15 renders.)
      // (Worlds rendered: the renders less the live renderer's checks of them.)
      const worlds = () => renderer.stats.renders - (renderer.stats.checks ?? 0);
      const r0 = worlds();
      const left = () => (shallow ? START_LEARN_RENDERS - (worlds() - r0) : Infinity);
      const capped = async () => { renderer.routeRenders = 0; renderer.lastGain = 0; renderer.renderCap = Math.max(1, left()); try { return await learn(route, auth, end); } finally { renderer.renderCap = null; } };
      const learned = async () => (shallow ? capped() : repair(route, auth, await learn(route, auth, end), end));
      if (shallow && auth) await sessionClaims(route, auth);
      if (shallow) await siteRepair(route, auth, left);
      let base = await learned();
      // (A throw only some renders show, Mealie's signed-in / "reading
      // 'length'": the learned base's own throw site repaired too, past the
      // cap, a few renders at most: a known throw with a known field doesn't
      // lose to the render budget. Kept, Mealie's start page scored 35 of 65;
      // dropped, 8.)
      if (shallow && dataThrows(base).length && !base.crashed) base = (await siteRepair(route, auth, () => Infinity, base)) ?? base;
      // (The session is decided once it is learned and the page is signed in; then learned again with it.)
      // (On a later route's pass, the session's renders are capped as a start
      // page's are: a session undecided there, or its provisional keys, can't
      // stall that pass either.)
      // (On the start page too, from here: its own START_LEARN_RENDERS, not
      // what the search left. Vikunja's signed-in start page spent its 15 on
      // the token's claims and search, the session stayed undecided, every
      // stored key was planted in every signed-in world (serverClockOffset,
      // emailConfirmToken, sessionStorage justLoggedOut among them), and
      // nearly every signed-in route went to sign-in and on to /, probe 118.
      // Still capped: no stall.)
      const r1 = worlds();
      const sessionLeft = () => START_LEARN_RENDERS - (worlds() - r1);
      if (auth && ((await decideSession(route, null, sessionLeft)) || (await refineSession(route, sessionLeft)))) base = await learned();
      // (Session cookies found while signed in: this route is learned again with them.)
      if (await discoverCookies({ route, auth, storage: storageFor(auth), ctx: `${route}|${auth ? 'in' : 'out'}` }, base) && auth && left() > 0) base = await learned();
      // (And once more in the world the session left: a session decided past
      // the cap is learned again in at least one render (capped, Math.max(1,
      // left())), and that base's throw repaired as the first one's was.
      // Mealie's signed-in / was kept from before its session was decided,
      // threw "reading 'length'" there, wasn't kept, and every signed-in
      // route went to pass 0b: 22 of 65 against 40, probe 131.)
      if (shallow && dataThrows(base).length && !base.crashed) {
        log(`    ${route}${auth ? ' (signed in)' : ''}: the base throws in the decided world (${dataThrows(base)[0].slice(0, 80)}): its throw site repaired`);
        base = (await siteRepair(route, auth, () => Infinity, base)) ?? base;
      }
      // (The variants have a budget of their own, from when they start: a
      // search that spent its budget doesn't leave them none.)
      renderer.passEnd = renderer.now() + VARIANTS_BUDGET_MS;
      debug(`    links: ${base.links.join(' ')} | endpoints: ${base.endpoints.join(', ')} | errors: ${base.errors.join(' / ').slice(0, 200)}`);
      landings.push(landingOf(route, auth, base));
      // (The page a route landed on is explored with it: Twenty's / signed out
      // is /welcome, and a route sent there later is that page again.)
      if (base.at && routeKey(base.at) !== routeKey(route)) explored.add(`${patternOf(base.at) ?? routeKey(base.at)}|${auth}`);
      enqueue(base.links, route);
      noteLinks(route, base.links);
      noteServiceWorker(base);
      // (A base whose page still throws is the engine's world failing, not a
      // state of the app: never kept as the base. Its variants still run.)
      if (base.thrown?.length) {
        // (With where it threw, the script and the column: the code that read
        // it, found offline in the served bundle.)
        const at = base.thrownAt?.find((t) => t.message === base.thrown[0])?.at ?? base.thrownAt?.[0]?.at ?? null;
        threwBases.push({ route, auth, thrown: base.thrown, ...(base.thrownAt?.length && { thrownAt: base.thrownAt }) });
        log(`  ! ${route}${auth ? ' (signed in)' : ''} base not kept: the page throws (${base.thrown[0].slice(0, 120)})${at ? ` at ${at.replace(/\|/g, ':')}` : ''}`);
      } else await keep(base, { route, auth });
      if (shallow) { log(`    ${scope0.route}${auth ? ' (signed in)' : ''}: repair and variants after pass 0`); continue; }
      // Every variant of every payload this route used, rendered in parallel,
      // kept in a fixed order.
      const scope = { route, auth, storage: storageFor(auth), ctx: `${route}|${auth ? 'in' : 'out'}` };
      // (Payloads decoded out of a field vary like any other.)
      const decodedOf = (e) => [...shapes.fields].filter(([k, f]) => f.type === 'encoded' && k.startsWith(`${e}|`)).map(([k]) => decodedId(k));
      // (Stored values vary only where this page reads them.)
      const sources = [...base.endpoints, ...(auth ? scope.storage.filter((id) => base.storage.includes(id)).map((id) => `storage:${id}`) : [])];
      const targets = [...sources, ...sources.flatMap(decodedOf)];
      // (A request the server makes can't be held open without holding the
      // whole page: no loading variant for those.)
      // (The paths the page read of each payload in its base render: a leaf it didn't read can't
      // change the page, so no variant of it.)
      // (An RPC's message is decoded by the protobuf runtime and read as its copy: what the page
      // read of it isn't seen (rpc.js). Its fields the app's code reads by name anywhere (the
      // contract's usage) are taken as read; without a contract, not known. Every field of
      // every message varied was 1510 variants of Memos' / alone.)
      const readOf = (endpoint) => {
        if (rpcAnswered.has(endpoint)) return contract ? rpcRead(shapes.body(endpoint)) : null;
        const read = new Set();
        const norm = (p) => p.replace(/\[\d+\]/g, '[]');
        for (const e of base.touched.app) { const [ep, p] = split(e); if (ep === endpoint && p !== '.@text') read.add(norm(p)); }
        for (const e of base.missing.app) { const [ep, p, prop] = split(e); if (ep === endpoint && prop && !prop.startsWith('@')) read.add(norm(p ? `${p}.${prop}` : prop)); }
        return read;
      };
      const rpcRead = (body) => {
        const read = new Set();
        const walk = (v, path) => {
          if (Array.isArray(v)) { read.add(path); v.forEach((x) => walk(x, `${path}[]`)); return; }
          if (v && typeof v === 'object') { if (path) read.add(path); for (const [k, x] of Object.entries(v)) if (contract.usage[k]) walk(x, path ? `${path}.${k}` : k); return; }
          read.add(path);
        };
        walk(body, '');
        return read;
      };
      const unread = new Set();
      const norm = (p) => p.replace(/\[\d+\]/g, '[]');
      const sitesOf = (endpoint, path) => {
        const out = new Set();
        for (const [e, cs] of Object.entries(base.sites ?? {})) {
          const [ep, p, prop] = split(e);
          if (ep !== endpoint || norm(prop ? (p ? `${p}.${prop}` : prop) : p) !== path) continue;
          for (const c of cs) out.add(c.split('|').slice(0, 2).join('|'));
        }
        return out;
      };
      if (LAYOUT_FIELDS) {
        (passesBy.get(auth) ?? passesBy.set(auth, new Set()).get(auth)).add(route);
        for (const cs of Object.values(base.sites ?? {})) for (const c of cs) { const k = `${auth}|${c.split('|').slice(0, 2).join('|')}`; (siteRoutes.get(k) ?? siteRoutes.set(k, new Set()).get(k)).add(route); }
      }
      const passes = passesBy.get(auth)?.size ?? 0;
      const layoutField = (endpoint, path) => {
        if (!LAYOUT_FIELDS || passes < 2 || !fieldVaried.has(`${endpoint}|${path}|${auth}`)) return false;
        const sites = sitesOf(endpoint, path);
        return sites.size > 0 && [...sites].every((c) => siteRoutes.get(`${auth}|${c}`)?.size === passes);
      };
      const layoutSkipped = new Set();
      const fieldOfVariant = (v) => (v.body ? norm(v.name.replace(/ (empty|null|long|long ago|future|= .*|x\d+)$/, '')) : null);
      const variantsOf = (endpoint) => [...variants(shapes.body(endpoint), endpoint, { fields: fieldsOf(endpoint), numbers: requestNumbers(base, endpoint), errors: !endpoint.startsWith('storage:') && !endpoint.startsWith('decoded:'), pending: !base.serverEndpoints?.includes(endpoint), statuses, read: readOf(endpoint), onSkip: (p) => unread.add(`${endpoint}|${p}`) })].filter((v) => { const p = fieldOfVariant(v); if (p !== null && layoutField(endpoint, p)) { layoutSkipped.add(`${endpoint}|${p}`); return false; } return true; });
      // Which fields identify list elements, observed before lists are built.
      const lists = new Map();
      for (const endpoint of targets) {
        for (const v of variantsOf(endpoint)) {
          const k = `${endpoint}|${v.list?.path}`;
          if (v.list && !(lists.get(k)?.list.n >= v.list.n)) lists.set(k, { endpoint, list: v.list });
        }
      }
      // (Variants whose turn comes after the pass's budget is spent aren't
      // rendered: counted, and the route noted as not converging.)
      const unrendered = (e) => { if (e instanceof RouteBudget && !(e instanceof Stalled)) return null; throw e; };
      await Promise.all([...lists.values()].map(({ endpoint, list }) => testIdentity(scope, endpoint, list).catch(unrendered)));
      // (By rank (shape.js VARIANT_RANKS), then round robin over payloads:
      // each batch tries every payload's next variant of the rank, so a
      // payload with many variants doesn't hide the others.)
      const perTarget = targets.map((endpoint) => variantsOf(endpoint).map((v) => ({ endpoint, v })));
      if (unread.size) log(`    ${unread.size} fields not read by the page: no variants (${[...unread].slice(0, 3).join(', ')}${unread.size > 3 ? ', …' : ''})`);
      if (layoutSkipped.size) log(`    ${layoutSkipped.size} layout fields (read only where every route reads) varied on an earlier route: not again (${[...layoutSkipped].slice(0, 3).join(', ')}${layoutSkipped.size > 3 ? ', …' : ''})`);
      if (LAYOUT_FIELDS) for (const { endpoint, v } of perTarget.flat()) { const p = fieldOfVariant(v); if (p !== null) fieldVaried.add(`${endpoint}|${p}|${auth}`); }
      const jobs = [];
      const ranks = [];
      for (let r = 0; r < VARIANT_RANKS.length; r++) {
        const start = jobs.length;
        const ofRank = perTarget.map((l) => l.filter((j) => (j.v.rank ?? 2) === r));
        for (let k = 0; ofRank.some((l) => l.length > k); k++) for (const l of ofRank) if (l[k]) jobs.push(l[k]);
        ranks.push({ rank: VARIANT_RANKS[r], start, end: jobs.length, stale: false });
      }
      const labelOf = ({ endpoint, v }) => ({ route, auth, endpoint, variant: v.name, data: v.pending ? 'pending' : { status: v.status ?? 200, body: share(v.key ? shapes.body(v.key) : v.body) } });
      // Variants are rendered a batch at a time and judged in order; a rank
      // stops when coverage stops growing: STALE_RENDERS rendered variants
      // of it in a row that kept no state (no new code, no new structure),
      // and the next rank starts. (A variant the budget left unrendered is
      // no evidence either way: it doesn't count, and a batch with none
      // rendered ends the route.)
      const results = new Array(jobs.length).fill(null);
      const keptAt = new Array(jobs.length).fill(false);
      let spent = false;
      for (const rank of ranks) {
        // (Layout variants are kept whatever code they run: never stopped.)
        const limit = rank.rank === 'layout' ? Infinity : STALE_RENDERS;
        let idle = 0, b = rank.start;
        for (; b < rank.end && idle < limit && !spent; b += VARIANT_BATCH) {
          const batch = jobs.slice(b, Math.min(b + VARIANT_BATCH, rank.end));
          const got = await Promise.all(batch.map((j) => runVariant(scope, j.endpoint, j.v).catch(unrendered)));
          for (const [i, m] of got.entries()) {
            results[b + i] = m;
            if (!m) continue;
            idle = (keptAt[b + i] = await keep(m, labelOf(batch[i]))) ? 0 : idle + 1;
          }
          spent = !got.some(Boolean);
        }
        rank.stale = idle >= limit && b < rank.end;
      }
      variantRuns.push({ route: scope.ctx, variants: jobs.length, rendered: results.flatMap((m, i) => (m ? [i] : [])), kept: keptAt.flatMap((k, i) => (k ? [i] : [])) });
      // (Unrendered: left by a spent budget, not by a rank that stopped growing.)
      const skipped = ranks.filter((r) => !r.stale).reduce((n, r) => n + results.slice(r.start, r.end).filter((m) => !m).length, 0);
      if (skipped) {
        notConverged.push({ route: scope.ctx, why: 'route time budget spent before all variants were rendered', variants: jobs.length, unrendered: skipped, elapsedSeconds: Math.round((Date.now() - t0) / 1000), appBlocksReached: renderer.seen.size });
        log(`  ! ${scope.ctx}: ${skipped} of ${jobs.length} variants not rendered, route time budget spent`);
      }
      const stale = ranks.filter((r) => r.stale).map((r) => ({ rank: r.rank, variants: r.end - r.start, rendered: results.slice(r.start, r.end).filter(Boolean).length }));
      if (stale.length) {
        converged.push({ route: scope.ctx, variants: jobs.length, rendered: results.filter(Boolean).length, ranks: stale });
        log(`    ${scope.ctx}: coverage stopped growing: ${stale.map((s) => `${s.rank} variants after ${s.rendered} of ${s.variants}`).join(', ')} (${STALE_RENDERS} rendered in a row kept nothing)`);
      }
      const groups = new Map();
      for (const [i, job] of jobs.entries()) {
        if (!results[i]) continue;
        const kept = keptAt[i];
        // A response status can change what the page links to (signed out
        // when the session request answers 401): those pages are routes too.
        // (Edge values aren't followed: an empty name links nowhere real.)
        // So can a value the app treats differently (a field's alternative:
        // a user's session type instead of a link share's).
        if (kept && (job.v.status || job.v.alt)) { enqueue(results[i].links, route); noteLinks(route, results[i].links); }
        // (Grouped by where the page is after redirects: a route that
        // redirects to another page repeats that page.)
        const g = layoutGroup(results[i].at ?? route, job.endpoint, job.v.layout);
        if (!g) continue;
        if (!groups.has(g)) groups.set(g, { kind: job.v.layout.kind, kept: false, pick: null });
        const group = groups.get(g);
        // The longest list of each list; the first long text of each kind of element.
        if (!group.pick || (group.kind === 'many items' && job.v.layout.n > group.pick.job.v.layout.n)) group.pick = { i, job, kept };
        if (kept && group.kind === 'long text') group.kept = true;
      }
      // Layout pass: variants that change layout but not code or structure
      // (long text, long lists) are what reflow, spacing and target-size
      // checks need to see. One per kind per route: the longest list of each
      // list, and long text in each kind of element text is shown in (from
      // where its marker landed). Not when a state of that kind was kept
      // anyway, or the variant changes nothing on the page.
      for (const [g, group] of groups) {
        if (layoutKept.has(g)) continue;
        layoutKept.add(g);
        const { i, job, kept } = group.pick;
        if (group.kept || kept || results[i].outcome === base.outcome) continue;
        await keep(results[i], labelOf(job), group.kind);
      }
    }
    });
    } catch (e) {
      if (e instanceof TransportCrash) {
        const n = renderer.stats.renders - r0;
        const note = { route: currentRoute, why: `playwright/CDP transport crash (contained): ${e.message}`, elapsedSeconds: Math.round((Date.now() - t0) / 1000), renders: n, appBlocksReached: renderer.seen?.size ?? null };
        notConverged.push(note);
        log(`  ! ${currentRoute}: transport crash contained, route skipped (${e.message})`);
      } else if (e instanceof RouteBudget) {
        const n = renderer.stats.renders - r0;
        const note = { route: currentRoute, why: e.message, elapsedSeconds: Math.round((Date.now() - t0) / 1000), renders: n, secondsPerRender: n ? +((renderer.stats.ms - ms0) / n / 1000).toFixed(1) : null, fieldsSearched: search.fields, appBlocksReached: renderer.seen.size, coverageCurve: curve };
        notConverged.push(note);
        log(`  ! ${currentRoute}: not converging (${JSON.stringify(note)})`);
      } else throw e;
    } finally {
      clearInterval(tick);
      renderer.deadline = null;
      renderer.passEnd = null;
      renderer.seen = null;
      if (route === start) seed(routeLinks.get(start) ?? []);
      flush(); // persist everything kept so far after each route
    }
  }
  // A route no render stayed on is rendered once more, signed out and in,
  // with what the run knows now (the session is decided on a later route
  // than the start page): where it lands then is what it does.
  for (const route of visited) {
    if ([...states, ...landings].some((x) => x.route === route && x.at === routeKey(route))) continue;
    for (const auth of [false, true]) {
      if (auth && !serverData && !storageFor(true).length) continue;
      const m = await renderer.render(route, worldOf({ route, auth, storage: storageFor(auth) }), { budget: false }).catch(() => null);
      if (!m || m.crashed) continue;
      landings.push({ ...landingOf(route, auth, m), last: true });
      log(`  landing ${route}${auth ? ' (signed in)' : ''}: ${m.at}${m.signIn ? ' (sign-in screen)' : ''}`);
    }
  }
  } catch (e) {
    if (!(e instanceof MemoryBudget)) throw e;
    stopped = { route: currentRoute, reason: e.message, unvisited: queue };
    log(`stopped at ${currentRoute}: ${e.message}; ${states.length} states kept so far are written`);
  }
  await renderer.close();
  removeGuards();
  logGaps();
  // (Screenshots of an earlier run's states past the last one kept now.)
  for (const s of prior?.states ?? []) if (Number(s.id) >= states.length) try { unlinkSync(join(outDir, `${s.id}.png`)); } catch {}
  return flush();
}

if (process.argv[1]?.endsWith('explore.js')) {
  const url = process.argv[2];
  const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
  // --seed: pull the app's own route table (URL-only) and feed each defined route
  // in as an entry point (explore fills its parameters), so the sweep
  // measures render/check coverage of EVERY route, not just linked ones.
  let seedRoutes = [];
  let firstRoutes = [];
  if (process.argv.includes('--seed')) {
    const { extractRoutes } = await import('../static/extract-routes.mjs');
    const { routes, parameterized } = await extractRoutes(url);
    seedRoutes = [...routes, ...parameterized].filter((p) => p && p.startsWith('/'));
    console.log(`seeded ${seedRoutes.length} routes from the app's own route table`);
  }
  // --seed-routes /a,/b: routes explored first, before the table's (an
  // app's signed-in pages its sidebar links to: Twenty's /settings/profile).
  if (arg('--seed-routes')) {
    const first = arg('--seed-routes').split(',').map((r) => r.trim()).filter((r) => r.startsWith('/'));
    seedRoutes = [...first, ...seedRoutes.filter((r) => !first.includes(r))];
    firstRoutes = first;
    console.log(`seeded first: ${first.join(' ')}`);
  }
  // --contract <contract.json>: type fields by the app's contract (engine/contract/build.mjs).
  let contract = null;
  if (arg('--contract')) {
    const { Contract } = await import('../contract/contract.mjs');
    contract = new Contract(JSON.parse(readFileSync(arg('--contract'), 'utf8')));
  }
  const r = await explore(url, { maxRoutes: Number(arg('--routes', 12)), outDir: arg('--out', 'out/explore'), seedRoutes, firstRoutes, relearn: process.argv.includes('--relearn'), contract });
  console.log(`\n${r.states.length} states kept, ${r.coveredBlocks} app code blocks covered, ${r.seconds.toFixed(1)} s, ${r.renders.renders} renders (${r.renders.cached} cached, ${r.renders.retried} retried after a timeout or crash, ${r.renders.crashes ?? 0} crashed, ${r.renders.relaunched ?? 0} browsers restarted, ${(r.renders.ms / Math.max(1, r.renders.renders)).toFixed(0)} ms each)`);
  // (A pass its time ceiling ended did whatever work the machine allowed: not the same in every run.)
  const ceilings = (r.searchStopped ?? []).filter((x) => /time budget/.test(x.why)).length + (r.notConverged ?? []).length;
  console.log(ceilings ? `${ceilings} route passes hit the time ceiling (WRKR_ROUTE_BUDGET_MS): their work depends on the machine` : 'no route pass hit the time ceiling');
  console.log(Number.isFinite(SEARCH_STALE_RENDERS) ? `searches stop after ${SEARCH_STALE_RENDERS} renders in a row reach nothing new (WRKR_SEARCH_STALE_RENDERS), counted in the order they finish: not run-to-run repeatable` : `searches stop after ${STALE_BATCHES} batches of ${FIELD_BATCH} fields in a row, in field order, reach nothing new (or ${SEARCH_ROUNDS} rounds): the same work in every run`);
  console.log(`routes: ${r.routes.join(' ')}`);
  console.log(`storage keys read: ${r.storageKeys.join(', ') || 'none'}; decoded as ${JSON.stringify(r.storageLayers)}`);
  console.log(`types:\n${Object.entries(r.types).map(([k, t]) => `  ${k}: ${t.type} (${t.evidence})${t.alternatives.length ? ` alt ${JSON.stringify(t.alternatives)}` : ''}`).join('\n')}`);
  console.log(`endpoints learned:\n${Object.entries(r.endpoints).filter(([k]) => !k.includes(' [')).map(([k, v]) => `  ${k}: ${JSON.stringify(v).slice(0, 220)}`).join('\n')}`);
}
