// State map: every route of an app, signed in, rendered with the data its own
// code asks for, each kept with the recipe that rebuilds it (route, session,
// every response body), so any state is one render away.
//
//   node engine/statemap/map.mjs <app-url> --routes <routes.json> --session <session.json> --out <dir> [--only r1,r2]
//
// Per route, deterministic, no search:
//   1. record: the route renders with every API body a recording value
//      (inpage.js); the log says which fields the page reads and how;
//   2. build: bodies are made from that log and from the code's own facts
//      (code.mjs: typeof/Date/isArray types, fields compared with a route
//      parameter); what one route learned about an endpoint every route uses;
//   3. again, with real bodies, holes only for endpoints not seen yet, until
//      a render asks nothing new (at most ROUNDS);
//   4. the settled render is the route's state: screen, errors, alerts,
//      screenshot, recipe.
import '../env.js';
import { ownPlace, readOwn, writeProject } from '../project.js';
import { chromium } from 'playwright';
import { launchOptions } from '../browser.js';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { INPAGE } from './inpage.js';
import { addOne, runPath, dumpDevice, restoreDevice } from './seed.mjs';
import { agentFacts, WEBMCP_SHIM } from '../agent/facts.js';
import { brokenReason, shownError } from '../static/coverage-from-run.mjs';
import { routeToMatcher, normalizePath } from '../static/coverage.mjs';
import { kindErr, LIST_M, TEXT_M, textAnswer, selfId, SELF_ID_PATH, inValues, shapeWanted, pathKey, mostUsedSets, candNames } from './answer.mjs';
import { readCode, typeFacts, guardFacts, truthyFacts, falsyFacts, absentFacts, cookieNames, compareFacts, defaultFacts, screenFields, holderFacts, hasFacts, copyReadFacts, nullFacts } from './code.mjs';

const args = process.argv.slice(2);
const keepFile = (file, text) => writeProject(process.cwd(), file, text);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const appUrl = args[0];
const routesFile = opt('--routes');
// The session: given (--session file: cookies, localStorage values), or found (see "sign-in").
let session = opt('--session') ? JSON.parse(readFileSync(opt('--session'), 'utf8')) : null;
const out = opt('--out', 'out/statemap');
const only = opt('--only')?.split(',');
// (A catch-all route, "*", "/:pathMatch(.*)*", "(.*)": any address. Not a
// pattern's own repeat, Vikunja's :projectId(-[2-9]\d*|-1\d+).)
const CATCH_ALL = /\(\.\*\)|(^|\/)\*\w*$/;
const ROUNDS = Number(opt('--rounds', 4));
const PAR = Number(opt('--par', 3));

const origin = new URL(appUrl).origin;
const base = new URL(appUrl).pathname.replace(/\/$/, '');
const denom = (() => { const d = JSON.parse(readFileSync(routesFile, 'utf8')); return Array.isArray(d) ? d : d.denominator; })();
const routes = only ?? denom;

// ---- the code, once ----
const t0 = Date.now();
const chunks = await readCode(appUrl);
// (The build: every script the browser loads, by content. Same build, same map.)
// (What landing and repairs found depends on the engine too: kept per engine version, its own
// code hashed, so a changed engine never reuses an answer an older one settled.)
const ENGINE = createHash('sha256').update(['map.mjs', 'code.mjs', 'inpage.js', 'answer.mjs'].map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n')).digest('hex').slice(0, 8);
const BUILD = createHash('sha256').update([...chunks].map((c) => createHash('sha256').update(c).digest('hex')).sort().join()).digest('hex').slice(0, 16);
const CACHE = opt('--cache', '.statemap-cache');
const appKey = createHash('sha256').update(appUrl).digest('hex').slice(0, 12);
const TYPES = typeFacts(chunks);
const GUARD_EQ = guardFacts(chunks);
const NEED = truthyFacts(chunks);
const HAS_CODE = hasFacts(chunks);
const CAND = copyReadFacts(chunks);
const NULLED = nullFacts(chunks);
// (Fields the code reads whose names say they hold a time: date, createdAt, updated_at,
// validSince. Read once, when a date error first asks.)
let DATE_NAMES = null;
const dateNames = () => {
  if (DATE_NAMES) return DATE_NAMES;
  const n = new Map();
  for (const c of chunks) for (const m of c.matchAll(/\.([A-Za-z_][\w$]{1,40})\b(?!\s*\()/g)) {
    const k = m[1];
    if (/^(?:date|datetime|timestamp|time|since|until)$|^date[A-Z_]|(?:Date|At|_at|_on|Time|Since|Until)$/.test(k) || TYPES.get(k)?.has('date')) n.set(k, (n.get(k) ?? 0) + 1);
  }
  DATE_NAMES = [...n].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([k]) => k);
  return DATE_NAMES;
};
const FALSY = falsyFacts(chunks, NEED);
const ABSENT = absentFacts(chunks);
// (The values the code compares each field with, most compared first: a branch each.)
const COMPARED = compareFacts(chunks);
const DEFAULTS = defaultFacts(chunks);
const comparedValues = (field) => [...(COMPARED.get(field) ?? [])].sort((a, b) => b[1] - a[1]).map(([k]) => JSON.parse(k));
// (A value chosen for one field of one endpoint: the one that kept a session, or a state's branch.)
const CHOICE = new Map(); // "ep|path" -> value (the app's: a session's)
const CLICKS = new Map(); // route -> the text of what is clicked on its recipe's page
const ROUTE_CHOICE = new Map(); // route -> Map("ep|path" -> value): what that route needs to land
let SEED = null; // what the device holds once one item of each list is added (see seed)
const SEED_IDS = new Map(); // "route|param" -> the id an added item took
if (process.env.SM_ABSENT) for (const k of process.env.SM_ABSENT.split(",")) CHOICE.set(k, undefined);
// (A hash router, react-admin's: the route lives after #, the page is the base path's.)
let HASH = chunks.some((c) => /createHashHistory|createHashRouter|HashRouter|createWebHashHistory|useHash\s*:\s*(?:!0|true)/.test(c));
// (The hash's prefix: #/ for most, #!/ for AngularJS's (Portainer); a route is what follows it.)
let HP = '#';
const hashRoute = (u) => { const s = String(u), i = s.indexOf('#'); return i < 0 ? null : s.slice(i + 1).replace(/^!(?=\/)/, ''); };
// (An app that answers its own API in the browser, a mock service worker (react-admin's
// demo: MSW), keeps it: its data is its own. Any other service worker is blocked, so
// every call reaches the engine.)
const OWN_SW = chunks.some((c) => /mockServiceWorker|msw\b|MSW\]/.test(c));
// (A busy machine resets a connection now and then: the app's page is asked again, not the run lost.)
const pageText = async () => { for (let t = 0; ; t++) { try { return await (await fetch(appUrl)).text(); } catch (e) { if (t >= 4) throw e; await new Promise((r) => setTimeout(r, 1000 * (t + 1))); } } };
const COOKIES = cookieNames(chunks, await pageText());
console.log(`code: ${chunks.length} scripts; ${TYPES.size} fields typed by the code; guard fields ${[...GUARD_EQ].map(([f, p]) => `${f}=params.${p}`).join(', ') || 'none'}; needed truthy: ${[...NEED].join(', ') || 'none'}; falsy: ${[...FALSY].join(', ') || 'none'}; absent: ${[...ABSENT].join(', ') || 'none'} (${Math.round((Date.now() - t0) / 1000)} s)`);

// ---- a concrete address for a route pattern ----
function address(route) {
  const segs = route.split('/').map((seg) => {
    const m = seg.match(/^:(\w+)(\((.*)\))?([*+?])?$/);
    if (!m) return seg;
    const [, name, , re, mod] = m;
    // (A value the route's own code looked its parameter up among: Vikunja's migrators.)
    const pv = ROUTE_CHOICE.get(route)?.get(`param:${name}`);
    if (pv != null) return encodeURIComponent(pv);
    // (An item added on the device, see seed: its own id.)
    const sv = SEED_IDS.get(`${route}|${name}`);
    if (sv != null) return encodeURIComponent(sv);
    if (re === '.*' || mod === '*' || mod === '+') return 'no-such-page';
    const tries = ['1', '-2', 'sample-1'];
    if (re) { const rx = new RegExp(`^(?:${re})$`); return tries.find((t) => rx.test(t)) ?? '1'; }
    return '1';
  });
  return segs.join('/') || '/';
}
const paramsOf = (route, at) => {
  const out = {};
  const r = route.split('/'), a = at.split('/');
  r.forEach((seg, i) => { const m = seg.match(/^:(\w+)/); if (m) out[m[1]] = a[i]; });
  return out;
};

// ---- endpoints and what they hold ----
const epKey = (method, url) => `${method} ${pathKey(new URL(url).pathname)}`;
const learned = new Map(); // ep -> Map(path -> Set(kinds))
const STORE_KEYS = new Set(); // storage keys the app has read
// A field whose text the app rejected, and the kind of text its error asked for.
const SAMPLE = { color: '#3b82f6', date: '2026-01-15T10:00:00Z', url: 'https://example.test/sample', email: 'sample@example.test', uuid: '00000000-0000-4000-8000-000000000001', digits: '1', json: '{}', version: '1.0.0', int: 1 };
// (int, last but one: a number where text was read. A TypeScript enum is numbers, and a
// switch on it, Portainer's "Environment type X is not supported", takes none of the texts.)
// (json only when an error names it: stepped to blindly, Portainer's environment Type and user Id
// ended as "{}" after every format before it failed.)
const ORDER = ['date', 'url', 'uuid', 'email', 'color', 'version', 'digits', 'int'];
// (A field the code looks up in its own constants, [1, 2, 4].includes(Type), takes one of them,
// never a format.)
const hasIn = (k) => { const i = k.indexOf('|'); return [...(learned.get(k.slice(0, i))?.get(k.slice(i + 1)) ?? [])].some((x) => x.startsWith('in:')); };
const FORMATS = new Map(); // "ep|path" -> format
// (An answer the app's own check said should be a record, not a list: AngularJS's $resource
// throws "Expected response to contain an object but got an array" with the address in it.
// A recording answer is a list until then, so a table renders its rows; Portainer's
// /api/settings/public was refused before a field of it was read.)
const OBJ_ROOTS = new Set();
const LIST_ROOTS = new Set(); // (and the answers its check said should be a list: see shapeFrom)
let LIST_ADDED = 0; // (found since the map was loaded: kept with it at the end)
let START_COLD = false; // see start: below
const PAST_SETS = new Map(); // screen line -> what took a page past it (landing)
const PAST_HITS = new Map(), GATES = []; // screen line -> pages taken past it; the app's own gates
// (What gets past them, kept with the map: a later run, cached or of a new build, starts behind
// the gate. Lost, Directus's cached run found "No App Access" on every page again, 27 -> 5.)
const GATE_SET = new Map();
const KIND_SETS = new Map(); // error message -> what cleared it on a page (landing)
let LANDING_T0 = 0, LANDING_LATE = 0; // (By default 45 minutes, or a third of a minute a route past that: Portainer's 163 routes ran
// out of time with half its Kubernetes pages never tried.)
const LANDING_MS = Number(process.env.WRKR_LANDING_MINUTES || Math.max(45, Math.round(routes.length / 3))) * 60000;
// (Where a value was read off nothing, the code that called with it says which field it was:
// Portainer's determineOauthProvider(e.OAuthLoginURI) failed on e.indexOf, and its settings
// answer, copied field by field by its framework, never showed the read to the engine.)
const STACKS = new Map(), SRC = new Map();
async function callerFields(stack) {
  const frames = [...String(stack).matchAll(/\((https?:\/\/[^)\s]+):(\d+):(\d+)\)|at (https?:\/\/\S+):(\d+):(\d+)/g)].map((m) => [m[1] ?? m[4], Number(m[2] ?? m[5]), Number(m[3] ?? m[6])]);
  const out = new Set();
  for (const [url, line, col] of frames.slice(1, 3)) {
    if (!SRC.has(url)) SRC.set(url, await fetch(url).then((r) => (r.ok ? r.text() : ''), () => ''));
    const text = (SRC.get(url).split('\n')[line - 1] ?? '').slice(col - 1, col - 1 + 400);
    const open = text.indexOf('('); if (open < 0) continue;
    let d = 0, end = open; for (; end < text.length; end++) { if (text[end] === '(') d++; else if (text[end] === ')' && --d === 0) break; }
    for (const m of text.slice(open + 1, end).matchAll(/\.([A-Za-z_$][\w$]*)(?![\w$(])/g)) out.add(m[1]);
  }
  return [...out];
}
// (The fields read just before where it threw, in its own frames: a component given
// {namespaces} maps over e.namespaces a line up from the throw.)
async function nearFields(stack) {
  const frames = [...String(stack).matchAll(/\((https?:\/\/[^)\s]+):(\d+):(\d+)\)|at (https?:\/\/\S+):(\d+):(\d+)/g)].map((m) => [m[1] ?? m[4], Number(m[2] ?? m[5]), Number(m[3] ?? m[6])]);
  const out = new Set();
  for (const [url, line, col] of frames.slice(0, 2)) {
    if (!SRC.has(url)) SRC.set(url, await fetch(url).then((r) => (r.ok ? r.text() : ''), () => ''));
    const text = (SRC.get(url).split('\n')[line - 1] ?? '').slice(Math.max(0, col - 1 - 300), col - 1);
    for (const m of text.matchAll(/\.([A-Za-z_$][\w$]{2,})(?![\w$(])/g)) out.add(m[1]);
  }
  return [...out];
}
function shapeFrom(throws, asked) {
  for (const { msg } of throws) {
    // (And the other way: "Expected response to contain an array but got an object". Portainer asks
    // GET api/users/admin/check as a list; served {}, its sign-in page failed "Unable to verify
    // administrator account existence".)
    const want = shapeWanted(msg), toObj = want === 'object', toList = want === 'list';
    if (!toObj && !toList) continue;
    let m; try { m = decodeURIComponent(msg); } catch { m = msg; }
    // (A templated address, /api/endpoints/:n, is matched as one: the message names the real
    // one, api/endpoints/1. Portainer's environment was skipped and every Docker page went home.)
    for (const ep of asked.keys()) {
      const path = (ep.split(' ')[1] ?? '').replace(/^\//, ''); if (path.length <= 2) continue;
      const re = new RegExp('(^|[^\\w/])' + path.split('/').map((s) => s.startsWith(':') ? '[^/?#\\s)]+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '(?=$|[?#\\s)])');
      if (re.test(m)) { if (toList && !LIST_ROOTS.has(ep + '|')) LIST_ADDED++; (toObj ? OBJ_ROOTS : LIST_ROOTS).add(ep + '|'); }
    }
  }
}
function formatFrom(throws) {
  let added = 0;
  // (Only a render's first throw: what follows it is often its fallout, Vuetify's
  // "Could not find defaults instance" after a bad color.)
  for (const { msg, at } of throws.filter((t) => t.at).slice(0, 1)) {
    const k = `${at.ep}|${at.path}`;
    const cur = FORMATS.get(k);
    // (Only an error that quotes the value the field was given is about that field:
    // "Invalid color: Sample". Any other error after a conversion is someone else's.)
    const given = cur ? SAMPLE[cur] : 'Sample';
    if (!msg.includes(given)) continue;
    const said = /colou?r|#hex|rgb|hsl/i.test(msg) ? 'color' : /semver|semantic version/i.test(msg) ? 'version' : /date|time/i.test(msg) ? 'date' : /\burl\b|uri/i.test(msg) ? 'url' : /e-?mail/i.test(msg) ? 'email' : /uuid/i.test(msg) ? 'uuid' : /json/i.test(msg) ? 'json' : null;
    if (hasIn(k)) continue;
    const next = said ?? (cur == null ? ORDER[0] : ORDER[ORDER.indexOf(cur) + 1]);
    if (process.env.SM_DEBUG) console.log('  format:', k, cur, '->', next, '<-', msg.slice(0, 120));
    if (next && next !== cur) { FORMATS.set(k, next); added++; }
  }
  return added;
}
function absorb(reads) {
  let added = 0;
  for (const { ep, path, kind } of reads) {
    if (!learned.has(ep)) learned.set(ep, new Map());
    const m = learned.get(ep);
    if (!m.has(path)) m.set(path, new Set());
    if (!m.get(path).has(kind)) { m.get(path).add(kind); added++; }
  }
  return added;
}

function isList(paths, p, coded = new Set()) {
  const kinds = paths.get(p) ?? new Set();
  const said = kinds.has('list') || coded.has('list') || kinds.has('seq');
  if (!said) return null;
  // (The code says what it is, typeof x.id != "number", and never that it's a list: a walker
  // that went through it as a list, Vikunja's id read at [0] down every level, is wrong.)
  // (Only when nothing is read off its items but an index: types are known by field name, and
  // a real list of records under a name typed elsewhere has its items' fields read.)
  const itemFields = [...paths.keys()].some((q) => q.startsWith(`${p}[].`) && !/^\.\d+$/.test(q.slice(p.length + 2)));
  if ((coded.has('number') || coded.has('string') || coded.has('boolean')) && !coded.has('list') && !itemFields) return null;
  // (A list of lists of lists, nothing read off any item but its first element: a walker's
  // trail, not data an app keeps.)
  if (/(\[\]){3}$/.test(p) && ![...paths.keys()].some((q) => q.startsWith(`${p}.`) && !/^\.\d+$/.test(q.slice(p.length)))) return null;
  // (Taken as a record by this page, spread or its keys listed, and never walked as a list:
  // the name's type elsewhere in the bundle is another value's. Directus's data, a list
  // across its code, is the record {...user, ...globals} is made of.)
  if (kinds.has('object') && !kinds.has('list') && !kinds.has('seq')) return null;
  const el = paths.get(`${p}[]`) ?? new Set();
  // (An item only walked, its keys listed and nothing read off it, isn't used: a deep
  // walker, Mealie's page-head manager, walks text as if it were a list.)
  const used = [...el].some((k) => k !== 'list' && k !== 'seq' && k !== 'read' && k !== 'object') || [...paths.keys()].some((q) => q.startsWith(`${p}[].`));
  // (Printed itself, with items only ever text and nothing read off them: it's text, its
  // items are characters. A list is printed item by item, not whole.)
  const charsOnly = !([...paths.keys()].some((q) => q.startsWith(`${p}[].`))) && [...el].every((k) => ['string', 'read', 'seq', 'list', 'object'].includes(k));
  if (used && kinds.has('string') && charsOnly) return null;
  if (used) return 'used';
  // (Said by a walker only, its items never used, while fields of its own are: an object.
  // Redux's checks walk every value with list methods; Shlink's shortUrls is { data: [...],
  // pagination: { totalItems } }, and built as [] the page read pagination off a list.)
  const own = p ? `${p}.` : '';
  if ([...paths].some(([q, k]) => q.startsWith(own) && q !== p && !q.slice(own.length).startsWith('[]') && [...k].some((x) => x !== 'read' && x !== 'object'))) return null;
  // (Said but unused: text if it's also used as text, else an empty list when something lists it.)
  if (kinds.has('string') || kinds.has('number') || coded.has('string') || coded.has('number')) return null;
  return kinds.has('list') || coded.has('list') ? 'empty' : null;
}
// (A shape that is only a chain of items inside items, [] then [][] then [][][], each a list and
// an object and no field ever read: a walker recursing into the recording value (a deep clone, a
// freeze, a serializability check), not the app using a list. Shlink's short URL was learned so,
// nine levels deep, served as [], and its visits pages fell on shortUrl.dateCreated. Such a
// shape says nothing: the answer is recorded again and built as unknown.)
const WALK_KINDS = new Set(['list', 'object', 'seq', 'read']);
const walkerChain = (L) => !!L && L.has('[][][]') && [...L].filter(([q]) => /^(\[\])+$/.test(q)).every(([, k]) => [...k].every((x) => WALK_KINDS.has(x)));
function walkerOnly(L) {
  return walkerChain(L) && [...L].every(([q, k]) => /^(\[\])*$/.test(q) && [...k].every((x) => WALK_KINDS.has(x)));
}
// (With fields read as well, the walker's part taken out: the chain, and "list" at the top.)
function unwalked(L) {
  if (!walkerChain(L)) return L;
  // (Fields read off its items, [].create, make it a real container: Mealie's stored
  // shopping-list-queue, keyed by list id, stays one; only the chain below its items goes.)
  const items = [...L.keys()].some((q) => q.startsWith('[].'));
  const out = new Map();
  for (const [q, k] of L) {
    if (/^(\[\])+$/.test(q) && !(items && q === '[]')) continue;
    out.set(q, q === '' && !items ? new Set([...k].filter((x) => x !== 'list' && x !== 'seq')) : k);
  }
  return out;
}
const STR_METHODS = new Set(['startsWith','endsWith','toLowerCase','toUpperCase','trim','split','replace','replaceAll','substring','substr','charAt','padStart','padEnd','localeCompare','match','normalize','trimStart','trimEnd','codePointAt','charCodeAt','toLocaleLowerCase','toLocaleUpperCase','repeat','search']);
// (A token's life, as JWT exp below: a sample 1 made Directus's SDK take its token as spent at
// every request, refresh it, and hydrate the app again, never done. A moment is far ahead (in
// ms, still ahead if read as seconds); a span is a day (in ms; under setTimeout's limit).)
const lifeNum = (field) => /^(?:expires?_?at|expiresAt|expir(?:y|ation)(?:_?(?:time|date|At))?|valid_?until|validUntil)$/i.test(field) ? 4102444800000
  : /^(?:expires?(?:_?in)?|expiresIn|ttl|max_?age|maxAge|lifetime)$/i.test(field) ? 86400000 : null;
function build(ep, params = {}, hint = {}) {
  const rc = params.__rc;
  const hasC = (k) => (rc && rc.has(k)) || CHOICE.has(k);
  const getC = (k) => (rc && rc.has(k) ? rc.get(k) : CHOICE.get(k));
  const paths = walkerOnly(learned.get(ep)) ? new Map() : unwalked(learned.get(ep)) ?? new Map();
  const children = (p) => {
    const pre = p ? `${p}.` : '';
    const names = new Set();
    for (const q of paths.keys()) if (q.startsWith(pre) && q.length > pre.length) { const rest = q.slice(pre.length); if (!rest.startsWith('[]')) names.add(rest.split(/[.[(]/)[0]); }
    // (A chosen field the map never saw read is still the answer's: a landing found the page
    // needs it, read off a copy the answer was spread into.)
    const own = `${ep}|${pre}`;
    for (const k of [...(rc?.keys() ?? []), ...CHOICE.keys()]) if (k.startsWith(own) && k.length > own.length) { const rest = k.slice(own.length); if (!rest.startsWith('[]')) names.add(rest.split(/[.[(]/)[0]); }
    return [...names].filter(Boolean);
  };
  const node = (p, field, i, depth = 0) => {
    const kinds = paths.get(p) ?? new Set();
    const coded = TYPES.get(field) ?? new Set();
    // (Text's own methods are not its fields: Bowser's ua.search, read off a served {}, had made
    // Shlink's userAgent an object.)
    // A value whose only "fields" are text methods, each only read, never used, was text all
    // along: the method was called on what was served.
    const all = children(p);
    const methodOnly = (k) => STR_METHODS.has(k) && [...(paths.get(p ? `${p}.${k}` : k) ?? [])].every((x) => x === 'read');
    const textish = all.length > 0 && all.every(methodOnly) && !kinds.has('list');
    const kids = all.filter((k) => !((kinds.has('string') || textish) && STR_METHODS.has(k)));
    if (depth > 12) return null;
    // (A chosen value, a session's or a landing's or a branch's, is the value, whatever else is known.)
    if (hasC(`${ep}|${p}`)) return getC(`${ep}|${p}`);
    if (textish) return FORMATS.has(`${ep}|${p}`) ? SAMPLE[FORMATS.get(`${ep}|${p}`)] : `Sample ${field}`;
    // (A field a guard needs false, read off the code that negates it into one it needs true.)
    if (FALSY.has(field) && !kids.length && ![...kinds].some((k) => k === 'string' || k === 'number' || k === 'list' || k === 'object')) return false;
    // (Back from a provider, the token the app is handed for its code is its session: where
    // that session is a JWT, so is the token. Only there: elsewhere a token field is the
    // app's own business, and Vikunja's refresh looped on one.)
    if (params.__via && /^(token|access_?token|accessToken|id_?token|jwt)$/i.test(field) && !kids.length && !ep.startsWith('jwt:')) {
      const jk = Object.entries(session?.forms ?? {}).find(([, f]) => f === 'jwt')?.[0] ?? (session?.cookies ?? []).find((c) => c.form === 'jwt')?.name;
      if (jk) return jwtText(jk, params);
    }
    // (Values the code looked for in it, list.includes(x): a list holding every one, the
    // fullest state, every feature on. Text looked into holds them all as words.)
    // (And the values the code looks for in a field of its name, code.mjs hasFacts: what the
    // recording never reached, a guard after one that failed first, still asks for them.)
    // (Ahead of the sequence-as-text rule where the app's own function asks the field as a
    // list: Vikunja's enabled_pro_features, walked as a sequence and looked into through
    // isProFeatureEnabled, went out as "Sample enabled_pro_features" and /admin and
    // /time-tracking found no feature on. Elsewhere that rule stands: react-admin's stored
    // column ranks, a whole stored value, stay the list of numbers they were.)
    const has = [...new Set([...[...kinds].filter((k) => k.startsWith('has:')).map((k) => JSON.parse(k.slice(4))),
      ...((kinds.has('seq') || kinds.has('list') || coded.has('list') || HAS_CODE.lists.has(field)) && !kinds.has('string') && !kinds.has('object') ? HAS_CODE.get(field) ?? [] : [])])];
    // (Walked as a sequence and only probed below, never a list method, never an item
    // used: a renderer handed a value it can't print as such. React iterates any object
    // child and reads .type off what it yields; Shlink's server name and API version,
    // so built, were lists of lists and the page fell to its error screen. Text.)
    const seqText = p && kinds.has('seq') && !kinds.has('list') && !coded.has('list') && !kinds.has('object') && !kinds.has('number')
      && [...paths].every(([q, k]) => !(q.startsWith(`${p}.`) || q.startsWith(`${p}[]`)) || [...k].every((x) => x === 'read' || x === 'seq'));
    // (Text, unless a function of the app's asks it as a list: the values go in as one.)
    if (has.length && !kids.length && !(seqText && !HAS_CODE.lists.has(field))) return kinds.has('string') ? `Sample ${field || 'text'} ${has.join(' ')}` : has;
    if (seqText) return FORMATS.has(`${ep}|${p}`) ? SAMPLE[FORMATS.get(`${ep}|${p}`)] : `Sample ${field || 'text'}${i != null ? ` ${i + 1}` : ''}`;
    // (An element has no name of its own: the list's field types the list, not its items.)
    // (A list is a list when its items are used: a field read off one, or one shown
    // as text. A library walking data deeply maps whatever says it's an array, items
    // and all, and uses none of them: vue-query's copy of Vikunja's token claims.)
    const items = isList(paths, p, coded);
    // (The route's own record is in the list the page looks it up in: /projects/1/new finds
    // its parent, project 1, among GET /projects. A list of the route's resource, by its
    // parameter's name, holds that id first; the rest differ by endpoint as ever.)
    if (items === 'used') {
      const res = (ep.split(' ')[1] ?? '').split('/').filter((x) => x && !x.startsWith(':')).pop()?.toLowerCase().replace(/ies$/, 'y').replace(/s$/, '') ?? '';
      const own = res.length > 2 && !p.includes('[]') ? Object.entries(params).find(([k, v]) => !k.startsWith('__') && /^\d+$/.test(String(v)) && k.toLowerCase().includes(res)) : null;
      return [0, 1].map((j) => node(`${p}[]`, '', j === 0 && own ? Number(own[1]) - 1 : j + (params.__off ?? 0), depth + 1));
    }
    if (items === 'empty') return [];
    if (GUARD_EQ.has(field) && params[GUARD_EQ.get(field)] != null) return params[GUARD_EQ.get(field)];
    // (A record asked for by its id holds that id: GET /api/endpoints/1 is environment 1, and
    // the calls the app builds from it, /api/kubernetes/${env.Id}/namespaces, go where the
    // route went. Built "Sample Id", Portainer's every Kubernetes page asked another address.)
    // (A number, as its address has it: a name typed text elsewhere in the bundle, Docker's
    // container Id, is another record's.)
    if (params.__self != null && SELF_ID_PATH.test(p) && !kids.length && !kinds.has('list') && !kinds.has('object')) return Number(params.__self);
    // (Used as text, with fields under it only probed, never used as values: text. A
    // library looks for its own keys on what it's given: Angular's router asks a link
    // segment for .outlets.)
    // (Below the whole value too: every path is below it. "." begins none, and a stored
    // value once read as text was built as text whatever its fields: Shlink's servers.)
    const usedBelow = [...paths].some(([q, k]) => (p ? q.startsWith(`${p}.`) : q !== '') && [...k].some((x) => x === 'string' || x === 'number' || x === 'date' || x === 'list'));
    const DATEY = /^(date|day)$|[a-z](Date|At|On)$|_(date|at|on)$/;
    // (A field the code compares with its own values, view.view_kind === 'kanban', holds one
    // of them: "Sample view_kind" matches no branch and the view draws nothing. Items take
    // them in turn. A name or an id compared with a word is still a name or an id.)
    const cmp = !kids.length && !kinds.has('number') && !FORMATS.has(`${ep}|${p}`) && !DATEY.test(field) && !/^(id|name|title|description|username|email|slug|text|label|key)$|_?(id|name)$/i.test(field)
      ? comparedValues(field).filter((v) => typeof v === 'string' && v) : [];
    // (A few values, the field's own; a common name, type or status, is compared by every
    // library in the bundle and says nothing of this one.)
    if (comparedValues(field).length > 6) cmp.length = 0;
    // (A format the app itself asked for, learned from its own error about this very field,
    // decides before anything guessed from how the field was read: a semver library probes
    // the version's fields, and as "only probed" Shlink's health.version stayed "Sample
    // version" after "not valid semver" had named it.)
    // (Looked for in the code's own list, [1, 2, 4].includes(endpoint.Type): one of its values,
    // items taking them in turn. Portainer's Docker pages need a Docker environment.)
    { const inK = [...kinds].filter((k) => k.startsWith('in:')).map((k) => JSON.parse(k.slice(3)))[0];
      if (inK?.length && !kids.length && !hasC(`${ep}|${p}`)) return inK[(i ?? 0) % inK.length]; }
    // (Also over a choice that is only a placeholder, "Sample version", set by a repair before
    // the format was known.)
    if (FORMATS.has(`${ep}|${p}`) && !kinds.has('list') && (!hasC(`${ep}|${p}`) || /^Sample\b/.test(String(getC(`${ep}|${p}`))))) return SAMPLE[FORMATS.get(`${ep}|${p}`)];
    // (A field the code compares like an enum and also gives a default of its own, x ?? 'v':
    // that default is a value it works with, before any value it compares with. Shlink compares
    // defaultInterval only with an old typo it migrates away, and defaults it to 'last30Days'.)
    // (Never an id or a number: Vikunja's `x.id ?? '?'` served every project the id "?". And only
    // a word: '?' or '-' is what the code shows when the data has none, not a value it holds.)
    const dflt = COMPARED.has(field) && !kids.length && !kinds.has('list') && !kinds.has('object') && !kinds.has('number') && !TYPES.get(field)?.has('number') && !/^(?:id|uuid|key)$|Id$|_id$/i.test(field) && !FORMATS.has(`${ep}|${p}`)
      ? [...(DEFAULTS.get(field) ?? [])].sort((a, b) => b[1] - a[1]).map(([k]) => JSON.parse(k)).find((v) => typeof v === 'string' && /^[A-Za-z][\w.-]*$/.test(v)) : undefined;
    if (dflt !== undefined) return dflt;
    if (cmp.length && !kinds.has('list') && !kinds.has('object')) return cmp[(i ?? 0) % cmp.length];
    // (A field the code compares only with true or false is a flag: "Sample admin_access" is
    // truthy yet never === true, and Directus registers its settings and flows modules only for
    // user.admin_access === true. The value compared most, false only where the code needs it so.)
    { const cv = comparedValues(field);
      if (!kids.length && !kinds.has('number') && !kinds.has('list') && !kinds.has('object') && !hasC(`${ep}|${p}`) && cv.length && cv.every((v) => typeof v === 'boolean')) return FALSY.has(field) ? false : cv[0];
      // (An object the code compares only with false is a feature that may be off, the usual
      // case: Directus's server rateLimit, {duration, points} or false; as an object of samples
      // it let one call out a second and the app never finished starting.)
      if (kids.length && p && !NEED.has(field) && !hasC(`${ep}|${p}`) && cv.length && cv.every((v) => v === false)) return false; }
    if (kinds.has('string') && !usedBelow) return hasC(`${ep}|${p}`) ? getC(`${ep}|${p}`) : FORMATS.has(`${ep}|${p}`) ? SAMPLE[FORMATS.get(`${ep}|${p}`)] : DATEY.test(field) ? params.__qdate ?? new Date(Date.UTC(2026, 0, 15 + ((i ?? 0) % 28), 10)).toISOString() : `Sample ${field || 'text'}${i != null ? ` ${i + 1}` : ''}`;
    // (Only probed, every field under it looked for and none used, none with fields of its
    // own: a library asking what it was given. Angular's router asks each link part for
    // .outlets; the part is text, a username or a slug.)
    const probeOnly = kids.length && [...kinds].every((k) => k === 'read') && kids.every((k) => { const q = p ? `${p}.${k}` : k; return [...(paths.get(q) ?? [])].every((x) => x === 'read' || x === 'object') && !children(q).length; }) && [...kids].every((k) => (paths.get(p ? `${p}.${k}` : k) ?? new Set()).has('object'));
    if (probeOnly && p && !NEED.has(field)) return `Sample ${field || 'text'}${i != null ? ` ${i + 1}` : ''}`;
    // (Keys that are values, a sample the engine itself made: the object is a table looked
    // up by data, servers[id]. Its entries are kept under the route's own parameters, the
    // ids the page will look up, each with that id. Shlink keeps its servers so, and looks
    // up servers[serverId] on a copy no recording value sees.)
    const valueKeys = kids.filter((k) => /^Sample\b/.test(k));
    if (valueKeys.length) {
      const ids = Object.entries(params).filter(([k, v]) => !k.startsWith('__') && (typeof v === 'string' || typeof v === 'number') && String(v)).map(([, v]) => String(v));
      const o = {};
      for (const id of ids.length ? ids : ['1']) { const e = node(p ? `${p}.${valueKeys[0]}` : valueKeys[0], valueKeys[0], i, depth + 1); if (e && typeof e === 'object' && !Array.isArray(e) && 'id' in e) e.id = id; o[id] = e; }
      return o;
    }
    // (Typed by the code as one value and read below only at an index, a walker's [0]: that
    // value, not an object keyed "0". Vikunja's user.id, typeof id != "number".)
    const walkedOnly = kids.length && kids.every((k) => /^\d+$/.test(k)) && !coded.has('list') && (coded.has('number') || coded.has('string'));
    if (walkedOnly) return coded.has('number') ? (i ?? 0) + 1 : `Sample ${field || 'text'}${i != null ? ` ${i + 1}` : ''}`;
    if (kids.length || (kinds.has('object') && ![...kinds].some((k) => k === 'string' || k === 'number'))) { const o = {}; for (const k of kids) o[k] = node(p ? `${p}.${k}` : k, k, i, depth + 1); return o; }
    if (field === 'exp' && (kinds.has('number') || ep.startsWith('jwt:'))) return 4102444800;
    if (/^(iat|nbf|auth_time)$/.test(field) && (kinds.has('number') || ep.startsWith('jwt:'))) return 1700000000;
    if (coded.has('number') || kinds.has('number')) return lifeNum(field) ?? (i ?? 0) + 1;
    if (coded.has('boolean')) return true;
    const fmt = FORMATS.get(`${ep}|${p}`);
    if (fmt) return SAMPLE[fmt];
    if (coded.has('date') || kinds.has('date')) return params.__qdate ?? new Date(Date.UTC(2026, 0, 15 + ((i ?? 0) % 28), 10)).toISOString();
    if (coded.has('object')) return {};
    // (A whole response or stored value nothing was learned about is an object: an app
    // reads fields off what it gets back; text there breaks it.)
    if (p === '' && !kinds.size) return {};
    // (A field named a date, nothing else known: a date, and in the range the request
    // asked for, in the request's own form. Mealie's week planner shows the meals whose
    // date is a day of the week it asked for; "Sample date" is none.)
    if (DATEY.test(field)) return params.__qdate ?? new Date(Date.UTC(2026, 0, 15 + ((i ?? 0) % 28), 10)).toISOString();
    return `Sample ${field || 'text'}${i != null ? ` ${i + 1}` : ''}`;
  };
  let body = node('', '', null);
  // (An answer the app's own check said is a list, a list: of the record built, if any field of it is known.)
  if (LIST_ROOTS.has(`${ep}|`) && !Array.isArray(body)) body = body && typeof body === 'object' && Object.keys(body).length ? [body] : [];
  // (A field a guard needs truthy, read off the guard's code: on an object body
  // that doesn't hold it yet. Mealie's admin-only reads user.admin from a copy
  // of /api/users/self, where no recording value sees the read.)
  if (body && typeof body === 'object' && !Array.isArray(body)) for (const f of NEED) if (!(f in body) && !TYPES.get(f)?.has('number')) body[f] = true;
  return body;
}

// ---- one render ----
// mode 'record': every API body is a recording value; 'plain': bodies built from the map;
// 'mixed': built where the map knows the endpoint, recording where it doesn't.
// What the page asks of the device, emulated the way a user's browser grants it:
// a camera and microphone (Chrome's fake media stream), permissions granted, a
// fixed place and time zone. A page that needs them reaches the state where it has them.
// (A browser that dies under load, out of memory on a long run, is launched again: one
// crash must not turn every render after it into a failure. Vikunja, 2026-11-20: 60 of 60.)
const launch = () => chromium.launch(launchOptions({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }));
let browser = await launch();
let relaunching = null;
const liveBrowser = async () => {
  if (browser.isConnected()) return browser;
  if (!relaunching) relaunching = (async () => { console.log('browser: disconnected, launching again'); browser = await launch(); relaunching = null; return browser; })();
  return relaunching;
};
const DEVICE = {
  permissions: ['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read', 'clipboard-write'],
  geolocation: { latitude: 52.52, longitude: 13.405 },
  timezoneId: 'UTC', locale: 'en-US',
};
const keysJson = () => {
  const o = {};
  for (const [ep, paths] of learned) {
    o[ep] = {};
    for (const p of paths.keys()) {
      const i = p.lastIndexOf('.');
      const parent = i < 0 ? '' : p.slice(0, i), key = i < 0 ? p : p.slice(i + 1);
      if (/[[(]/.test(key)) continue;
      (o[ep][parent] ??= []).includes(key) || o[ep][parent].push(key);
    }
  }
  return o;
};
// (Every field known to be a leaf, text or number or date with nothing read under it, and its value.)
const leavesJson = () => {
  const o = {};
  for (const [ep, paths] of learned) {
    // (A leaf's value is the one the real render gets: read off the built body.)
    const body = build(ep, {});
    const at = (p) => p.split('.').reduce((v, k) => (v && typeof v === 'object' && !Array.isArray(v) ? v[k] : undefined), body);
    for (const [p, kinds] of paths) {
      const real = p.includes('[') ? undefined : at(p);
      if (real !== undefined && real !== null && typeof real !== 'object') { (o[ep] ??= {})[p] = real; continue; }
      if ((kinds.has('object') && ![...kinds].some((k) => k === 'string' || k === 'number')) || p.endsWith('[]') || isList(paths, p, TYPES.get(p.split(/[.\]]/).pop()) ?? new Set())) continue;
      if (CHOICE.has(`${ep}|${p}`)) { (o[ep] ??= {})[p] = CHOICE.get(`${ep}|${p}`); continue; }
      if (![...kinds].some((k) => k === 'string' || k === 'number' || k === 'date') && !FORMATS.has(`${ep}|${p}`)) continue;
      if ([...paths.keys()].some((q) => q.startsWith(p + '.') || q.startsWith(p + '['))) continue;
      const field = p.split(/[.\]]/).pop();
      const coded = TYPES.get(field) ?? new Set();
      const v = FORMATS.has(`${ep}|${p}`) ? SAMPLE[FORMATS.get(`${ep}|${p}`)] : coded.has('number') || kinds.has('number') ? lifeNum(field) ?? 1 : coded.has('date') || kinds.has('date') ? SAMPLE.date : `Sample ${field}`;
      (o[ep] ??= {})[p] = v;
    }
  }
  return o;
};
// (A cookie that holds a JWT: its claims built like a body, signed with nothing the app checks.)
const b64u = (t) => Buffer.from(t).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwtText = (k, params) => b64u('{"alg":"HS256","typ":"JWT"}') + '.' + b64u(JSON.stringify(build('jwt:' + k, params))) + '.c2lnbmF0dXJl';
// (A page that never answers, an app looping on a value it was given, is a render that
// ends: after 60 s its context is closed and the render counts as stuck, never as landed.)
async function render(route, at, mode, sessOverride, retried = false) {
  const hold = {};
  let timer;
  const stuck = new Promise((res) => { timer = setTimeout(() => res(null), 60000); });
  const r = await Promise.race([renderOnce(route, at, mode, sessOverride, hold).catch((e) => ({ failed: String(e).slice(0, 200) })), stuck]);
  clearTimeout(timer);
  if (r && !r.failed) return r;
  if (r?.failed && /has been closed|disconnected|crash/i.test(r.failed) && !retried) { await hold.ctx?.close().catch(() => {}); await liveBrowser(); return render(route, at, mode, sessOverride, true); }
  await hold.ctx?.close().catch(() => {});
  if (process.env.SM_DEBUG) console.log('  render', r ? 'failed' : 'stuck', route, mode, r?.failed ?? '');
  return { ctx: { close: async () => {} }, page: null, reads: [], throws: [], storageKeys: [], asked: new Map(), errors: [r ? `render failed: ${r.failed}` : 'stuck: the page did not answer in 60 s'], at: '', screen: '', signIn: false, alerts: [] };
}
async function renderOnce(route, at, mode, sessOverride, hold) {
  const ctx = hold.ctx = await (await liveBrowser()).newContext({ viewport: ROUTE_CHOICE.get(route)?.get('viewport:narrow') ? { width: 390, height: 844 } : { width: 1280, height: 800 }, serviceWorkers: OWN_SW ? 'allow' : 'block', ...DEVICE });
  await ctx.grantPermissions(DEVICE.permissions, { origin }).catch(() => {});
  const sess = sessOverride !== undefined ? sessOverride : session;
  const params0 = paramsOf(route, at);
  if (sess?.cookies?.length) await ctx.addCookies(sess.cookies.map((c) => ({ name: c.name, value: c.form === 'jwt' ? jwtText(c.name, params0) : c.value ?? 'sm-token-1', url: origin })));
  const sessVal = {};
  const forms = { ...(sess?.forms ?? {}) };
  for (const [k, form] of Object.entries(forms)) {
    if (form === 'json') sessVal['storage:' + k] = JSON.stringify(build('storage:' + k, params0));
    if (form === 'jwt') sessVal['jwt:' + k] = JSON.stringify(build('jwt:' + k, params0));
  }
  // (What the app keeps in storage besides a session is data, like a response: recorded
  // where nothing is known of it yet, built from what its reads taught once they have.
  // A key read as text and never parsed teaches no field and stays as the browser has it.
  // Shlink keeps its servers in localStorage "shlink.servers": unanswered, every
  // /server/:serverId page said "Could not find this Shlink server", 9 of 25.)
  if (sessOverride === undefined) for (const k of STORE_KEYS) {
    if (k in forms || (sess?.localStorage && k in sess.localStorage)) continue;
    const ep = 'storage:' + k, thin = !learned.has(ep) || ![...learned.get(ep).keys()].some(Boolean);
    if (mode === 'record' || (mode === 'mixed' && thin)) { forms[k] = 'json'; sessVal[ep] = JSON.stringify('__SM_HOLE__' + ep); }
    else if (!thin) { forms[k] = 'json'; sessVal[ep] = JSON.stringify(build(ep, params0)); }
  }
  await ctx.addInitScript(([s, mode, keys, forms, vals, pv]) => { window.__SM_MODE = mode; window.__SM_KEYS = keys[0]; window.__SM_FMT = keys[1]; window.__SM_LEAF = keys[2]; window.__SM_SESS = forms; window.__SM_SESSVAL = vals; window.__SM_PARAMS = pv; for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); },
    [sess?.localStorage ?? {}, mode, mode !== 'plain' ? [keysJson(), Object.fromEntries(FORMATS), leavesJson()] : [{}, {}, {}], forms, sessVal, paramsOf(route, at)]);
  // (The session's chosen values, [1] for absent, [0, value] for a value: holes hold them too.)
  const choiceArg = Object.fromEntries([...CHOICE, ...[...(ROUTE_CHOICE.get(route) ?? [])].filter(([k]) => !k.startsWith('param:') && !k.startsWith('viewport:'))].map(([k, v]) => [k, v === undefined ? [1] : [0, v]]));
  await ctx.addInitScript(([f, a, c, o, n]) => { window.__SM_FALSY = f; window.__SM_ABSENT = a; window.__SM_CHOICE = c; window.__SM_OBJ = o; window.__SM_CAND = n; }, [[...FALSY], [...ABSENT], choiceArg, [...OBJ_ROOTS], mode !== 'plain' ? candNames(CAND, process.env) : []]);
  // (The app's own work still to come: a timer it set to run soon. Directus spaces its calls a
  // second apart, its user's rights asked last; settled on 400 quiet ms, its page was read
  // blank. A timer that keeps setting itself, a clock's tick, is the page running, not starting.)
  await ctx.addInitScript(() => {
    const st = window.setTimeout, ct = window.clearTimeout, live = new Set(), times = new WeakMap(), flow = new Set();
    window.__SM_SOON = () => live.size + flow.size;
    window.__SM_FLOW = () => flow.size;
    // (A call the page makes, stamped: what an interval's tick let out.)
    let lastReq = 0;
    const os = XMLHttpRequest.prototype.send; XMLHttpRequest.prototype.send = function () { lastReq = performance.now(); return os.apply(this, arguments); };
    const of = window.fetch; if (of) window.fetch = function () { lastReq = performance.now(); return of.apply(this, arguments); };
    // (An interval just started counts for its first ticks: a request queue's, Directus's p-queue
    // letting its calls out a tick at a time. One still ticking after three is a poll, unless
    // each tick still lets a call out: a queue under a rate limit, Directus's one call a second
    // when its server says so, is the app still starting, for twelve ticks at most.)
    const si = window.setInterval, ci = window.clearInterval;
    window.setInterval = function (fn, ms, ...a) {
      const d = Number(ms) || 0; let ticks = 0, id, prev = performance.now();
      if (window.__SM_WATCHT) console.info('SMT setInterval', d, String(new Error().stack).split(String.fromCharCode(10)).slice(2, 4).join(' / ').slice(0, 200));
      const short = d >= 50 && d <= 2000;
      const run = typeof fn === 'function' ? function () {
        const now = performance.now(), let_out = lastReq > prev; prev = now;
        if (++ticks >= 3) live.delete(id);
        if (short && let_out && ticks <= 12) flow.add(id); else flow.delete(id);
        return fn.apply(this, a);
      } : fn;
      id = si.call(window, run, ms);
      if (short && typeof fn === 'function') live.add(id);
      return id;
    };
    window.clearInterval = function (id) { live.delete(id); flow.delete(id); return ci.call(window, id); };
    window.setTimeout = function (fn, ms, ...a) {
      const d = Number(ms) || 0;
      const n = typeof fn === 'function' ? (times.get(fn) ?? 0) + 1 : 9;
      if (typeof fn === 'function') times.set(fn, n);
      let id;
      const run = typeof fn === 'function' ? function () { live.delete(id); return fn.apply(this, a); } : fn;
      id = st.call(window, run, ms);
      if (d >= 50 && d <= 2000 && n <= 3) live.add(id);
      if (window.__SM_WATCHT && d >= 300) console.info('SMT setTimeout', d, n, String(new Error().stack).split(String.fromCharCode(10)).slice(2, 4).join(' / ').slice(0, 200));
      return id;
    };
    window.clearTimeout = function (id) { live.delete(id); return ct.call(window, id); };
  });
  await ctx.addInitScript(INPAGE);
  // (Each read reaches the engine as it happens: a page that loads another document, a
  // provider's callback or a sign-in that reloads, starts its own log, and the first
  // document's reads would be lost with it.)
  const sent = []; const sentKeys = new Set();
  await ctx.exposeBinding('__smNote', (_src, rec) => { const k = rec.ep + '|' + rec.path + '|' + rec.kind; if (!sentKeys.has(k)) { sentKeys.add(k); sent.push(rec); } }).catch(() => {});
  const page = await ctx.newPage();
  const params = { ...paramsOf(route, at), __rc: ROUTE_CHOICE.get(route) };
  const asked = new Map();
  // (What was planted in storage is part of the state: its recipe rebuilds it with them.)
  for (const [ep, v] of Object.entries(sessVal)) if (!v.includes('__SM_HOLE__')) asked.set(ep, JSON.parse(v));
  let lastCall = Date.now();
  const errors = [];
  const providerHops = [];
  const bases = []; // (the first segment of a call made relative to the page: a base address it was built from)
  page.on('pageerror', (e) => { errors.push(String(e.message || e)); if (process.env.SM_DEBUG) console.log('    page error stack:', String(e.stack ?? '').split('\n').slice(0, 4).join(' | ')); });
  // (An error the app caught and logged, React's error boundary: the page shows its own
  // "something went wrong", and the log is the only place that says what broke.)
  const caught = [];
  page.on('console', (msg) => { if (process.env.SM_CONSOLE) console.log('    console', mode, msg.type(), msg.text().slice(0, 300)); if (msg.type() !== 'error') return; const t = msg.text().split('\n')[0]; if (/^(?:Uncaught )?(?:TypeError|RangeError|ReferenceError)\b/.test(t) && caught.length < 20) { caught.push(t.slice(0, 300)); if (!STACKS.has(t.slice(0, 300))) STACKS.set(t.slice(0, 300), msg.text()); if (process.env.SM_STACK) console.log('    caught stack:', msg.text().split('\n').slice(0, 6).join(' | ').slice(0, 600)); } });
  await page.route('**/*', async (r) => {
    const req = r.request();
    let u;
    try { u = new URL(req.url()); } catch { return r.abort(); } // (an address built from a value that isn't one)
    // (An app's API may live on another host, Vue RealWorld's api.realworld.io:
    // every fetch and XHR is answered, wherever it goes; anything else from
    // another host isn't loaded.)
    // (A third party's sign-in page, OAuth 2.0 (RFC 6749 4.1.2): the app sends its user to a
    // provider with redirect_uri and state; a provider that approves sends them back with a
    // code and the same state. Its stand-in does just that, at once.)
    // (Known by its request, wherever it goes: a mocked provider's address may be the app's own.)
    if (req.isNavigationRequest() && u.searchParams.get('redirect_uri') && (u.searchParams.has('client_id') || u.searchParams.has('response_type'))) {
      const back = new URL(u.searchParams.get('redirect_uri'), origin);
      back.searchParams.set('code', 'sm-code-1');
      if (u.searchParams.has('state')) back.searchParams.set('state', u.searchParams.get('state'));
      providerHops.push(back.href);
      return r.fulfill({ status: 302, headers: { location: back.href }, body: '' });
    }
    if (!['fetch', 'xhr'].includes(req.resourceType())) return u.origin === origin ? r.continue() : r.abort();
    // (A file the app ships as code, fetched rather than loaded by a tag, is the app, not its
    // data: Actual compiles its database engine from /…/sql-wasm.wasm, and a JSON body in
    // its place failed every page with "WebAssembly.instantiate(): expected 4 bytes".)
    if (u.origin === origin && /\.(wasm|m?js|css|woff2?|ttf|otf|png|jpe?g|gif|webp|svg|ico|map)$/i.test(u.pathname)) return r.continue();
    // (And any other file the app's own server holds: Actual reads its migrations (.sql), its
    // starting database (.sqlite) and their index (.txt) off the page's origin, and JSON in their
    // place left every page at "error: Object" on /bootstrap. Asked first: what answers 200 that
    // is neither a page (the single-page fallback) nor JSON (an API's, mocked) is the app's file.)
    if (u.origin === origin && req.method() === 'GET') {
      // (A .json file the server holds too: Portainer's /locales/en-US/translation.json, its
      // words, built as data the engine invents, failed /home on "reading 'indexOf'". Named as a
      // file and answered as one, it is the app's.)
      // (And a .json file it doesn't hold, the single-page fallback in its place, isn't there: 404,
      // as from the app's own server. Portainer asks en-US first and then falls back to en, the
      // one it ships; invented words for en-US failed /home on "reading 'indexOf'".)
      try {
        const real = await r.fetch({ timeout: 5000 }); const ct = real.headers()['content-type'] ?? '';
        if (real.status() === 200 && ct && (!/html|json/i.test(ct) || (/json/i.test(ct) && /\.json$/i.test(u.pathname)))) return r.fulfill({ response: real });
        if (/\.json$/i.test(u.pathname) && (real.status() === 404 || /html/i.test(ct))) return r.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
      } catch {}
    }
    // (A call a worker makes, its referer the worker's script, is read where nothing is learned:
    // the page's hooks don't run there, and an answer built for the page is no answer to it. It
    // gets what the network gives. Actual's backend worker asks <origin>/account/needs-bootstrap;
    // the page's fallback HTML says "no server", and Actual opens on this device.)
    {
      const ref = (await req.allHeaders().catch(() => ({}))).referer ?? '';
      if (ref && (page.workers().some((w) => w.url() === ref) || /\.m?js(?:[?#]|$)/.test(new URL(ref, origin).pathname))) return u.origin === origin ? r.continue() : r.abort();
    }
    // (A call made relative to the page, the page's own folder and then a segment: the app
    // built its address from a value, `${server.url}/rest/v3`, and that value is a base
    // address. Shlink's stored server url, "Sample url", sent every call to <page>/Sample url/.)
    try { const pg = new URL(req.frame()?.url() ?? ''); const dir = pg.pathname.replace(/[^/]*$/, ''); if (u.origin === origin && dir.length > 1 && u.pathname.startsWith(dir)) bases.push(decodeURIComponent(u.pathname.slice(dir.length).split('/')[0])); } catch {}
    const ep = epKey(req.method(), req.url());
    // (An answer asked for as text of another kind, Accept: application/yaml or text/plain and
    // no JSON, is that text: HTTP's own negotiation. Portainer shows a Kubernetes resource's
    // YAML in an editor that throws on anything but text; served JSON, each such page threw
    // "value must be typeof string but got object".)
    { const t = textAnswer(req.headers().accept);
      if (t) { if (!asked.has(`${ep} (${t.type})`)) asked.set(`${ep} (${t.type})`, t.body); lastCall = Date.now(); return r.fulfill({ status: 200, contentType: t.type, body: t.body }); } }
    // (A query that filters asks for other records: a profile's favorites are not its own
    // articles. Each filter gets records of its own; paging and sorting don't change which.)
    const filt = [...u.searchParams].filter(([k]) => !/^(limit|offset|page|per_?page|page_?size|size|skip|take|sort|order|order_?by|sort_?by|_|t|ts|cache)$/i.test(k)).map(([k]) => k).sort().join('&');
    // (So does another endpoint: a feed and the article list are different records.)
    let off = 0; for (const c of ep + '?' + filt) off = (off * 31 + c.charCodeAt(0)) % 97;
    const qdate = [...u.searchParams.values()].find((v) => /^\d{4}-\d{2}-\d{2}/.test(v));
    // (Known only as a whole, no field of it read yet, {...data} and no more: still recorded
    // where the page has data, Vikunja's share link answer read for its token.)
    const thin = !learned.has(ep) || ![...learned.get(ep).keys()].some(Boolean) || walkerOnly(learned.get(ep));
    const self = selfId(u.pathname);
    let body = mode === 'record' || (mode === 'mixed' && thin) ? `__SM_HOLE__${ep}` : build(ep, { ...params, __off: off * 2, __qdate: qdate, __via: providerHops.length > 0, __self: self });
    // (A list ends: a later page holds nothing. Directus fetches its presets a page at a time
    // until one comes back short, and every page served full kept every screen loading.)
    { const pg = Number(u.searchParams.get('page') ?? u.searchParams.get('_page') ?? 1), os = Number(u.searchParams.get('offset') ?? u.searchParams.get('skip') ?? u.searchParams.get('_start') ?? 0);
      if (typeof body === 'object' && body && ((pg >= 2) || os > 0)) { const empty = (v, d) => (Array.isArray(v) ? [] : v && typeof v === 'object' && d < 3 ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, empty(x, d + 1)])) : v); body = empty(body, 0); } }
    if (!asked.has(ep)) asked.set(ep, body);
    if (process.env.SM_BODY && ep.includes(process.env.SM_BODY)) console.log('    body', mode, ep, JSON.stringify(body).slice(0, 300), 'rc', params.__rc?.size);
    lastCall = Date.now();
    // (The endpoint rides along, so a page learning with data knows whose lists it looks into.)
    return r.fulfill({ status: 200, contentType: 'application/json', headers: { 'x-sm-ep': ep, 'access-control-expose-headers': 'x-sm-ep' }, body: JSON.stringify(body) });
  });
  // (Settled: 400 ms with nothing loading and no call to the API, the engine answering at
  // once; at most 6 s. An app that polls or holds a socket open is never network-idle.
  // The app's own code counts: Directus loads its user only after its next chunks arrive,
  // and settled on the API alone its page was read before it asked whether the user may
  // use the app.)
  let inflight = 0; const tStart = Date.now();
  const moved = () => { lastCall = Date.now(); };
  // (Each open request with when it opened: one open 5 s with nothing else moving is not loading
  // the page. Actual's shared worker script is asked for and never reported finished, and every
  // settle ran to its 10 s cap, three a render.)
  const openReqs = new Map();
  page.on('request', (q) => { inflight++; moved(); openReqs.set(q, Date.now()); if (process.env.SM_WATCH && ['fetch','xhr'].includes(q.resourceType())) console.log('  req', Date.now() - tStart, q.method(), q.url().slice(0, 120)); });
  if (process.env.WRKR_AGENT === '1') await ctx.addInitScript(WEBMCP_SHIM); // (records the WebMCP tools a page registers, for engine/agent)
  if (process.env.SM_INIT) await ctx.addInitScript({ path: process.env.SM_INIT }); // (debugging: a script of one's own)
  if (process.env.SM_WATCH) { await ctx.addInitScript((w) => { window.__SM_WATCHT = 1; const o = XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open = function (m, u, ...r) { if (String(u).includes(w)) console.info('SMT xhr', u, String(new Error().stack).split(String.fromCharCode(10)).slice(2, 12).join(' / ')); return o.call(this, m, u, ...r); }; const f = window.fetch; window.fetch = function (u, ...r) { if (String(u?.url ?? u).includes(w)) console.info('SMT fetch', String(u?.url ?? u), String(new Error().stack).split(String.fromCharCode(10)).slice(2, 12).join(' / ')); return f.call(this, u, ...r); }; }, process.env.SM_WATCH); page.on('console', (m) => { if (m.text().startsWith('SMT')) console.log('  ', Date.now() - tStart, m.text().slice(0, 3000)); }); }
  page.on('requestfinished', (q) => { inflight = Math.max(0, inflight - 1); moved(); openReqs.delete(q); if (process.env.SM_WATCH && ['fetch','xhr'].includes(q.resourceType())) console.log('  done', Date.now() - tStart, q.url().slice(22, 60)); });
  page.on('requestfailed', (q) => { inflight = Math.max(0, inflight - 1); moved(); openReqs.delete(q); });
  const busy = async () => [...openReqs.values()].some((t) => Date.now() - t < 5000) || Date.now() - lastCall < 400 || (await page.evaluate(() => (window.__SM_SOON ? window.__SM_SOON() : 0)).catch(() => 0)) > 0;
  const settle = async () => {
    const t0 = Date.now();
    // (10 s, or up to 30 s while a timer still lets the app's calls out, see the interval above.)
    const more = async () => Date.now() - t0 < 10000 || (Date.now() - t0 < 30000 && (await page.evaluate(() => (window.__SM_FLOW ? window.__SM_FLOW() : 0)).catch(() => 0)) > 0);
    while (await more() && await busy()) await page.waitForTimeout(100);
    await page.waitForTimeout(400);
    while (await more() && await busy()) await page.waitForTimeout(100);
    if (process.env.SM_TIME && Date.now() - t0 >= 10000) console.log('    settle capped: inflight', inflight, 'last call', Date.now() - lastCall, 'ms ago, soon', await page.evaluate(() => (window.__SM_SOON ? window.__SM_SOON() : 0)).catch(() => 'x'), 'open', [...openReqs.keys()].slice(0, 4).map((q) => q.url().slice(0, 90)).join(' '));
  };
  // (A user opens the app and moves through it: the app is loaded at its start, then
  // the route is reached inside it, as a link does (history.pushState and popstate:
  // every client router listens). Opened cold at a deep link, Vikunja checks sign-in
  // before its user has loaded and sends every route to /login and then home.)
  const url = (a) => origin + base + (HASH ? '/' + HP : '') + a;
  const inApp = !args.includes('--cold') && !START_COLD && at !== '/';
  // (What the device held once items were added (see seed), written back on a blank page of
  // the app's origin before the app loads.)
  if (SEED && !hold?.noSeed) {
    await page.route(origin + '/__sm_seed', (q) => q.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>.</title>' }));
    await page.goto(origin + '/__sm_seed', { waitUntil: 'load', timeout: 30000 }).catch(() => {});
    await restoreDevice(page, SEED).catch((e) => errors.push(`seed: ${String(e.message).slice(0, 80)}`));
  }
  await page.goto(url(inApp ? '/' : at), { waitUntil: 'load', timeout: 30000 }).catch((e) => errors.push(`load: ${e.message.slice(0, 80)}`));
  await settle();
  const here = () => page.evaluate(() => location.href).catch(() => '');
  const steady = async () => { let last = await here(), since = Date.now(); const t0 = Date.now(); while (Date.now() - t0 < 8000 && Date.now() - since < 500) { await page.waitForTimeout(100); const h = await here(); if (h !== last) { last = h; since = Date.now(); } } };
  // (The app's first run, learned once (see first run below): its action taken where it shows.)
  if (process.env.SM_TIME) console.log('    time', at, 'loaded', Date.now() - tStart);
  const firstRun = (sessOverride ?? session)?.setup;
  if (firstRun) {
    const act = page.getByRole('button', { name: firstRun.name, exact: true }).or(page.getByRole('link', { name: firstRun.name, exact: true })).first();
    // (Waited for, not glanced at: Actual shows it only after its loading screen. Once taken,
    // done when it is gone: its budget is made in the background before the app moves on.)
    if (await act.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
      await act.click({ timeout: 5000 }).catch(() => {});
      await act.waitFor({ state: 'hidden', timeout: 20000 }).catch(() => {}); await steady(); await settle();
    }
  }
  if (process.env.SM_TIME) console.log('    time', at, 'first-run', Date.now() - tStart);
  // (Opened where it is, the start page: its own redirect must be over too, and the page
  // it went to settled. Mealie's / goes on to /g/<group>; caught on the way it is blank.)
  if (!inApp) { await steady(); await settle(); }
  if (inApp) {
    // (The app's own start must be over: its address unchanged for 500 ms (at most 8 s),
    // or its start-up redirect, Mealie's / to /g/<group>, lands after the move and wins.)
    const go = () => page.evaluate(([u, hash]) => {
      if (hash) { location.hash = u.slice(u.indexOf('#') + 1); return; }
      // (The history entry a router keeps is carried over, its address fields moved on:
      // Vue Router builds its next address from state.current, and an empty state made
      // Mealie's next navigation "origin + undefined + /".)
      const prev = history.state && typeof history.state === 'object' ? history.state : {};
      const path = new URL(u).pathname + new URL(u).search + new URL(u).hash;
      const st = { ...prev };
      if ('current' in prev) { st.back = prev.current; st.current = path; st.forward = null; }
      if (typeof prev.position === 'number') st.position = prev.position + 1;
      history.pushState(st, '', u); dispatchEvent(new PopStateEvent('popstate', { state: st }));
    }, [url(at), HASH]).catch(() => {});
    await steady();
    await go(); await settle(); await steady();
    // (Moved, then taken back by a redirect still on its way: once more. A route that
    // sends the user away does it again, and that is its answer.)
    const want = HASH ? at : base + at;
    const now = await page.evaluate(() => location.pathname + location.hash).catch(() => '');
    if (!(HASH ? hashRoute(now) === at : now.split('#')[0] === want)) { await go(); await settle(); await steady(); }
  }
  // (A route reached by an action, not an address: the click a user makes there, by its
  // text, on the page the address shows. A third party's callback is reached so.)
  const click = CLICKS.get(route);
  if (click) {
    const el = page.locator('button, a, [role=button], input[type=submit], input[type=button]').filter({ hasText: click }).first();
    await el.click({ timeout: 5000 }).catch((e) => errors.push(`click: ${String(e.message).slice(0, 80)}`));
    await steady(); await settle(); await steady();
  }
  if (process.env.SM_WATCH) { const t1 = Date.now(); let lastT = ''; while (Date.now() - t1 < 15000) { const t = await page.evaluate(() => location.pathname + ' ' + (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 80)).catch(() => '?'); if (t !== lastT) { console.log('  watch', Date.now() - t1, 'ms', t, '| asked', [...asked.keys()].join(',')); lastT = t; } await page.waitForTimeout(250); } }
  const reads = [...sent, ...(await page.evaluate(() => window.__SM_READS ?? []).catch(() => []))];
  const throws = await page.evaluate(() => window.__SM_THROWS ?? []).catch(() => []);
  const storageKeys = await page.evaluate(() => window.__SM_SKEYS ?? []).catch(() => []);
  for (const k of storageKeys) STORE_KEYS.add(k);
  if (process.env.SM_TIME) console.log('    time', at, 'end', Date.now() - tStart);
  const pkeys = await page.evaluate(() => window.__SM_PKEYS ?? []).catch(() => []);
  const seen = await page.evaluate(() => {
    // (A field's own help text isn't an announcement: Vuetify draws a hint in the same
    // role=alert box as an error, the box the field names in aria-describedby. Mealie's
    // "…a page Mealie can't reach" hint on create/ai. A field marked aria-invalid is in error.)
    const help = (e) => [...document.querySelectorAll('[aria-describedby]')].some((c) => c.getAttribute('aria-invalid') !== 'true' && c.getAttribute('aria-describedby').split(/\s+/).some((id) => { const d = id && document.getElementById(id); return d && (d === e || d.contains(e) || e.contains(d)); }));
    return {
    at: location.pathname + location.search + location.hash,
    // (What the fields hold is on screen too: /projects/1/new shows its parent picked in
    // the parent field, an input's value, out of innerText's reach.)
    screen: (document.body?.innerText ?? '') + [...document.querySelectorAll('input:not([type=password]):not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select')]
      .filter((e) => e.value && e.offsetParent !== null).map((e) => '\n' + (e.tagName === 'SELECT' ? e.selectedOptions[0]?.text ?? '' : e.value)).join(''),
    alerts: [...document.querySelectorAll('[role=alert],[aria-live=assertive],[aria-live=polite]')].filter((e) => !help(e)).map((e) => e.innerText.trim()).filter(Boolean),
    // (The sign-in screen: a password field at a sign-in address. A settings page has a
    // password field too: Vue RealWorld's New password.)
    signIn: !!document.querySelector('input[type=password]') && /(log|sign)[-_]?in|auth|session/i.test(location.pathname + location.hash),
  }; }).catch(() => ({ at, screen: '', alerts: [], signIn: false }));
  shapeFrom(throws, asked);
  return { ctx, page, reads, throws, storageKeys, pkeys, asked, errors, providerHops, bases, caught, ms: Date.now() - tStart, inflight, ...seen };
}
// (PAR at a time, the next started as soon as one ends: a slow route doesn't hold the others
// back, as a batch waiting for its slowest did. Results in the list's order.)
const inBatches = async (list, fn) => {
  const out = new Array(list.length); let next = 0;
  const worker = async () => { while (next < list.length) { const i = next++; out[i] = await fn(list[i], i); } };
  await Promise.all(Array.from({ length: Math.min(PAR, list.length) }, worker));
  return out;
};

// ---- sign-in: where the app keeps a session, found by trying ----
// The keys the app reads from storage when it starts, and the cookie names its
// code reads, each tried as a stored JSON user, a JWT and a plain token (cookies:
// token, then JWT), on a route that sends a signed-out user to sign in. The first
// that keeps that route off the sign-in screen is the session. Cached with the map.
// (On a route: its path, the part after # for a hash router.)
const onRoute = (got, at) => { const p = (u) => (HASH ? hashRoute(u) ?? '/' : String(u).slice(base.length)).split('?')[0].replace(/\/+$/, '') || '/'; return p(got) === p(HASH ? '#' + at : base + at); };
const isOut = (r, at) => r.signIn || (r.at.split(/[?#]/)[0] !== (base + at).split(/[?#]/)[0] && /login|sign.?in|auth/i.test(r.at));
async function findSession() {
  const cached = join(CACHE, appKey + '-session.json');
  if (existsSync(cached) && !args.includes('--relearn')) { const t = JSON.parse(readOwn(process.cwd(), cached)); for (const [k, v] of t.choices ?? []) CHOICE.set(k, v ?? undefined); return t; }
  // (Learning again, the sign-in found before is tried first: if it still keeps a page signed in,
  // or none was found then either, it stands. Directus's search took half an hour each relearn.)
  if (existsSync(cached)) {
    const t = JSON.parse(readOwn(process.cwd(), cached));
    const some = Object.keys(t.forms ?? {}).length || (t.cookies ?? []).length || (t.choices ?? []).length || t.flip;
    if (!some) { console.log('sign-in: none found before; not searched again'); return t; }
    for (const [k, v] of t.choices ?? []) CHOICE.set(k, v ?? undefined);
    // (A page that sends a signed-out visitor away: a public one, Directus's /accept-invite, kept
    // "signed in" a session that no longer signed anyone in, and the whole map was learned signed
    // out. The first of a few such pages that does; else the first, as before.)
    const checks = denom.filter((r) => r !== '/' && !CATCH_ALL.test(r) && !r.includes(':') && !/log-?in|log-?out|sign-?in|sign-?out|sign-?up|register|auth|password|reset|setup|invite/i.test(r));
    let check = checks[0];
    for (const c of checks.slice(0, 4)) { const o = await render(c, address(c), 'plain', { forms: {} }); const out = isOut(o, address(c)); await o.ctx.close(); if (out) { check = c; break; } }
    if (check) { const r = await render(check, address(check), 'plain', t); const ok = !isOut(r, address(check)); await r.ctx.close(); if (ok) { console.log(`sign-in: the one found before still keeps ${check} signed in`); return t; } }
    for (const [k] of t.choices ?? []) CHOICE.delete(k);
  }
  let probe = null, keys = [], outCalls = 0; const more = [];
  // (Not the sign-in page itself, nor a catch-all: a page that needs a session.)
  // (Not a sign-out page, which signs anyone out, nor the start page first: Directus's / sends
  // everyone to /login, signed in or not, and with / and /logout as its probes no session passed.)
  const probes = denom.filter((r) => !CATCH_ALL.test(r) && !/log-?in|log-?out|sign-?in|sign-?out|sign-?up|register|auth|password|reset/i.test(r));
  // (The app's big sections first: a page among many of its kind is the app's own, behind its
  // session. Taken in the table's order, Directus's /setup, /tfa-setup and /license-recovery,
  // one-off pages each, were its probes, and no session kept them.)
  const secOf = (x) => x.split('/').filter(Boolean)[0] ?? '';
  const secN = new Map(); for (const r of probes) secN.set(secOf(r), (secN.get(secOf(r)) ?? 0) + 1);
  // (Round by round, one page of each section, the biggest first: twenty-five of one section
  // alone would ask only it.)
  const secs = [...secN.keys()].sort((a, b) => secN.get(b) - secN.get(a));
  const bySec = new Map(secs.map((x) => [x, probes.filter((r) => r !== '/' && secOf(r) === x)]));
  const byBig = []; for (let i = 0; byBig.length < probes.length && i < 50; i++) for (const x of secs) { const r = bySec.get(x)[i]; if (r) byBig.push(r); }
  for (const route of [...byBig, ...probes.filter((r) => r === '/')].slice(0, 25)) {
    const r = await render(route, address(route), 'record', { forms: {} });
    keys = [...new Set([...keys, ...r.storageKeys])];
    const out = isOut(r, address(route));
    if (process.env.SM_DEBUG) console.log('  probe?', route, '->', r.at, out, Math.round(performance.now() / 1000) + ' s');
    await r.ctx.close();
    // (Up to three such pages: a session one page takes, another can refuse. Vikunja's
    // start page shows with any token; its labels page checks the token and sends the user out.)
    // (Each from a section of its own: Vikunja's /admin and /admin/invite-links both refuse a
    // user who isn't an admin, and as the only other probes no session passed.)
    const sec = (x) => x.split('/').filter(Boolean)[0] ?? '';
    if (out && [probe, ...more].some((x) => x && sec(x) === sec(route))) continue;
    if (out) { if (!probe) { probe = route; outCalls = r.asked.size; } else more.push(route); if (more.length >= 2) break; }
  }
  // (No page sends a signed-out user away, Vue RealWorld's: the start page is the
  // probe, and a session is one that changes what it shows, cleanly.)
  let outScreen = null;
  if (!probe) {
    probe = denom.includes('/') ? '/' : denom[0];
    const r0 = await render(probe, address(probe), 'plain', { forms: {} }); outScreen = r0.screen; outCalls = r0.asked.size; await r0.ctx.close();
  }
  const AUTHISH = /token|auth|session|jwt|user|login|access|credential/i;
  const order = (a) => [...a].sort((x, y) => AUTHISH.test(y) - AUTHISH.test(x));
  const tries = [];
  for (const name of order(COOKIES)) for (const form of ['token', 'jwt']) tries.push({ cookies: [{ name, form }], forms: {} });
  // (A family of keys, one per table or panel (Portainer's portainer.datatable_settings_<table>,
  // fifty of them), is one place, tried once; and at most twelve places, the auth-like first:
  // tried one by one, Portainer's spent its 90 minutes and never got past them.)
  // (A family: the shortest prefix two parts deep that four keys share. portainer. alone would
  // take portainer.JWT in; portainer.datatable_ is the tables'.)
  const cuts = (k) => [...k.matchAll(/[_.:-]/g)].map((m) => k.slice(0, m.index + 1)).slice(1);
  const share = (p) => keys.filter((x) => x.startsWith(p)).length;
  const fam = (k) => cuts(k).find((p) => share(p) >= 4) ?? k;
  const seenFam = new Set(), places = order(keys).filter((k) => { const f = fam(k); if (f === k) return true; if (seenFam.has(f)) return false; seenFam.add(f); return true; }).slice(0, 12);
  for (const k of places) for (const form of ['json', 'jwt', 'token']) tries.push({ forms: { [k]: form } });
  // (Last, no stored session at all: the server keeps it (an httpOnly cookie, Directus) and
  // the engine's answers already speak for it. What sends the user out then is a field of an
  // answer: Directus signs out a /users/me whose data.share is set, a share link's visitor.)
  tries.push({ forms: {}, flip: true });
  // (Strictly first: the probe itself must stay. Only if no try passes so is a probe that sends
  // everyone away set aside for the others, every one of them.)
  // (The relaxed round only where it can say anything: with other probes to ask. Portainer, no
  // probe sending anyone out, ran every try twice. And the whole search within 15 minutes: a
  // try is two renders or more, and an app no try signs in has spent the rest on nothing.)
  const tSearch = Date.now(), SEARCH_MS = 15 * 60 * 1000;
  for (const relaxed of more.length ? [false, true] : [false]) for (const t of tries) {
    if (Date.now() - tSearch > SEARCH_MS && !t.flip) continue;
    // (Learned in a recording render; judged in a real one, built from what was learned:
    // a recording value lets an app wander where real data wouldn't.)
    const judge = async () => {
      const rr = await render(probe, address(probe), 'record', t); absorb(rr.reads); formatFrom(rr.throws); await rr.ctx.close();
      // (A real render that throws on a value the engine served learns that field's
      // format and renders again: Mealie can't start until its theme's colors are colors.)
      let r = await render(probe, address(probe), 'plain', t);
      for (let k = 0; k < 20 && learnFormats(r); k++) { await r.ctx.close(); r = await render(probe, address(probe), 'plain', t); }
      // (Signed in: off the sign-in screen, and asking the API for more than a signed-out visitor gets.)
      const good = outScreen != null
        ? !r.signIn && !r.errors.length && r.screen.trim() && r.screen !== outScreen && !brokenReason({ at: r.at, screen: r.screen, errors: r.errors, alerts: r.alerts })
        // (Both halves, not the first only: under load a render can be read before the app's
        // session check has sent the visitor out, and then a session that does nothing looked
        // like one. Vikunja's token=json passed so, asking 2 endpoints where the real one asks 8,
        // and its map learned nothing in 20 minutes.)
        : !isOut(r, address(probe)) && onRoute(r.at, address(probe)) && r.asked.size > outCalls;
      await r.ctx.close();
      // (A probe that sends everyone to sign in, signed in or not (Directus's /setup once set
      // up), can't say: then the others say it, every one of them.)
      if (!good) {
        if (!relaxed || !more.length || outScreen != null) return false;
        for (const m of more) { const r2 = await render(m, address(m), 'plain', t); const ok2 = !isOut(r2, address(m)) && onRoute(r2.at, address(m)); if (process.env.SM_DEBUG) console.log('    instead', m, '->', r2.at, ok2); await r2.ctx.close(); if (!ok2) return false; }
        return true;
      }
      // (One of them is enough: a page can also refuse a signed-in user who isn't an admin.)
      for (const m of more) { const r2 = await render(m, address(m), 'plain', t); const ok2 = !isOut(r2, address(m)) && onRoute(r2.at, address(m)); if (process.env.SM_DEBUG) console.log('    also', m, '->', r2.at, ok2); await r2.ctx.close(); if (ok2) return true; }
      return !more.length;
    };
    let ok = await judge();
    if (process.env.SM_DEBUG) for (const [k, form] of Object.entries(t.forms)) console.log(`  try ${k}=${form}: ${ok}`, JSON.stringify(build((form === "jwt" ? "jwt:" : "storage:") + k, {})).slice(0, 300));
    // (Read but refused: the session's fields the code compares with constants,
    // Vikunja's token type === AUTH_TYPES.USER, each tried at the values it's compared with.)
    const sessEps = [...Object.entries(t.forms)].map(([k, form]) => (form === 'jwt' ? 'jwt:' : 'storage:') + k).concat((t.cookies ?? []).filter((c) => c.form === 'jwt').map((c) => 'jwt:' + c.name));
    const fields = sessEps.flatMap((ep) => [...(learned.get(ep)?.keys() ?? [])].filter((p) => !p.includes('[') && COMPARED.has(p.split('.').pop())).map((p) => [ep, p]));
    if (!ok && fields.length) {
      const chosen = [];
      for (const [ep, p] of fields) {
        for (const v of comparedValues(p.split('.').pop()).slice(0, 6)) {
          CHOICE.set(`${ep}|${p}`, v);
          ok = await judge();
          if (ok) { chosen.push([`${ep}|${p}`, v]); break; }
        }
        if (ok) break;
        CHOICE.delete(`${ep}|${p}`);
      }
      if (ok) t.choices = chosen;
    }
    // (Every field of the answers only ever tested, never used as anything, made absent at
    // once; if that keeps the page, each is put back in turn and kept where it still does.)
    if (!ok && t.flip) {
      const r0 = await render(probe, address(probe), 'record', t); absorb(r0.reads); const eps = [...r0.asked.keys()]; await r0.ctx.close();
      const flips = eps.flatMap((ep) => { const L = learned.get(ep) ?? new Map(); return [...L].filter(([p, k]) => p && !p.includes('[') && [...k].every((x) => x === 'read') && ![...L.keys()].some((q) => q.startsWith(p + '.')) && !CHOICE.has(`${ep}|${p}`)).map(([p]) => `${ep}|${p}`); }).slice(0, 60);
      for (const k of flips) CHOICE.set(k, undefined);
      ok = flips.length > 0 && await judge();
      if (ok) { for (const k of flips) { CHOICE.delete(k); if (!(await judge())) CHOICE.set(k, undefined); } t.choices = flips.filter((k) => CHOICE.has(k)).map((k) => [k, undefined]); }
      else for (const k of flips) CHOICE.delete(k);
      if (process.env.SM_DEBUG) console.log(`  flip ${flips.length} tested fields absent: ${ok}${ok ? ' keeps ' + t.choices.map(([k]) => k).join(', ') : ''}`);
    }
    if (ok) { console.log('sign-in: ' + JSON.stringify(t) + ' keeps ' + probe + ' signed in'); keepFile(cached, JSON.stringify(t)); return t; }
  }
  console.log('sign-in: nothing tried kept ' + probe + ' signed in (' + tries.length + ' tries: cookies ' + (COOKIES.join(', ') || 'none') + '; storage ' + (keys.join(', ') || 'none') + ')');
  // (Learned once, that too: none of it is tried again on the same build.)
  keepFile(cached, JSON.stringify({ forms: {} }));
  return { forms: {} };
}
// (A hash router the code names in a way minifying hides: the start page lands at #/.)
if (!HASH) {
  const r0 = await render('/', '/', 'plain', { forms: {} });
  if (/#!?\//.test(r0.at)) { HASH = true; if (/#!\//.test(r0.at)) HP = '#!';console.log(`routing: hash (the start page lands at ${r0.at})`); }
  await r0.ctx.close();
}
if (!session) session = await findSession();
// (No session kept and the start page is a sign-in page: a user who reaches the app's pages
// does not pass through it. Opened at / first and moved in, every Portainer page carried the
// sign-in page's own failures along as alerts; each page is opened where it is instead.)
if (!Object.keys(session.forms ?? {}).length && !(session.cookies ?? []).length && !session.choices?.length && !session.flip) {
  const r0 = await render('/', '/', 'plain', session);
  const where = HASH ? hashRoute(r0.at) ?? r0.at : r0.at.split(/[?#]/)[0];
  if (r0.signIn || /log-?in|sign-?in|auth/i.test(where)) { START_COLD = true; console.log(`start: / goes to sign-in (${r0.at}) and no session was kept; pages are opened where they are`); }
  await r0.ctx.close();
}

// ---- first run: an app that keeps its data on the device has none until its user starts ----
// (No session and every deep page back at one page that isn't a sign-in (Actual's welcome,
// "Start budgeting"): that page's own actions are tried, each once, and the first after which a
// deep page stays is the app's first run, taken at the start of every render. Learned once.)
async function learnFirstRun() {
    const deep = denom.filter((r) => r !== '/' && !r.includes(':') && !CATCH_ALL.test(r) && !/log-?in|log-?out|sign-?in|sign-?out|sign-?up|register|auth|password|reset|error/i.test(r)).slice(0, 8);
    const ends = [];
    for (const route of deep) { const r = await render(route, address(route), 'plain', session); ends.push({ route, at: r.at.split(/[?#]/)[0], signIn: r.signIn, here: onRoute(r.at, address(route)) }); await r.ctx.close(); }
    const away = ends.filter((e) => !e.here && !e.signIn);
    // (Most of them, not all: Actual's /config-server is a page of its own before any budget.)
    const byEnd = new Map(); for (const e of away) byEnd.set(e.at, [...(byEnd.get(e.at) ?? []), e]);
    const [gateAt, gated] = [...byEnd].sort((a, b) => b[1].length - a[1].length)[0] ?? [null, []];
    const gate = gated.length >= 2 && gated.length * 2 >= ends.length ? gateAt : null;
    let setup = null;
    if (gate) {
      const g = await render('/', '/', 'plain', session);
      const names = await g.page.evaluate(() => [...document.querySelectorAll('button, a[href], [role=button], [role=link]')]
        .filter((e) => e.offsetParent !== null && !e.disabled && (!e.href || new URL(e.href, location.href).origin === location.origin))
        .map((e) => (e.getAttribute('aria-label') || e.innerText || '').trim().replace(/\s+/g, ' ')).filter((n) => n && n.length <= 60)).catch(() => []);
      await g.ctx.close();
      for (const name of [...new Set(names)].slice(0, 8)) {
        const t = { ...session, setup: { name } };
        let kept = 0; const homes = new Set();
        for (const e of gated.slice(0, 2)) { const r = await render(e.route, address(e.route), 'plain', t); if (r.at.split("?")[0] !== gate.split("?")[0] && !r.signIn) { kept++; homes.add(r.at.split(/[?#]/)[0]); } else if (process.env.SM_DEBUG) console.log(`    ${e.route} -> ${r.at}`); await r.ctx.close(); }
        if (process.env.SM_DEBUG) console.log(`  first run? "${name}": ${kept} of ${Math.min(2, gated.length)} deep pages no longer sent to ${gate}`);
        if (kept === Math.min(2, gated.length)) { setup = { name, home: homes.size === 1 ? [...homes][0] : null }; break; }
      }
    }
    console.log(setup ? `first run: "${setup.name}" on ${gate} opens the app` : gate ? `first run: every deep page goes to ${gate}; none of its actions opened the app` : 'first run: not needed');
    return setup;
}
const localApp = !Object.keys(session.forms ?? {}).length && !(session.cookies ?? []).length && !session.choices?.length;
if (!session.setup && localApp) {
  const cached = join(CACHE, appKey + '-setup.json');
  if (existsSync(cached) && !args.includes('--relearn')) session.setup = JSON.parse(readOwn(process.cwd(), cached)).setup ?? null;
  else { session.setup = await learnFirstRun(); keepFile(cached, JSON.stringify({ setup: session.setup })); }
}

// ---- seed: one item of each list, added the user's way (see seed.mjs) ----
// (An app with a first run keeps its data on the device: its item pages, /accounts/:id, show
// nothing until an item is added, and no served answer adds one. Per list page whose item page
// is in the table: the path that adds one is found, taken, the item's id read off the address
// or a link, and what the device then holds kept. The first run is learned again behind it: a
// device with a budget opens on its file list, not the welcome. Learned once.)
if (session.setup && localApp && !args.includes('--no-seed')) {
  const cached = join(CACHE, appKey + '-seed.json');
  if (existsSync(cached) && !args.includes('--relearn')) {
    const c = JSON.parse(readOwn(process.cwd(), cached));
    SEED = c.seed; for (const [k, v] of c.ids ?? []) SEED_IDS.set(k, v); if (c.setup !== undefined) session.setup = c.setup; if (c.cold) START_COLD = true;
  } else {
    const t0 = Date.now(), deadline = t0 + Number(process.env.SM_SEED_MS ?? 20 * 60000);
    const rel = (u) => (HASH ? hashRoute(u) ?? '/' : String(u).slice(origin.length + base.length)).split(/[?#]/)[0] || '/';
    const lists = denom.filter((r) => r !== '/' && !r.includes(':') && denom.some((c) => c.startsWith(r + '/:') && !c.slice(r.length + 2).includes('/'))).slice(0, 8);
    let tried = 0;
    for (const list of lists) {
      if (Date.now() > deadline) break;
      // (Two lists and no item: not an app whose user adds its data here. Portainer's first run
      // is its sign-in; eight lists searched cost it twenty minutes.)
      if (tried++ >= 2 && !SEED_IDS.size) { console.log('  seed: two lists and no item added; not searched further'); break; }
      const items = denom.filter((c) => c.startsWith(list + '/:') && !c.slice(list.length + 2).includes('/'));
      const idOf = async (page) => {
        const hrefs = [page.url(), ...await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.href)).catch(() => [])];
        for (const h of hrefs) { if (!h.startsWith(origin)) continue; const p = rel(h); if (p.startsWith(list + '/')) { const seg = p.slice(list.length + 1); if (seg && !seg.includes('/') && !denom.includes(list + '/' + seg)) return decodeURIComponent(seg); } }
        return null;
      };
      const openList = async () => { const r = await render(list, address(list), 'plain', session); return { page: r.page, close: () => r.ctx.close() }; };
      const path = await addOne(openList, async (p) => !!(await idOf(p)), { deadline, log: (m) => console.log(`  ${list}: ${m}`) });
      if (!path) { console.log(`  ${list}: no way found to add an item`); continue; }
      const o = await openList();
      let item0 = null;
      try {
        await runPath(o.page, path); await o.page.waitForTimeout(1500);
        const id = await idOf(o.page);
        if (id) {
          for (const c of items) SEED_IDS.set(`${c}|${c.slice(list.length + 2).replace(/[?*+]$|\(.*$/, '')}`, id);
          SEED = await dumpDevice(o.page); item0 = items[0];
          console.log(`  ${list}: item ${id} added`);
        }
      } catch (e) { console.log(`  ${list}: adding failed: ${String(e.message).slice(0, 80)}`); } finally { await o.close(); }
      // (The device now holds data: how the app opens may have changed. Actual with a budget
      // opens it itself, and sends whatever it was opened at to /budget once loaded: its item
      // page holds only when opened where it is. Tried in turn, the first that holds the item
      // page stands: no first run, in the app then where it is; a first run learned again.)
      if (SEED && item0) {
        const was = session.setup, item = item0;
        const holds = async () => { const r = await render(item, address(item), 'plain', session); const ok = !r.signIn && onRoute(r.at, address(item)); await r.ctx.close(); return ok; };
        session.setup = null; START_COLD = false;
        let how = (await holds()) && 'no first run';
        if (!how) { START_COLD = true; how = (await holds()) && 'no first run, pages opened where they are'; }
        if (!how) { START_COLD = false; session.setup = await learnFirstRun(); how = session.setup && (await holds()) && `first run "${session.setup.name}"`; }
        if (!how) session.setup = was;
        console.log(`  ${list}: with the item kept the app opens with ${how || `first run "${was?.name}" as before`}`);
      }
    }
    console.log(`seed: ${SEED_IDS.size} item address(es) from ${lists.length} list(s) in ${Math.round((Date.now() - t0) / 1000)} s`);
    keepFile(cached, JSON.stringify({ seed: SEED, ids: [...SEED_IDS], setup: session.setup, cold: START_COLD }));
  }
}

// ---- phase 1: learn the map (every route, recording, until a round learns nothing) ----
// Once per build. The same build again: the map from the cache, no learning.
// A new build: the last build's map to start from, so only what changed is learned
// (a round that learns nothing new ends it).
const t1 = Date.now();
let renders = 0;
const load = (file) => {
  const c = JSON.parse(readOwn(process.cwd(), file));
  for (const [ep, paths] of Object.entries(c.learned)) learned.set(ep, new Map(Object.entries(paths).map(([p, k]) => [p, new Set(k)])));
  for (const [k, v] of Object.entries(c.formats)) FORMATS.set(k, v);
  for (const k of c.lists ?? []) LIST_ROOTS.add(k);
  LIST_ADDED = 0;
  for (const [k, v, absent] of c.gates ?? []) if (!CHOICE.has(k)) { const x = absent ? undefined : v; CHOICE.set(k, x); GATE_SET.set(k, x); }
  if (c.gates?.length) console.log(`map: held past the app's own gate: ${c.gates.map(([k, v, a]) => `${k} = ${a ? '(absent)' : JSON.stringify(v)}`).join(', ')}`);
  return new Set(c.routes ?? []);
};
const save = (file, done) => keepFile(file, JSON.stringify({ app: appUrl, build: BUILD, routes: [...done], formats: Object.fromEntries(FORMATS), lists: [...LIST_ROOTS], gates: [...GATE_SET].map(([k, v]) => [k, v ?? null, v === undefined]), learned: Object.fromEntries([...learned].map(([k, v]) => [k, Object.fromEntries([...v].map(([p, s]) => [p, [...s]]))])) }));
const exact = join(CACHE, `${appKey}-${BUILD}.json`), last = join(CACHE, `${appKey}-latest.json`);
let LEARNED_MORE = false; // (landing learned past an error: the map is saved again)
// (A cached map knows which routes it learned: only routes it hasn't are learned now.
// A new build learns every route again, from the last build's map, so a round ends
// as soon as nothing changed.)
let done = new Set();
if (!args.includes('--relearn') && existsSync(exact)) done = load(exact);
else if (!args.includes('--relearn') && existsSync(last)) { load(last); console.log(`map: new build ${BUILD}; starting from the last build's map (${learned.size} endpoints), learning only what changed`); }
const toLearn = routes.filter((r) => !done.has(r));
const cached = toLearn.length === 0;
if (done.size) console.log(`map: build ${BUILD} learned before for ${done.size} routes (${learned.size} endpoints); ${toLearn.length ? `learning ${toLearn.length} new routes` : 'no learning'}`);
// (A route renders again only if what it asked for changed: a recording value answers from
// what is known of its endpoint, so a route whose endpoints learned nothing renders the same.
// Portainer's 163 routes, each round all of them, spent an hour learning.)
const epSig = (ep) => { const m = learned.get(ep); let n = 0; if (m) for (const s of m.values()) n += s.size; let f = ''; for (const [k, v] of FORMATS) if (k.startsWith(ep + '|')) f += k + '=' + v + ';'; return n + '|' + f; };
const epsOf = (r) => new Set([...r.asked.keys(), ...(r.reads ?? []).map((x) => x.ep)]);
async function learnRecord(all) {
let toLearn = all;
for (let round = 1; !cached && round <= ROUNDS && toLearn.length; round++) {
  const sigs = new Map([...learned.keys()].map((ep) => [ep, epSig(ep)]));
  const logs = await inBatches(toLearn, async (route) => { const r = await render(route, address(route), 'record'); renders++; if (process.env.SM_DEBUG) console.log('  record', route, '->', r.at, [...r.asked.keys()].join(' | '), [...r.errors, ...r.throws.map((t) => 'throw: ' + t.msg), ...(r.caught ?? [])].slice(0, 3).join(' ; ').slice(0, 400), '| screen', String(r.screen ?? '').replace(/\s+/g, ' ').slice(0, 160), '| reads', r.reads?.length ?? 0, '| signIn', r.signIn, '| first throw at', r.throws[0]?.stack ?? ''); await r.ctx.close(); return r; });
  let added = 0;
  for (const r of logs) added += absorb(r.reads); // (in route order: the same map every run)
  for (const r of logs) added += formatFrom(r.throws);
  // (A field the app rejects stops the render at the first one; the next waits for it.
  // One route that threw renders again alone until its throws teach nothing new.)
  const thrower = toLearn.find((rt, i) => logs[i].throws.length);
  for (let k = 0; thrower && k < 40; k++) {
    const r = await render(thrower, address(thrower), 'record'); renders++; await r.ctx.close();
    const more = absorb(r.reads) + formatFrom(r.throws);
    added += more;
    if (!more) break;
  }
  console.log(`learn round ${round}: ${added} new facts, ${learned.size} endpoints (${Math.round((Date.now() - t1) / 1000)} s)${round > 1 ? `, ${toLearn.length} routes rendered` : ''}`);
  if (!added) break;
  const changed = new Set([...learned.keys()].filter((ep) => sigs.get(ep) !== epSig(ep)));
  toLearn = toLearn.filter((rt, i) => [...epsOf(logs[i])].some((ep) => changed.has(ep)) || (logs[i].errors ?? []).some((e) => /^(render failed|stuck)/.test(e)));
}
}
await learnRecord(toLearn);
// (Some calls are made only with real data in hand: Angular's profile asks for its articles
// by the username it was given. Learned bodies are served where the map has them, recording
// values where it doesn't, until no render asks for an endpoint the map doesn't know.)
async function learnWithData() {
let rs = toLearn;
for (let round = 1; !cached && round <= 4 && rs.length; round++) {
  const before = learned.size;
  const sigs = new Map([...learned.keys()].map((ep) => [ep, epSig(ep)]));
  const logs = await inBatches(rs, async (route) => { const r = await render(route, address(route), 'mixed'); renders++; await r.ctx.close(); return r; });
  let added = 0;
  for (const r of logs) added += absorb(r.reads);
  console.log(`learn with data round ${round}: ${added} new facts, ${learned.size - before} new endpoints${round > 1 ? `, ${rs.length} routes rendered` : ''}`);
  if (learned.size === before && !added) break;
  // (Again only the routes whose answers changed: see learnRecord.)
  const changed = new Set([...learned.keys()].filter((ep) => sigs.get(ep) !== epSig(ep)));
  rs = rs.filter((rt, i) => [...epsOf(logs[i])].some((ep) => changed.has(ep)) || (logs[i].errors ?? []).some((e) => /^(render failed|stuck)/.test(e)));
}
}

// (Then real renders: an error that quotes a value the engine served is about the field
// that holds it ("Invalid color: Sample lightAccent"); its format is learned, and the
// routes render again until no error teaches anything new.)
function learnFormats(r) {
  let added = 0; const seen = new Set();
  for (const a of attribute(r.throws, r.asked)) {
    const k = a.at.ep + '|' + a.at.path, cur = FORMATS.get(k);
    const said = /colou?r|#hex|rgb|hsl/i.test(a.msg) ? 'color' : /semver|semantic version/i.test(a.msg) ? 'version' : /date|time/i.test(a.msg) ? 'date' : /\burl\b|uri/i.test(a.msg) ? 'url' : /e-?mail/i.test(a.msg) ? 'email' : /uuid/i.test(a.msg) ? 'uuid' : /json/i.test(a.msg) ? 'json' : null;
    if (seen.has(k) || hasIn(k)) continue; seen.add(k);
    const next = said ?? (cur == null ? ORDER[0] : ORDER[ORDER.indexOf(cur) + 1]);
    if (next && next !== cur) { FORMATS.set(k, next); added++; }
  }
  return added;
}
function attribute(throws, asked) {
  const out = [];
  for (const t of throws) {
    let best = null;
    const short = (s, k) => FORMATS.has(k) && s.length > 0 && s.length < 6 && new RegExp(`(^|[\\s"'(:=])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s"'),.;:])`).test(t.msg);
    for (const [ep, body] of asked) {
      const walk = (v, p) => {
        // (A message that is the value itself, "Error: <value>", is the app passing on what it
        // was told, not finding fault with it: Directus throws its answer's errors[].message.)
        if (typeof v === 'string') { if (v.length >= 6 && t.msg.includes(v) && t.msg.replace(/^\s*(?:\w*Error\s*:\s*)?/, '').trim() !== v.trim() && (!best || v.length > best.len)) best = { at: { ep, path: p }, len: v.length }; else if (!best && short(v, ep + '|' + p)) best = { at: { ep, path: p }, len: 0 }; return; }
        // (A short value, "1.0.0" or 1, is too common to find by itself: it is about a field
        // only while that field's format is on trial, and only quoted as a whole word.
        // Portainer's environment Type stopped at "1.0.0", five letters, never tried as 1.)
        if (typeof v === 'number') { if (!best && short(String(v), ep + '|' + p)) best = { at: { ep, path: p }, len: 0 }; return; }
        if (Array.isArray(v)) { v.forEach((x) => walk(x, p + '[]')); return; }
        if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, p ? p + '.' + k : k);
      };
      walk(body, '');
    }
    if (best) out.push({ msg: t.msg, at: best.at });
  }
  return out;
}
async function checkFormats() {
let total = 0;
// (As many rounds as there are formats to step through, and one more: at six, Portainer's
// environment Type stopped at "1.0.0", short of the number its switch wants.)
let rs = toLearn;
for (let round = 1; !cached && round <= ORDER.length + 1 && rs.length; round++) {
  const sigs = new Map([...learned.keys()].map((ep) => [ep, epSig(ep)]));
  const logs = await inBatches(rs, async (route) => { const r = await render(route, address(route), 'plain'); renders++; await r.ctx.close(); return r; });
  let added = 0;
  for (const r of logs) {
    const given = (cur) => (cur ? SAMPLE[cur] : null);
    const seen = new Set();
    for (const a of attribute(r.throws, r.asked)) {
      const k = a.at.ep + '|' + a.at.path, cur = FORMATS.get(k);
      if (process.env.SM_DEBUG) console.log('  check:', k, cur, '<-', a.msg.slice(0, 200));
      const said = /colou?r|#hex|rgb|hsl/i.test(a.msg) ? 'color' : /semver|semantic version/i.test(a.msg) ? 'version' : /date|time/i.test(a.msg) ? 'date' : /\burl\b|uri/i.test(a.msg) ? 'url' : /e-?mail/i.test(a.msg) ? 'email' : /uuid/i.test(a.msg) ? 'uuid' : /json/i.test(a.msg) ? 'json' : null;
      // (One change per field per render: one bad value often throws twice. The format
      // the error names is kept, never stepped past.)
      if (seen.has(k) || hasIn(k)) continue; seen.add(k);
      const next = said ?? (cur == null ? ORDER[0] : ORDER[ORDER.indexOf(cur) + 1]);
      if (next && next !== cur) { FORMATS.set(k, next); added++; }
    }
    // (A served value a call's address was built from is an address: its format is url.)
    const bases = new Set((r.bases ?? []).filter((b) => b.length >= 6));
    for (const [ep, body] of bases.size ? r.asked : []) {
      const walk = (v, p) => {
        if (typeof v === 'string') { const k = ep + '|' + p; if (bases.has(v) && FORMATS.get(k) !== 'url') { FORMATS.set(k, 'url'); added++; if (process.env.SM_DEBUG) console.log('  base:', k, '<-', v); } return; }
        if (Array.isArray(v)) { v.forEach((x) => walk(x, p + '[]')); return; }
        // (A lookup table's keys are the values it was built for; its map path is the
        // learned key that stands for them, "Sample…".)
        if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
          const q = p ? p + '.' + k : k, L = learned.get(ep);
          walk(x, !L || L.has(q) ? q : [...L.keys()].find((z) => z.startsWith(p ? p + '.Sample' : 'Sample') && !z.slice(p ? p.length + 1 : 0).includes('.')) ?? q);
        }
      };
      walk(body, '');
    }
  }
  console.log(`check round ${round}: ${added} formats learned from real renders`);
  total += added; if (!added) break;
  // (Again only the routes that asked for what changed: see learnRecord.)
  const changed = new Set([...learned.keys()].filter((ep) => sigs.get(ep) !== epSig(ep)));
  rs = rs.filter((rt, i) => [...epsOf(logs[i])].some((ep) => changed.has(ep)) || (logs[i].errors ?? []).some((e) => /^(render failed|stuck)/.test(e)));
}
return total;
}
// (A format learned from a real render can send the page to new calls, Shlink's server url
// made an address: those are learned with data too, then checked, until nothing changes.)
for (let pass = 1; !cached && pass <= 3; pass++) { await learnWithData(); if (!(await checkFormats())) break; }
if (!cached) { for (const r of toLearn) done.add(r); save(exact, done); save(last, done); }

// ---- landing: a decision the data makes, settled by trying ----
// A route that lands somewhere else, signed in, was sent there by a value it read.
// The fields that render read whose type nothing showed (read, never used as text,
// number, list or object) are the candidates: each is tried at its other kinds,
// one at a time, until the route lands on itself. The answer holds for the app (a
// value the app's start reads sends every route away the same way: Vikunja's
// info.version, a number to the code's one typeof check, a string to the app).
const routeKey = (a) => String(a).split(/[?#]/)[0].replace(/\/+$/, '') || '/';
// (An error the app's own code made saying it is broken, "Project response is missing an
// id", is the page's even before it shows: a query library retries first, seconds later.)
const appErrs = (r) => (r.throws ?? []).map((t) => t.msg).filter((m) => shownError(m));
// (The lines of pages that landed: the app's frame. A screen's own line, the one a gate is
// known by, is never one of them: Portainer's sidebar "POWERED BY PORTAINER COMMUNITY" came
// first on its pages and was taken for a gate that stopped every page.)
const IN_HITS = new Map(); // "ep|path" -> Map(value -> pages it kept on their route)
const FRAME_LINES = new Set(), SAME_SCREEN = new Map(), LAST_SIG = new Map();
const landed = (r, at) => {
  // (A hash-routed app's page is the part after its #: Portainer's Kubernetes pages, sent on
  // to #!/home, were taken as landed, the path before the # the same for every page.)
  const ok = !r.signIn && !appErrs(r).length && (HASH ? onRoute(r.at, at) : routeKey(r.at) === routeKey(base + at)) &&!brokenReason({ at: r.at, screen: r.screen, text: String(r.screen).slice(0, 160), textLength: String(r.screen).length, errors: r.errors, alerts: r.alerts });
  // (The same screen on three routes is none of theirs: a gate the app draws in front of every
  // page, as the score judges it. Directus's "No App Access", drawn calmly, passed for landed.)
  if (ok) { const sig = String(r.screen ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (sig.length >= 20) { const seen = SAME_SCREEN.get(sig) ?? new Set(); seen.add(String(at).split('?')[0]); SAME_SCREEN.set(sig, seen); LAST_SIG.set(String(at).split('?')[0], sig);
      // (Its lines, taken from the first two as the app's frame, are the gate's: given back.)
      if (seen.size >= 3) { for (const l of String(r.screen ?? '').split(/\n+/)) FRAME_LINES.delete(l.trim()); return false; } } }
  if (ok) for (const l of String(r.screen ?? '').split(/\n+/)) { const t = l.trim(); if (t.length >= 6) FRAME_LINES.add(t); }
  return ok;
};
// (given: a render already judged broken, the final one that met an error the landing render missed.)
// (sess: a signed-out user's session, {forms: {}}: a sign-in page is theirs, its form the
// page sought, Mealie's /login sent on to its provider by an oidcRedirect flag.)
// (Landing is bounded: LANDING_RENDERS renders per route and pass (WRKR_LANDING_RENDERS, 40). A
// route that does not land within them is kept as it renders, named in the score, and its
// failure kept with the map, so a later run does not spend them again.)
class LandingSpent extends Error {}
// (The fewest of a working set that still work: halved while one half does; where both halves are
// needed, each half shrunk with the other held. One left out at a time cost Shlink's visits a
// render per field, 242 of them, and the route its landing. Short of renders, the set as it
// stands is kept: it works.)
async function shrinkSet(set, ok, route) {
  const left = () => landingCap - (LANDING_SPENT.get(route) ?? 0);
  const go = async (s, held) => {
    if (s.length <= 1 || left() < 3) return s;
    const a = s.slice(0, s.length >> 1), b = s.slice(s.length >> 1);
    if (await ok([...held, ...a])) return go(a, held);
    if (left() < 3) return s;
    if (await ok([...held, ...b])) return go(b, held);
    const a2 = await go(a, [...held, ...b]);
    return [...a2, ...await go(b, [...held, ...a2])];
  };
  return go(set, []);
}
const LANDING_RENDERS = Number(process.env.WRKR_LANDING_RENDERS ?? 40);
// (Breadth first: every route gets a first few renders (WRKR_LANDING_FIRST, 12), and only those
// that ran out of them get the whole budget after, while time is left. Taken in order with forty
// each, Directus's first hard pages, /tfa-setup, /shared/:id and /license-recovery, spent the
// landing's 45 minutes and its /content and /files pages were never tried.)
const FIRST_RENDERS = Math.min(LANDING_RENDERS, Number(process.env.WRKR_LANDING_FIRST ?? 12));
let landingCap = LANDING_RENDERS;
const SPENT_OUT = new Set(); // (routes that ran out of renders, not of things to try)
// (Counted per route: routes land in parallel, and the run's own render count is shared.)
const LANDING_SPENT = new Map();
// (The phase's budget holds render by render, not only as a route starts: a Directus route
// takes forty renders, thirteen minutes, and the phase ran past its 45 into the watchdog.)
const landRender = (route, ...a) => { const n = LANDING_SPENT.get(route) ?? 0; if (n >= landingCap || (LANDING_T0 && Date.now() - LANDING_T0 > LANDING_MS)) throw new LandingSpent(); LANDING_SPENT.set(route, n + 1); return render(route, ...a); };
async function settleLanding(route, known, given, sess, carry, depth = 0, passed = []) {
  if (depth > 0) return settleLandingIn(route, known, given, sess, carry, depth, passed);
  // (The landing phase as a whole is bounded too (WRKR_LANDING_MINUTES, 45): past it, routes
  // left are taken as they render. A run stopped from outside in its landing wrote nothing at
  // all: Portainer's 163 routes, each settled in turn, met the 90-minute watchdog.)
  if (LANDING_T0 && Date.now() - LANDING_T0 > LANDING_MS) { if (!LANDING_LATE++) console.log(`landing: ${LANDING_MS / 60000} minutes spent; the routes left try only what landed others`); return reuseLanded(route, sess); }
  LANDING_SPENT.set(route, 0);
  try { return await settleLandingIn(route, known, given, sess, carry, depth, passed); }
  catch (e) { if (!(e instanceof LandingSpent)) throw e; if (!(LANDING_T0 && Date.now() - LANDING_T0 > LANDING_MS)) SPENT_OUT.add(route); console.log(`landing: ${route} not landed within ${landingCap} renders`); return false; }
  finally { LANDING_SPENT.delete(route); }
}
// (Past the landing's budget a route is not searched, but what landed other routes costs a render a
// set: the sets most routes landed with, three at most. Portainer's budget ran out halfway through
// its Kubernetes pages, and every one after went home, where Type 6 and its namespaces as a list,
// found on the first, would have kept them.)
const LANDED_SETS = [];
const mostUsed = (sets, n) => mostUsedSets(sets, n, ROUTE_CHOICE.values());
const keepLanded = (set) => { if (set?.size && !LANDED_SETS.some((k) => JSON.stringify([...k]) === JSON.stringify([...set]))) LANDED_SETS.push(new Map(set)); };
async function reuseLanded(route, sess) {
  const was = ROUTE_CHOICE.get(route), at = address(route);
  const ranked = mostUsed(LANDED_SETS.filter((s) => ![...s.keys()].some((k) => k.startsWith('param:'))), 3);
  for (const set of ranked) {
    ROUTE_CHOICE.set(route, new Map(set));
    const r = await render(route, at, 'plain', sess); renders++;
    const ok = landed(sess ? { ...r, signIn: false } : r, at); await r.ctx.close();
    if (ok) { console.log(`landing: ${route} lands with another route's answer ${[...set].map(([k, v]) => `${k} = ${v === undefined ? '(absent)' : JSON.stringify(v)}`).join(', ')} (past the budget)`); return true; }
  }
  if (was) ROUTE_CHOICE.set(route, was); else ROUTE_CHOICE.delete(route);
  return false;
}
async function settleLandingIn(route, known, given, sess, carry, depth = 0, passed = []) {
  const landedHere = (x, a) => landed(sess ? { ...x, signIn: false } : x, a);
  let at = address(route);
  let r = given ?? await landRender(route, at, 'plain', sess); if (!given) renders++;
  const ok0 = landedHere(r, at); const asked = [...r.asked.keys()]; if (!given) await r.ctx.close();
  if (process.env.SM_DEBUG && !ok0) console.log('  not landed', route, '->', r.at, `(${r.ms} ms, ${r.inflight} loading)`, '| alerts', JSON.stringify(r.alerts ?? []).slice(0, 300), '|', [...r.errors, ...appErrs(r), ...(r.caught ?? [])].slice(0, 3).join(' ; ').slice(0, 300), '|', brokenReason({ at: r.at, screen: r.screen, text: String(r.screen).slice(0, 160), textLength: String(r.screen).length, errors: r.errors, alerts: r.alerts }), '|', String(r.screen).replace(/\s+/g, ' ').slice(0, Number(process.env.SM_TEXT ?? 200)), ...[...String(r.screen).replace(/\s+/g, ' ').matchAll(/.{0,120}\b(?:NaN|undefined|Invalid Date|\[object Object\])\b.{0,40}/g)].slice(0, 3).map((m) => `\n    wrong kind: ${m[0]}`));
  if (ok0 || r.signIn || CATCH_ALL.test(route)) return ok0;
  // (After an app's first run, a page that goes cleanly to where the first run opened the app is
  // the app's own start, not a page that failed: Actual's / and /config-server go on to /budget
  // once a budget exists, and forty renders each were spent repairing nothing.)
  { const home = (sess ?? session)?.setup?.home;
    if (home && r.at.split(/[?#]/)[0] === home && routeKey(home) !== routeKey(base + at) && ![...r.errors, ...appErrs(r), ...(r.caught ?? [])].length && !brokenReason({ at: r.at, screen: r.screen, text: String(r.screen).slice(0, 160), textLength: String(r.screen).length, errors: r.errors, alerts: r.alerts })) {
      console.log(`landing: ${route} goes on to ${home}, where the app's first run opened it`); return false; } }
  // (First what it reads with this data in hand, a field the map doesn't hold yet (Shlink's
  // visits page reads its short URL's dateCreated, learned only on the list): learned with
  // data, and the route rendered again before anything is flipped.)
  if (!given) {
    const rm = await landRender(route, at, 'mixed', sess); renders++; const n = absorb(rm.reads); await rm.ctx.close();
    if (process.env.SM_DEBUG) console.log('  landing mixed', route, 'asked', asked.join(' , '), '| mixed asked', [...rm.asked.keys()].join(' , '), '| reads', rm.reads?.length ?? Object.keys(rm.reads ?? {}).length, '| learned', n, '| throws', JSON.stringify((rm.throws ?? []).slice(0, 4)).slice(0, 600), '| errors', [...rm.errors, ...(rm.caught ?? [])].slice(0, 3).join(' ; ').slice(0, 300), '| at', rm.at);
    if (n) {
      LEARNED_MORE = true; if (process.env.SM_DEBUG) console.log(`  landing learned ${n} facts on ${route}`);
      r = await landRender(route, at, 'plain', sess); renders++; const ok1 = landedHere(r, at); await r.ctx.close();
      if (ok1) { console.log(`landing: ${route} lands once what it reads is learned`); return true; }
    }
  }
  // (An error that quotes a value the engine served is about the field that holds it: its format
  // is stepped, as the learning's checks do, and the route rendered again. A page those checks
  // never reached past an earlier failure meets it only here: Portainer's Kubernetes application
  // threw "Can't interpret Sample memory 169", a quantity it parses.)
  for (let k = 0; k < ORDER.length && learnFormats(r); k++) {
    LEARNED_MORE = true;
    r = await landRender(route, at, 'plain', sess); renders++; const okF = landedHere(r, at); await r.ctx.close();
    if (okF) { console.log(`landing: ${route} lands once a value it rejected takes the format it asks for`); return true; }
  }
  // (A route's choices are its own: what lands one route can break another, Mealie's
  // canOrganize absent for one page took ten group-data pages down with it.)
  const rc = new Map(carry ?? []); ROUTE_CHOICE.set(route, rc);
  const tryRender = async () => { const r2 = await landRender(route, at, 'plain', sess); renders++; const ok = landedHere(r2, at); await r2.ctx.close(); if (process.env.SM_DEBUG === '2') console.log('    try', route, rc.size, 'choices ->', r2.at, ok ? 'LANDED' : brokenReason({ at: r2.at, screen: r2.screen, errors: r2.errors, alerts: r2.alerts }), '|', [...r2.errors, ...(r2.caught ?? [])].slice(0, 2).join(' ; ').slice(0, 200), '|', String(r2.screen).replace(/\s+/g, ' ').slice(0, 120)); return ok; };
  // (A parameter the code looked up among its own keys, hasOwnProperty(migrators, service):
  // a value outside them is turned away. Each key it holds is tried, the first that lands kept.)
  // (Not a word of the language, true or null: an object's own key of that name is a flag the
  // code checks, never an address part. Portainer's /:endpointId took "true" and went home.)
  for (const { name, keys } of r.pkeys ?? []) {
    for (const k of keys.filter((x) => !/^(true|false|null|undefined|NaN)$/.test(String(x))).slice(0, 4)) {
      rc.set(`param:${name}`, k); at = address(route);
      if (await tryRender()) { console.log(`landing: ${route} lands with :${name} = ${k} (a key its code looks it up among)`); return true; }
    }
    rc.delete(`param:${name}`); at = address(route);
  }
  // (What landed another route first: one guard keeps many routes.)
  // (The sets most routes landed with, four at most: one render each, and Directus's every route
  // tried every set before it, twenty renders of its forty spent before its own search began.)
  for (const set of mostUsed(known, 4)) { for (const [k, v] of set) rc.set(k, v); if (await tryRender()) { console.log(`landing: ${route} lands with another route's answer ${[...set].map(([k, v]) => `${k} = ${v === undefined ? '(absent)' : JSON.stringify(v)}`).join(', ')}`); return true; } rc.clear(); }
  // (A page sent elsewhere on a wide screen may be a phone's page: Actual's /payees/:id is
  // WideNotSupported, sent on to /settings/payees. Tried at a phone's width, kept if it lands.)
  if (!onRoute(r.at, at) && !r.signIn) {
    rc.set('viewport:narrow', true);
    if (await tryRender()) { console.log(`landing: ${route} lands at a phone's width`); return true; }
    rc.delete('viewport:narrow');
  }
  // (A page of one item sent elsewhere: no item had that id. Where it was sent is often the list
  // of them: each of its rows is clicked in turn, and one that opens this route gives its id.
  // Actual's /payees/:id, at a phone's width, falls back to its payee list.)
  if (!onRoute(r.at, at) && !r.signIn && /(?:^|\/):\w/.test(route)) {
    const segs = route.split('/');
    const relOf = (u) => (HASH ? hashRoute(u) ?? '/' : String(u).slice(origin.length + base.length)).split(/[?#]/)[0] || '/';
    const fits = (u) => { const a = relOf(u).replace(/\/+$/, '').split('/'); if (a.length !== segs.length) return null; const out = {}; for (let i = 0; i < segs.length; i++) { const m = segs[i].match(/^:(\w+)/); if (m) { if (!a[i]) return null; out[m[1]] = decodeURIComponent(a[i]); } else if (segs[i] !== a[i]) return null; } return out; };
    for (const narrow of rc.has('viewport:narrow') ? [true] : [false, true]) {
      if (narrow) rc.set('viewport:narrow', true);
      let found = null;
      const r2 = await landRender(route, at, 'plain', sess); renders++;
      try {
        const hrefs = await r2.page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.href)).catch(() => []);
        for (const h of hrefs) if (h.startsWith(origin) && (found = fits(h))) break;
        if (!found) {
          const back = r2.page.url();
          const rows = r2.page.locator('main [role=button], main button, main li, main tr, [role=row], [role=listitem], [data-testid*=row]');
          const n = Math.min(await rows.count().catch(() => 0), 15);
          for (let i = 0; i < n && !found; i++) {
            const row = rows.nth(i);
            if (!(await row.isVisible().catch(() => false))) continue;
            await row.click({ timeout: 1500 }).catch(() => {});
            await r2.page.waitForTimeout(600);
            found = fits(r2.page.url());
            if (!found && r2.page.url() !== back) await r2.page.goto(back).catch(() => {});
          }
        }
      } finally { await r2.ctx.close(); }
      if (found) {
        for (const [k, v] of Object.entries(found)) rc.set(`param:${k}`, v);
        at = address(route);
        if (await tryRender()) { console.log(`landing: ${route} lands with ${Object.entries(found).map(([k, v]) => `:${k} = ${v}`).join(', ')}, an item of the list it was sent to${narrow ? ", at a phone's width" : ''}`); return true; }
        for (const k of Object.keys(found)) rc.delete(`param:${k}`);
        at = address(route);
      }
      if (narrow && !found) rc.delete('viewport:narrow');
    }
  }
  // (A field the code looks up in its own constants, more than one list of them: each page checks
  // its own. Portainer's Docker pages take Type in [1, 2, 4], its Kubernetes pages in [5, 6, 7];
  // each value it holds is tried, the first that lands kept for the route.)
  // (One that keeps the page on its route, broken further in, is kept, and what broke it repaired
  // next: Portainer's Kubernetes pages, Type 5, met "e.map is not a function".)
  // (Only for a page sent elsewhere: a page that stays and shows a gate is not turned away by a
  // value. Directus, its language made fa-IR, drew its "No App Access" screen in Persian, and
  // sixty-one pages passed for landed.)
  inVals: for (const ep of onRoute(r.at, at) ? [] : asked) for (const [p, kinds] of learned.get(ep) ?? []) {
    if (p.includes('[') || rc.has(`${ep}|${p}`)) continue;
    const vals = inValues(kinds, comparedValues(p.split('.').pop()));
    if (vals.length < 2) continue;
    // (What kept another page on its route first: Type 6 for one Kubernetes page is Type 6 for the
    // next, not seven renders each against the landing's budget.)
    const hit = IN_HITS.get(`${ep}|${p}`);
    for (const v of [...vals.slice(1, 8)].sort((a, b) => (hit?.get(b) ?? 0) - (hit?.get(a) ?? 0))) {
      rc.set(`${ep}|${p}`, v);
      const r2 = await landRender(route, at, 'plain', sess); renders++; await r2.ctx.close();
      const note = () => { const m = IN_HITS.get(`${ep}|${p}`) ?? new Map(); m.set(v, (m.get(v) ?? 0) + 1); IN_HITS.set(`${ep}|${p}`, m); };
      if (landedHere(r2, at)) { note(); console.log(`landing: ${route} lands with ${ep}|${p} = ${JSON.stringify(v)} (a value its code looks it up among)`); return true; }
      if (onRoute(r2.at, at) && !r2.signIn && onRoute(r.at, at) === false) { note(); console.log(`landing: ${route} stays on its page with ${ep}|${p} = ${JSON.stringify(v)} (a value its code looks it up among); repaired further`); r = r2; for (const k of r2.asked.keys()) if (!asked.includes(k)) asked.push(k); break inVals; }
    }
    rc.delete(`${ep}|${p}`);
  }
  // (A value of the wrong kind names the kind it needed: "x.map is not a function" wants
  // a list, ".trim" or ".localeCompare" text. Every served value not of that kind is a
  // suspect; all are flipped, and halved while the error stays gone, down to the one.)
  const errsNow = async () => { const r2 = await landRender(route, at, 'plain', sess); renders++; // (An app that catches the error shows it: an alert, a toast, the screen.)
    const out = { ok: landedHere(r2, at), at: r2.at, signIn: r2.signIn, errs: [...r2.errors, ...appErrs(r2), ...(r2.caught ?? []), ...(r2.alerts ?? []).map(String), r2.screen], screen: r2.screen, fails: [...r2.errors, ...appErrs(r2), ...(r2.caught ?? [])].map((e) => String(e).slice(0, 120)) }; await r2.ctx.close(); return out; };
  // (Every object in the answers as built, list items by their first item, with its path.)
  const objectsIn = (eps) => {
    const out = [];
    const visit = (ep, v, p, d) => {
      if (d > 6 || !v || typeof v !== 'object') return;
      if (Array.isArray(v)) { if (v.length) visit(ep, v[0], `${p}[]`, d + 1); return; }
      out.push([ep, p, v]);
      for (const [k, x] of Object.entries(v)) visit(ep, x, p ? `${p}.${k}` : k, d + 1);
    };
    for (const ep of eps) visit(ep, build(ep, { __rc: rc }), '', 0);
    return out;
  };
  let ke = kindErr([...r.errors, ...appErrs(r), ...(r.caught ?? []), ...(r.alerts ?? []).map(String), r.screen], r.screen);
  const learnedPast = new Set();
  for (let round = 0; ke && round < 8; round++) {
    const sus = [], objSus = [];
    const walk = (ep, v, p) => {
      // (Text is a single value: a list or an object holding the culprit is not it, unless the
      // code once read that very value as text, a member's name it sorts by: then it may be.)
      const readAsText = learned.get(ep)?.get(p)?.has('string');
      // (A route param named viewId is a view's id: views[].id, view.id.)
      const named = (q) => { const sg = q.split(/[.[\]]/).filter(Boolean), last = sg.pop(), parent = sg.pop() ?? ''; return last === ke.name || (/Id$/.test(ke.name) && last === 'id' && parent.toLowerCase().startsWith(ke.name.slice(0, -2).toLowerCase())); };
      // (An object holding just the keys React named is the value it could not print.)
      const keyed = ke.keys && v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === ke.keys.length && ke.keys.every((k) => k in v);
      const fits = keyed ? false : ke.want === 'one' ? !(Array.isArray(v) && named(p)) :ke.want === 'text' && v && typeof v === 'object' ? !readAsText :ke.want === 'list' ? Array.isArray(v) : ke.want === 'date' ? typeof v !== 'string' || !/^Sample /.test(v) : ke.want === 'number' ? typeof v !== 'string' || !/^Sample /.test(v) || readAsText || FORMATS.has(`${ep}|${p}`) : typeof v === 'string';
      // (An object whose fields the code reads is no list: Portainer's /api/settings/public served
      // as [] hid the Zod error by hanging the app, and its true culprit, /api/endpoints built as
      // text, was never reached.)
      const objRead = ke.want === 'list' && v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length && learned.get(ep)?.get(p)?.has('object');
      if (objRead && !rc.has(`${ep}|${p}`)) objSus.push([`${ep}|${p}`, []]);
      if ((p || ke.want === 'list') && !fits && !objRead && !(ke.keys && !keyed) && !rc.has(`${ep}|${p}`)) sus.push([`${ep}|${p}`, ke.want === 'one' || ke.want === 'number' ? 1 : ke.want === 'list' ? [] : ke.want === 'date' ? new Date(Date.UTC(2026, 0, 15, 10)).toISOString() : `Sample ${p.split(/[.[\]]/).filter(Boolean).pop() || 'text'}`]);
      if (Array.isArray(v)) { if (v.length) walk(ep, v[0], `${p}[]`); } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(ep, x, p ? `${p}.${k}` : k);
    };
    // (An answer "missing an id" names the field it lacks: each answer without it is a
    // suspect, given it as the code types it.)
    if (ke.want === 'field') {
      const t = TYPES.get(ke.name) ?? new Set();
      const v = t.has('number') || /^id$|Id$/.test(ke.name) ? 1 : t.has('boolean') ? true : t.has('list') ? [] : `Sample ${ke.name}`;
      for (const ep of asked) { const b = build(ep, { __rc: rc }); if (b && typeof b === 'object' && !Array.isArray(b) && !(ke.name in b) && !rc.has(`${ep}|${ke.name}`)) sus.push([`${ep}|${ke.name}`, v]); }
    } else if (ke.want === 'holder') {
      // (Each object the page took whole, the barest first, given each member the code says
      // holds the field, with the siblings it lists, each as the code types it.)
      const typed = (k) => { const t = TYPES.get(k) ?? new Set(); return t.has('number') || /^id$|Id$/.test(k) ? 1 : t.has('boolean') ? true : t.has('list') ? [] : t.has('string') ? `Sample ${k}` : 1; };
      const holders = holderFacts(chunks, ke.name);
      // (List items too: Shlink's tag stats hold visitsSummary on each tags.data[] item.)
      const objs = objectsIn(asked);
      const kidsOf = (ep, p) => [...(learned.get(ep)?.keys() ?? [])].filter((q) => q.startsWith(p ? `${p}.` : '')).length;
      objs.sort((a, b) => kidsOf(a[0], a[1]) - kidsOf(b[0], b[1]));
      // (A text or list method read off nothing: the field the caller passed, named in its code.)
      if (TEXT_M.test(ke.name) || LIST_M.test(ke.name)) {
        const st = [...STACKS].find(([m]) => m.includes(ke.msg))?.[1];
        const names = st ? await callerFields(st) : [];
        if (process.env.SM_DEBUG) console.log('  caller names', ke.name, names.join(', '));
        // (What the API answered before what the app stored, as for dates.)
        for (const [ep, p, v] of [...objs].sort((a, b) => a[0].startsWith('storage:') - b[0].startsWith('storage:')).slice(0, 16)) for (const n of names) {
          const q = p ? `${p}.${n}` : n;
          if (!(n in v) && !rc.has(`${ep}|${q}`)) sus.push([`${ep}|${q}`, TEXT_M.test(ke.name) || TYPES.get(n)?.has('string') ? `Sample ${n}` : []]);
        }
      }
      for (const [ep, p, v] of objs.slice(0, 16)) for (const h of holders) {
        const q = p ? `${p}.${h.parent}` : h.parent;
        if (h.parent in v || rc.has(`${ep}|${q}`)) continue;
        sus.push([`${ep}|${q}`, Object.fromEntries(h.keys.map((k) => [k, typed(k)]))]);
      }
    } else for (const ep of asked) walk(ep, build(ep, { __rc: rc }), '');
    // (A date the data doesn't hold at all: read off a copy, it was never recorded, so no served
    // value is wrong. Each object is given the date-named fields the code reads and it lacks;
    // the render decides which.)
    if (ke.want === 'date' && !ke.screen) {
      const iso = new Date(Date.UTC(2026, 0, 15, 10)).toISOString();
      const names = dateNames();
      // (What the API answered before what the app stored: Shlink's short URL lacked dateCreated,
      // and its stored settings had used up the room.)
      const objs = objectsIn(asked).sort((a, b) => a[0].startsWith('storage:') - b[0].startsWith('storage:')).slice(0, 16);
      let room = 240;
      for (const [ep, p, v] of objs) for (const n of names) {
        const q = p ? `${p}.${n}` : n;
        if (!(n in v) && !rc.has(`${ep}|${q}`) && room-- > 0) sus.push([`${ep}|${q}`, iso]);
      }
    }
    // (Gone, and nothing new broken in its place: a filter's id made text stopped one .trim
    // and failed the check that it is a number.)
    const before = new Set([...r.errors, ...appErrs(r), ...(r.caught ?? [])].map((e) => String(e).slice(0, 120)));
    let further = null, furtherErr = '';
    const gone = async (set) => { for (const [k, v] of set) rc.set(k, v); const o = await errsNow(); for (const [k] of set) rc.delete(k); const fixed = ke.screen ? !String(o.screen).includes(ke.msg) : !o.errs.some((e) => e.includes(ke.msg)); const nu = o.fails.filter((e) => !before.has(e) && !e.includes(ke.msg)); if (process.env.SM_DEBUG) console.log('  gone?', set.length, fixed, nu.slice(0, 3).join(' ; ').slice(0, 300), set.length < 8 ? set.map(([k]) => k).join(',') : ''); if (fixed && nu.length && !further) { further = set; furtherErr = nu[0]; }
      // (Gone because the page went elsewhere is not gone: Portainer's Zod error went away with
      // /users/me served as a list, its user lost and the page sent to sign in.)
      const left = (o.signIn && !r.signIn) || (routeKey(o.at) !== routeKey(r.at) && !onRoute(o.at, at));
      if (fixed && left && process.env.SM_DEBUG) console.log('    gone only by leaving:', r.at, '->', o.at);
      // (Nor because the app stopped before it: Portainer's Zod error went away with
      // /api/settings/public served as a list, and every Docker page hung at "Loading Portainer...".)
      const why = brokenReason({ at: o.at, screen: o.screen, text: String(o.screen).slice(0, 160), textLength: String(o.screen).length, errors: [], alerts: [] });
      const stalled = /^(?:blank|still loading|a loading shell)/.test(why ?? '');
      if (fixed && stalled && process.env.SM_DEBUG) console.log('    gone only by stalling:', why);
      return fixed && !nu.length && !left && !stalled; };
    if (process.env.SM_DEBUG) console.log('  kind', route, ke.want, ke.msg, sus.length, 'suspects', sus.slice(0, 12).map(([k]) => k).join(' , '), '| dateish', sus.filter(([k]) => /valid|date/i.test(k)).map(([k]) => k).join(' , '));
    // (The weakest first: a field only ever read, never used as anything, is the likeliest to
    // be served the wrong kind. Flipping all ninety at once breaks other pages' worth.)
    const weakest = sus.filter(([k]) => { const i = k.indexOf('|'); const kinds = learned.get(k.slice(0, i))?.get(k.slice(i + 1)); return !kinds || [...kinds].every((x) => x === 'read'); });
    // (For a date, the likeliest first: fields the code reads as dates or names like one
    // (validSince, expiresOn), then what the API answered; all at once last. Every Sample value
    // made a date at once also broke Shlink's stored server record, "something new broken",
    // and its visits pages kept "Sample validSince".)
    const leaf = (k) => k.slice(k.indexOf('|') + 1).split(/[.[\]]/).filter(Boolean).pop() ?? '';
    const DATEISH = /date|time|day|since|until|expir|valid|start|end|from$|^to$|created|updated|modified|deleted|published|born|birth|At$|On$|_at$|_on$/i;
    // (For a list, those named where it threw first, an object read for fields among them: the code
    // that maps it says it is a list. Portainer's namespaces, read by name elsewhere, mapped here.)
    let named = [];
    if (ke.want === 'list') { const st = [...STACKS].find(([m]) => m.includes(ke.msg))?.[1]; const names = st ? await nearFields(st) : [];
      const segs = (k) => k.replace(/^(?:GET|POST|PUT|PATCH|DELETE) /, '').split(/[|/.[\]]/).filter(Boolean);
      // (A whole answer whose address ends in the name first: GET /api/kubernetes/:n/namespaces.)
      const whole = [...sus, ...objSus].filter(([k]) => k.endsWith('|') && !k.startsWith('storage:') && names.includes(k.slice(0, -1).split('/').pop()));
      // (Else a field of that name; never a word of an address: Portainer's .../kubernetes/healthz
      // was made a list for a "kubernetes" read near the throw.)
      named = whole.length ? whole : [...sus, ...objSus].filter(([k]) => !k.startsWith('storage:') && names.includes(segs(k.slice(k.indexOf('|'))).pop()));
      if (process.env.SM_DEBUG) console.log('  near names', names.join(','), '->', named.map(([k]) => k).join(' , ')); }
    const tiers = ke.want === 'date'
      ? [sus.filter(([k]) => DATEISH.test(leaf(k)) || TYPES.get(leaf(k))?.has('date')), sus.filter(([k]) => !k.startsWith('storage:'))]
      : named.length ? [named] : [];
    let s;
    // (What cleared the same error on another page first, as found there: Portainer's every page
    // met '["system","nodes"] data is undefined' and each found data.nodes again.)
    const prior = KIND_SETS.get(ke.msg), reused = prior && await gone(prior);
    if (reused) s = prior;
    for (const t of tiers) if (!s && t.length && (t.length < sus.length || t === named) && await gone(t)) s = t;
    if (s) { /* found in a tier, or before */ }
    else if (weakest.length && weakest.length < sus.length && await gone(weakest)) s = weakest;
    else if (sus.length && await gone(sus)) s = sus;
    // (Gone, and the page went on to break further in: code it never reached, so never learned.
    // Learned past it once, with that repair held, the set is judged again. Shlink's visits,
    // their dates made right, went on to Bowser's ua.search on a userAgent served {}.)
    else if (further && !learnedPast.has(furtherErr) && learnedPast.size < 4) {
      learnedPast.add(furtherErr);
      // (The fewest that clear this error, new ones or not, held; learned past; and the error
      // the page now stops at is the one repaired next. Shlink's overview, its dates right,
      // went on to a short URL's shortCode it had never read. Nothing changed: let go.)
      const clears = async (set) => { for (const [k, v] of set) rc.set(k, v); const o = await errsNow(); for (const [k] of set) rc.delete(k); return ke.screen ? !String(o.screen).includes(ke.msg) : !o.errs.some((e) => e.includes(ke.msg)); };
      const held = await shrinkSet(further, clears, route);
      for (const [k, v] of held) rc.set(k, v);
      { const rm = await landRender(route, at, 'mixed', sess); renders++; const n = absorb(rm.reads); await rm.ctx.close(); if (n) LEARNED_MORE = true; if (process.env.SM_DEBUG) console.log(`  learned ${n} facts past the error on ${route}, holding ${held.map(([k]) => k).join(', ').slice(0, 300)}`); }
      const o = await errsNow();
      if (o.ok) { console.log(`landing: ${route} needs ${ke.want} at ${held.map(([k]) => k).join(', ')} (${ke.msg})`); return true; }
      const next = kindErr(o.errs, o.screen);
      if (!next || next.msg === ke.msg) { for (const [k] of held) rc.delete(k); continue; }
      console.log(`landing: ${route} needs ${ke.want} at ${held.map(([k]) => k).join(', ')} (${ke.msg}), then ${next.msg}`);
      ke = next;
      continue;
    }
    else break;
    if (!reused) { s = await shrinkSet(s, gone, route); KIND_SETS.set(ke.msg, s); }
    for (const [k, v] of s) rc.set(k, v);
    console.log(`landing: ${route} needs ${ke.want} at ${s.map(([k]) => k).join(', ')} (${ke.msg})`);
    // (Past the error, the page goes on to code it never reached: what it reads there is learned,
    // with data, before the next render. Shlink's overview, its dates fixed, read shortCode.)
    { const rm = await landRender(route, at, 'mixed', sess); renders++; const n = absorb(rm.reads); await rm.ctx.close(); if (n) { LEARNED_MORE = true; if (process.env.SM_DEBUG) console.log(`  landing learned ${n} facts past the error on ${route}`); } }
    const o = await errsNow();
    if (o.ok) return true;
    ke = kindErr(o.errs, o.screen);
  }
  const fixed = new Map(rc);
  const cands = [];
  for (const ep of asked) for (const [p, kinds] of learned.get(ep) ?? []) {
    if (p.includes('[') || CHOICE.has(`${ep}|${p}`) || rc.has(`${ep}|${p}`) || [...kinds].some((k) => k !== 'read')) continue;
    if ([...(learned.get(ep)?.keys() ?? [])].some((q) => q.startsWith(p + '.'))) continue;
    cands.push([ep, p]);
  }
  // (A screen the page chose to show, "No App Access", is a branch of its code: the fields
  // tested where that screen is drawn are what it turned on. Where the answer was spread into
  // another object, {...user, ...globals}, they were read off the copy, never off the answer:
  // each is tried on each object the page took whole, fields unknown.)
  const screenGroups = [];
  if (String(r.screen ?? '').trim()) {
    const names = screenFields(chunks, r.screen).filter((f) => !ABSENT.has(f) && !FALSY.has(f)).slice(0, 12);
    const objs = [];
    // (Taken whole and nothing read off it, the likeliest copy; then the others taken whole.)
    const bare = (ep, p) => ![...(learned.get(ep)?.keys() ?? [])].some((q) => q.startsWith(p ? `${p}.` : ''));
    // (Not one it walks as a sequence: that one is a list or its text, never a record.)
    for (const ep of asked) for (const [p, kinds] of learned.get(ep) ?? []) if (!p.includes('[') && kinds.has('object') && !kinds.has('seq')) objs.push([ep, p]);
    objs.sort((a, b) => bare(...b) - bare(...a));
    if (process.env.SM_DEBUG) console.log('  screen names', route, names.join(','), '| objects', objs.slice(0, 6).map(([e, p]) => `${e} ${p}`).join(' , '));
    for (const [ep, p] of objs.slice(0, 6)) {
      const g = [];
      for (const f of names) { const q = p ? `${p}.${f}` : f; if (!learned.get(ep)?.has(q) && !CHOICE.has(`${ep}|${q}`) && !rc.has(`${ep}|${q}`)) g.push([`${ep}|${q}`, true]); }
      if (g.length) screenGroups.push(g);
    }
  }
  if (process.env.SM_DEBUG) console.log('  landing candidates for', route, cands.map(([e, p]) => e + ' ' + p).join(' , ').slice(0, 900));
  const curOf = (ep, p) => p.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), build(ep, {}));
  // (Every uncertain field flipped at once, three ways; if the route lands, halves are kept
  // while one still lands, then each left out in turn: what's left is what it needs. A
  // render is seconds; a field at a time was minutes a route.)
  const only = async (s) => { rc.clear(); for (const [k, v] of fixed) rc.set(k, v); for (const [k, v] of s) rc.set(k, v); return tryRender(); };
  // (The screen's own fields first: the fewest that take the page past that screen are kept,
  // whether or not it lands yet. Past "No App Access" Directus goes on to load its content,
  // and what that needs is the next step's.)
  const sline = String(r.screen ?? '').split(/\n+/).map((l) => l.trim()).find((l) => l.length >= 6 && !FRAME_LINES.has(l)) ?? '';
  if (process.env.SM_DEBUG && screenGroups.length) console.log('  landing screen fields for', route, screenGroups.map((g) => g.map(([k]) => k).join(' ')).join(' ; ').slice(0, 600));
  // (What took another page past the same screen first, as found there: Directus's every page
  // stops at "No App Access", and each spent its own renders finding app_access again.)
  const reuse = PAST_SETS.get(sline);
  for (const g of reuse ? [reuse, ...screenGroups] : screenGroups) {
    if (!sline) break;
    let landedPast = false;
    const past = async (s) => { rc.clear(); for (const [k, v] of fixed) rc.set(k, v); for (const [k, v] of s) rc.set(k, v); const r2 = await landRender(route, at, 'plain', sess); renders++; const ok = landedHere(r2, at); const gone = !String(r2.screen).includes(sline) && !r2.signIn && !(passed ?? []).some((x) => String(r2.screen).includes(x)); await r2.ctx.close(); if (ok) landedPast = true; return gone; };
    if (!(await past(g))) continue;
    let s = g;
    if (g !== reuse) { s = await shrinkSet(s, past, route); PAST_SETS.set(sline, s); }
    for (const [k, v] of s) fixed.set(k, v);
    landedPast = false; await past([]);
    console.log(`landing: ${route} gets past "${sline.slice(0, 60)}" with ${s.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')}`);
    // (The same screen, passed the same way on three pages, is the app's own gate, not a
    // page's: held for the whole session, and the map learned again behind it. Directus stops
    // every page at "No App Access", and its learning, made in front of it, learned nothing.)
    { const n = (PAST_HITS.get(sline) ?? 0) + 1; PAST_HITS.set(sline, n);
      if (n === 3 && s.every(([k]) => !k.startsWith('param:') && !CHOICE.has(k))) { for (const [k, v] of s) { CHOICE.set(k, v); GATE_SET.set(k, v); } GATES.push(sline); console.log(`landing: "${sline.slice(0, 60)}" stops every page; ${s.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} is held for the session and the map learned again behind it`); } }
    if (landedPast) { rc.clear(); for (const [k, v] of fixed) rc.set(k, v); return true; }
    // (Past it, the page is somewhere new: settled again from there, what it now reads learned.)
    if (depth < 3) { ROUTE_CHOICE.set(route, new Map(fixed)); return settleLandingIn(route, known, undefined, sess, new Map(fixed), depth + 1, [...passed, sline]); }
    break;
  }
  // (First, the fields the code compares with null, null: not absent, which !== null too. Directus's
  // /tfa-setup sends a user whose tfa_secret !== null back to their last page; set up is null.)
  const tries = [() => cands.filter(([, p]) => NULLED.has(p.split('.').pop())).map(([ep, p]) => [`${ep}|${p}`, null]), ...['true', 'swap', 'absent'].map((way) => () => cands.map(([ep, p]) => { const cur = curOf(ep, p); return [`${ep}|${p}`, way === 'absent' ? undefined : way === 'true' ? true : typeof cur === 'number' ? `Sample ${p.split('.').pop()}` : 1]; }))];
  for (const t of tries) {
    let s = t();
    if (!s.length || !(await only(s))) continue;
    s = await shrinkSet(s, only, route);
    rc.clear(); for (const [k, v] of fixed) rc.set(k, v); for (const [k, v] of s) rc.set(k, v);
    console.log(`landing: ${route} lands with ${[...rc].map(([k, v]) => `${k} = ${v === undefined ? '(absent)' : JSON.stringify(v)}`).join(', ')}`);
    return true;
  }
  rc.clear(); for (const [k, v] of fixed) rc.set(k, v);
  // (Flipped together they break each other: one field at a time, each way, the first few.)
  for (const [ep, p] of cands.slice(0, 8)) {
    const k = `${ep}|${p}`, cur = curOf(ep, p);
    for (const v of [undefined, typeof cur === 'number' ? `Sample ${p.split('.').pop()}` : 1, true]) {
      rc.set(k, v);
      if (await tryRender()) { console.log(`landing: ${route} lands with ${k} = ${v === undefined ? '(absent)' : JSON.stringify(v)} (was ${JSON.stringify(cur)})`); return true; }
      rc.delete(k);
    }
  }
  // (Kinds fixed but still not landed: the fixes stay, the page is nearer its state.)
  if (!fixed.size) ROUTE_CHOICE.delete(route);
  return false;
}
// (Every route that doesn't land is settled; the answers are cached with the map.)
const landingFile = join(CACHE, `${appKey}-${BUILD}-${ENGINE}-landing.json`);
if (existsSync(landingFile) && !args.includes('--relearn')) for (const [route, set] of JSON.parse(readOwn(process.cwd(), landingFile))) ROUTE_CHOICE.set(route, new Map(set));
else {
  const known = [];
  LANDING_T0 = Date.now();
  // (Routes settle side by side, a batch at a time: each tries its own fixes; what one
  // batch learned is tried first by the next.)
  const landedOk = new Set();
  const settleAll = (rs) => inBatches(rs, async (route) => {
    if (await settleLanding(route, [...known])) { landedOk.add(route); const set = ROUTE_CHOICE.get(route); keepLanded(set); if (set?.size && !known.some((k) => JSON.stringify([...k]) === JSON.stringify([...set]))) known.push(new Map(set)); }
  });
  // (Breadth first: see FIRST_RENDERS.)
  const settleWide = async (rs) => {
    SPENT_OUT.clear(); landingCap = FIRST_RENDERS; await settleAll(rs);
    const again = rs.filter((r) => SPENT_OUT.has(r) && !landedOk.has(r)); landingCap = LANDING_RENDERS;
    if (again.length && FIRST_RENDERS < LANDING_RENDERS) { console.log(`landing: ${again.length} routes ran out of their first ${FIRST_RENDERS} renders; settled again with ${LANDING_RENDERS}`); await settleAll(again); }
  };
  await settleWide(routes);
  // (Taken for landed before the third showed the same screen: settled again, now that it is known
  // for a gate.)
  { const redo = routes.filter((r) => landedOk.has(r) && (SAME_SCREEN.get(LAST_SIG.get(String(address(r)).split('?')[0]))?.size ?? 0) >= 3);
    if (redo.length) { console.log(`landing: ${redo.length} routes showed the same screen as two others; settled again`); for (const r of redo) { landedOk.delete(r); ROUTE_CHOICE.delete(r); } await settleAll(redo); } }
  // (An app's own gate found while landing (see GATES): what the map learned was learned in
  // front of it. Learned again behind it, and the routes that didn't land settled once more,
  // with a budget of their own.)
  if (GATES.length && !cached) {
    console.log(`landing: learning again past ${GATES.map((g) => `"${g.slice(0, 40)}"`).join(', ')}`);
    await learnRecord(toLearn); await learnWithData();
    const left = routes.filter((r) => !landedOk.has(r));
    // (A whole budget again: behind the gate every page is new. With half, Directus's /files and
    // its settings pages were left as they rendered, 40 of 67 against 47 before.)
    LANDING_T0 = Date.now(); LANDING_LATE = 0; LANDING_SPENT.clear();
    await settleWide(left);
    LEARNED_MORE = true;
  }
  keepFile(landingFile, JSON.stringify([...ROUTE_CHOICE].map(([r, m]) => [r, [...m]])));
  if (LEARNED_MORE || GATES.length) { save(exact, done); save(last, done); }
}

// ---- phase 2: every route's state, from the map ----
// (A repair tried here and failed, late or signed out, is kept with the map: a later run of
// the same build does not search again. One that worked is kept in the landing answers.)
const triedFile = join(CACHE, `${appKey}-${BUILD}-${ENGINE}-tried.json`);
const TRIED = new Set(existsSync(triedFile) && !args.includes('--relearn') ? JSON.parse(readOwn(process.cwd(), triedFile)) : []);
const states = [];
// (Which clicks on a sign-in page, signed out, send the user to a provider: each control
// clicked in a render of its own, and the provider stand-in's hops back kept. Once per app.)
let scanned;
async function providerScan() {
  if (scanned) return scanned;
  scanned = (async () => {
    const found = [];
    for (const si of routes.filter((r) => !/[:*]/.test(r) && /log-?in|sign-?in/i.test(r)).slice(0, 2)) {
      const r = await render(si, address(si), 'plain', { forms: {} }); renders++;
      const texts = r.page ? await r.page.$$eval('button, a, [role=button]', (els) => [...new Set(els.map((e) => (e.innerText || '').trim()).filter((t) => t && t.length < 60))]).catch(() => []) : [];
      await r.ctx.close();
      for (const t of texts.slice(0, 15)) {
        CLICKS.set(si, t);
        const c = await render(si, address(si), 'plain', { forms: {} }); renders++;
        CLICKS.delete(si); await c.ctx.close();
        if (c.providerHops?.length) found.push({ from: si, at: address(si), click: t, hops: c.providerHops });
      }
    }
    console.log(`provider scan: ${found.length ? found.map((x) => `"${x.click}" on ${x.at} -> ${x.hops[0]}`).join('; ') : 'no sign-in control goes to a provider'}`);
    return found;
  })();
  return scanned;
}
// (A route that doesn't land signed in is rendered signed out too: a sign-in or
// sign-up page is a signed-out user's page, and a signed-in one is sent away from it.)
// (states.json is written as each state is kept, marked partial until the run ends: a run cut
// short by its time limit still leaves every route it reached, to be scored.)
function writeStates(partial) { keepFile(join(out, 'states.json'), JSON.stringify({ app: appUrl, ...(partial ? { partial: true } : {}), states, formats: Object.fromEntries(FORMATS), learned: Object.fromEntries([...learned].map(([k, v]) => [k, Object.fromEntries([...v].map(([p, s]) => [p, [...s]]))])) }, null, 1)); }
const keep = async (r, route, at, id, auth) => {
  await r.page?.screenshot({ path: ownPlace(process.cwd(), join(out, `${id}.png`)) }).catch(() => {});
  const at2 = HASH ? r.at : r.at.startsWith(base) ? r.at.slice(base.length) || '/' : r.at;
  const st = { id, route, auth, at: at2, screen: r.screen.replace(/\s+/g, ' ').trim(), alerts: r.alerts, errors: [...r.errors, ...appErrs(r)], signIn: r.signIn, phase: 'settled',
    recipe: { address: at, signedIn: auth, bodies: Object.fromEntries(r.asked), ...(CLICKS.has(route) ? { click: CLICKS.get(route) } : {}) } };
  st.text = st.screen.slice(0, 160); st.textLength = st.screen.length;
  // (WRKR_AGENT=1: the state's agent facts too, for `wrkr agent --statemap` (engine/agent).)
  if (process.env.WRKR_AGENT === '1' && r.page) st.agent = await agentFacts(r.page).catch((e) => ({ error: String(e.message).slice(0, 200) }));
  states.push(st); writeStates(true); keepFile(triedFile, JSON.stringify([...TRIED]));
  console.log(`${id} ${route}${auth ? '' : ' (signed out)'} -> ${at2} (${Math.round((Date.now() - t1) / 1000)} s)${r.signIn ? ' [sign-in]' : ''}${r.errors.length ? ` | error: ${r.errors[0].slice(0, 90)}` : ''}`);
};
await inBatches(routes.map((r, i) => [r, i]), async ([route, idx]) => {
  const at = address(route);
  const id = String(idx).padStart(3, '0');
  const r = await render(route, at, 'plain'); renders++;
  const ok = landed(r, at);
  // (An error that came late, after the landing render had finished: repaired now, from
  // this render, on top of the route's choices so far; kept only if the page then lands.)
  if (!ok && !r.signIn && !CATCH_ALL.test(route) && !TRIED.has('late ' + route)) {
    const before = ROUTE_CHOICE.get(route);
    if (await settleLanding(route, before?.size ? [before] : [], r)) {
      const r2 = await render(route, at, 'plain'); renders++;
      if (landed(r2, at)) { console.log(`late repair: ${route}`); await keep(r2, route, at, id, true); await r2.ctx.close(); await r.ctx.close(); return; }
      await r2.ctx.close();
    }
    if (before) ROUTE_CHOICE.set(route, before); else ROUTE_CHOICE.delete(route);
    TRIED.add('late ' + route);
  }
  await keep(r, route, at, id, true);
  await r.ctx.close();
  if (ok || CATCH_ALL.test(route)) return;
  const o = await render(route, at, 'plain', { forms: {} }); renders++;
  let outOk = landed({ ...o, signIn: false }, at);
  if (outOk) await keep(o, route, at, id + 'o', false);
  // (Signed out, sent away all the same: settled for the signed-out user, the choices kept
  // with the route's own, and rendered again.)
  else if (!CATCH_ALL.test(route) && !ROUTE_CHOICE.get(route)?.size && !TRIED.has('out ' + route)) {
    TRIED.add('out ' + route);
    if (await settleLanding(route, [], o, { forms: {} })) {
      const o2 = await render(route, at, 'plain', { forms: {} }); renders++;
      outOk = landed({ ...o2, signIn: false }, at);
      if (outOk) { console.log(`landing signed out: ${route}`); await keep(o2, route, at, id + 'o', false); }
      await o2.ctx.close();
    }
  }
  await o.ctx.close();
  if (outOk) return;
  // (A third party's callback: reached the way a user reaches it, the sign-in page's
  // button to the provider, the provider's stand-in sending them back.)
  const own = routeToMatcher(route);
  const hop = (await providerScan()).find((x) => x.hops.some((h) => own.test(normalizePath(new URL(h).pathname, base))));
  if (!hop) return;
  CLICKS.set(route, hop.click);
  // (What the way there asks that no address asked, the provider callback's answer, is
  // learned on it first: recorded where unknown, until it teaches nothing new.)
  for (let k = 0; k < 3; k++) { const m = await render(route, hop.at, 'mixed', { forms: {} }); renders++; const added = absorb(m.reads); await m.ctx.close(); if (!added) break; }
  const v = await render(route, hop.at, 'plain', { forms: {} }); renders++;
  console.log(`via provider: ${route} from ${hop.at} clicking "${hop.click}" -> ${v.at}`);
  await keep(v, route, hop.at, id + 'p', false); await v.ctx.close();
});
states.sort((a, b) => a.id.localeCompare(b.id));
writeStates(false);
keepFile(triedFile, JSON.stringify([...TRIED]));
keepFile(landingFile, JSON.stringify([...ROUTE_CHOICE].map(([r, m]) => [r, [...m]])));
keepFile(join(out, 'routes.json'), JSON.stringify({ denominator: denom }));
if (LIST_ADDED) { save(exact, done); save(last, done); }
console.log(`${states.length} routes mapped, ${renders} renders, ${Math.round((Date.now() - t1) / 1000)} s; states.json in ${out}`);
await browser.close().catch(() => {});
