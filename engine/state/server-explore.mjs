// Explore a server app run from its repository (builder/server-app.mjs),
// mocked at its boundary: every route the repository declares, signed out and
// signed in (a session minted with the secret wrkr set), then again with the
// database empty and down (response variants). The screens are drawn by the
// app's own server, so what is checked is the real rendered HTML.
//
// Writes states.json in the shape engine/static/coverage-from-run.mjs and
// cli/states.js read (kind: 'server'), plus each route's classification:
// shipped to the browser, or rendered on the server only, with the proof
// (engine/state/shipped.mjs), both as seen from the URL (signed out) and with
// the repository (signed in).
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { ownPlace, writeProject } from '../project.js';
import { join } from 'node:path';
import { structureOf, CONTEXT } from './render.js';
import { launchOptions } from '../browser.js';
import { routeToMatcher } from '../static/coverage.mjs';
import { classifyRoute, renderKind, uiStrings } from './shipped.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const NAV_BUDGET_MS = 30000;
const QUIET_BUDGET_MS = 5000;
const TEXT_KEPT = 160; // as render.js keeps it, for coverage's same-screen test
const VARIANTS = { empty: 'every table empty (the seeded schema, no rows)', down: 'database unavailable (every connection refused)' };

const concrete = (r) => !r.includes(':') && !r.includes('*');
// Signing out ends a server-side session (Django deletes its row), so routes
// that sign out are visited last.
const SIGNS_OUT = /log-?out|sign-?out/i;
const lastIfSignsOut = (routes) => [...routes.filter((r) => !SIGNS_OUT.test(r)), ...routes.filter((r) => SIGNS_OUT.test(r))];

export async function exploreServer(appUrl, { routes, session = null, setMode = null, outDir = 'out/explore', maxRoutes = 60, variants = Object.keys(VARIANTS), log = console.log, boundary = null } = {}) {
  const t0 = Date.now();
  const origin = new URL(appUrl).origin;
  const patterns = routes.map((r) => ({ route: r, re: routeToMatcher(r) }));
  const patternOf = (path) => patterns.find((p) => p.re.test(path))?.route ?? null;
  const browser = await chromium.launch(launchOptions());
  const scripts = new Map(); // url -> code: every client chunk the app served during the run
  const states = [];
  const pages = new Map(); // `${auth}|${variant}|${route}` -> { html, status, location, js:Set }
  const visited = new Set();
  ownPlace(process.cwd(), join(outDir, 'states.json'));

  const contexts = {};
  const contextFor = async (auth) => {
    if (contexts[auth]) return contexts[auth];
    const ctx = await browser.newContext(CONTEXT);
    if (auth && session) await ctx.addCookies([{ name: session.name, value: session.value, url: origin, httpOnly: true, sameSite: 'Lax' }]);
    return (contexts[auth] = ctx);
  };

  async function render(route, auth, variant) {
    const ctx = await contextFor(auth);
    const page = await ctx.newPage();
    const errors = [];
    const js = new Set();
    page.on('pageerror', (e) => errors.push(String(e.message ?? e)));
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    page.on('response', (r) => {
      if (r.request().resourceType() !== 'script' || new URL(r.url()).origin !== origin) return;
      js.add(r.url());
      if (!scripts.has(r.url())) { scripts.set(r.url(), ''); r.text().then((t) => scripts.set(r.url(), t)).catch(() => {}); }
    });
    let response = null, failed = null;
    try { response = await page.goto(origin + route, { waitUntil: 'load', timeout: NAV_BUDGET_MS }); } catch (e) { failed = e.message.split('\n')[0]; }
    await page.waitForLoadState('networkidle', { timeout: QUIET_BUDGET_MS }).catch(() => {});
    // The route's own server response: the first in the redirect chain.
    let first = response?.request();
    while (first?.redirectedFrom()) first = first.redirectedFrom();
    const firstResponse = first ? await first.response().catch(() => null) : null;
    const status = firstResponse?.status() ?? response?.status() ?? 0;
    const location = firstResponse?.headers().location ?? null;
    const html = response && status < 300 ? await response.text().catch(() => '') : '';
    // A response that isn't a page (a script, JSON, a file) is no screen.
    const type = response?.headers()['content-type'] ?? '';
    if (response && type && !/text\/html|application\/xhtml/.test(type)) errors.push(`not a page: ${type.split(';')[0]}`);
    const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    const { at, signature } = await structureOf(page, route);
    const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.href)).catch(() => []);
    const title = await page.title().catch(() => '');
    await page.close();
    const atPath = (() => { try { return new URL(page.url()).pathname; } catch { return at; } })();
    const state = {
      id: `s${states.length}`, route, at: atPath, auth, variant: variant === 'data' ? null : variant,
      endpoint: variant === 'data' ? null : `database:${variant}`, data: null,
      label: `${route} · ${auth ? 'signed in' : 'signed out'} · ${variant === 'data' ? 'seeded data' : VARIANTS[variant]}`,
      status, redirectedTo: location, title,
      text: text.replace(/\s+/g, ' ').trim().slice(0, TEXT_KEPT), textLength: text.length,
      errors: failed ? [failed, ...errors] : errors, signature,
    };
    pages.set(`${auth}|${variant}|${route}`, { html, status, location, js, text });
    return { state, links };
  }

  // ---- Base pass: seeded data, signed out then signed in ----
  if (setMode) await setMode('data');
  for (const auth of session ? [false, true] : [false]) {
    const queue = lastIfSignsOut(routes.filter(concrete));
    const instances = new Map(); // pattern -> concrete paths queued
    const seen = new Set(queue);
    while (queue.length && seen.size <= maxRoutes * 2) {
      const route = queue.shift();
      const { state, links } = await render(route, auth, 'data');
      states.push(state);
      visited.add(route);
      log(`  ${state.label}: ${state.status}${state.redirectedTo ? ` -> ${state.redirectedTo}` : ''} at ${state.at} (${state.textLength} chars${state.errors.length ? `, threw: ${state.errors[0].slice(0, 60)}` : ''})`);
      // Links fill the repository's dynamic routes with real ids (one
      // instance per route pattern; the seed made the rows they name).
      for (const href of links) {
        let u; try { u = new URL(href); } catch { continue; }
        if (u.origin !== origin) continue;
        const path = u.pathname.replace(/\/$/, '') || '/';
        const pat = patternOf(path);
        if (!pat || seen.has(path) || concrete(pat) || (instances.get(pat) ?? 0) >= 1) continue;
        instances.set(pat, (instances.get(pat) ?? 0) + 1);
        seen.add(path);
        // (Before any route that signs out.)
        const at = queue.findIndex((r) => SIGNS_OUT.test(r));
        if (at < 0 || SIGNS_OUT.test(path)) queue.push(path); else queue.splice(at, 0, path);
      }
    }
  }

  // ---- Response variants at the database ----
  const base = states.slice();
  if (setMode) {
    for (const variant of variants) {
      await setMode(variant);
      log(`database: ${variant} (${VARIANTS[variant]})`);
      for (const b of base) {
        if (b.status >= 300 && b.status < 400) continue; // a redirect: same screen as its target
        if (SIGNS_OUT.test(b.route) || b.errors.length) continue;
        const { state } = await render(b.route, b.auth, variant);
        // Kept when the screen differs from the seeded one.
        if (state.signature === b.signature && state.text === b.text) continue;
        states.push(state);
        log(`  ${state.label}: ${state.status} at ${state.at} (${state.textLength} chars${state.errors.length ? `, threw: ${state.errors[0].slice(0, 60)}` : ''})`);
      }
    }
    await setMode('data');
  }
  await browser.close();

  // ---- Classification: shipped, or rendered on the server only ----
  const allJs = [...scripts.values()].join('\n');
  // The app's render kind: the most common among its pages' own responses
  // (each route is also judged by its own response, where it has one).
  const kinds = [...pages.values()].filter((p) => p.html).map((p) => renderKind(p.html));
  const tally = new Map();
  for (const k of kinds) tally.set(k.kind, (tally.get(k.kind) ?? 0) + 1);
  const top = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
  const kind = kinds.find((k) => k.kind === top) ?? renderKind('');
  const classification = [];
  for (const route of [...new Set(states.map((s) => s.route))]) {
    const out = pages.get(`false|data|${route}`);
    const inn = pages.get(`true|data|${route}`);
    const empty = pages.get(`true|empty|${route}`) ?? pages.get(`false|empty|${route}`);
    const noData = empty?.html ? uiStrings(empty.html) : null;
    const judge = (p, signedIn) => p && classifyRoute({ route, observed: { status: p.status, location: p.location, html: p.html }, js: allJs, chunks: scripts.size, kind: p.html ? renderKind(p.html) : kind, noData, signedIn });
    classification.push({ route, pattern: patternOf(route), fromUrl: judge(out, false), withRepo: judge(inn, true) });
  }

  const report = {
    kind: 'server',
    app: appUrl,
    seconds: (Date.now() - t0) / 1000,
    denominator: routes,
    routes: [...visited],
    render: kind,
    boundary,
    session: session && { name: session.name, value: session.value, user: session.user, how: boundary?.session?.how ?? null },
    variants: setMode ? Object.fromEntries(variants.map((v) => [v, VARIANTS[v]])) : {},
    clientChunks: { count: scripts.size, bytes: allJs.length },
    states,
    classification,
  };
  writeProject(process.cwd(), join(outDir, 'states.json'), JSON.stringify(report, null, 2));
  return report;
}

export const stateKey = (s) => `s${sha(JSON.stringify([s.route, s.auth, s.variant])).slice(0, 12)}`;

// node engine/state/server-explore.mjs <build.json> [--out DIR] [--routes N]
// Explore an app already built with a boundary (builder/build.js --boundary,
// builder/python-app.mjs): build.json is the builder's printed result.
if (process.argv[1]?.endsWith('server-explore.mjs')) {
  const { readFileSync } = await import('node:fs');
  const args = process.argv.slice(2);
  const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const text = readFileSync(args[0], 'utf8');
  const built = JSON.parse(text.slice(text.indexOf('\n{') + 1, text.lastIndexOf('}') + 1));
  const [{ sh }, { mintSession, setDataMode }] = await Promise.all([import('../../builder/build.js'), import('../../builder/server-app.mjs')]);
  const b = built.boundary;
  const session = b.session ? mintSession(sh, b.container, b.session) : null;
  if (session) console.log(`session: ${session.name} for ${JSON.stringify(session.user)}`);
  const r = await exploreServer(built.url, {
    routes: b.routes?.length ? b.routes : ['/'], session, boundary: b, outDir: opt('--out', 'out/server-explore'), maxRoutes: Number(opt('--routes', 60)),
    setMode: b.db ? async (m) => setDataMode(sh, b.container, m) : null,
  });
  console.log(`explored: ${r.states.length} states on ${r.routes.length} routes in ${r.seconds.toFixed(0)} s`);
  for (const c of r.classification) console.log(`  ${c.route}: from the URL ${c.fromUrl?.verdict ?? '-'}; with the repository ${c.withRepo?.verdict ?? '-'}${c.withRepo?.needsRepo ? ` (${c.withRepo.label})` : ''}`);
}
