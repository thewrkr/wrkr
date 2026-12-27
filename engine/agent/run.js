// Agent readiness, end to end: site checks over HTTP, then every reached state
// opened in Chromium (plain URLs, an engine/state exploration, or a statemap
// whose states carry agent facts), scored for operability, optional agent
// tasks run on them, and one 0-100 score with its evidence.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readOwn } from '../project.js';
import { siteChecks, makeHttp, toolQuality } from './site.js';
import { agentFacts, WEBMCP_SHIM } from './facts.js';
import { scoreState, findingsFor, STATE_CHECKS } from './operability.js';
import { scoreAll, stateCheckSummary, SITE_POINTS, STATE_POINTS } from './score.js';
import { runTask } from './tasks.js';

const STATIC_FILE = /[.](m?js|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|html?|webmanifest|txt)$/i;
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.+\.localhost|.+\.test)$/;

// WebMCP: tools the states' pages registered (navigator.modelContext) or
// declared (<form toolname>), as a site check.
export function webmcpCheck(states) {
  const c = { id: 'webmcp', layer: 'interfaces', title: 'The page offers WebMCP tools (navigator.modelContext)', weight: 1, ora: ['webmcp-present', 'webmcp-tool-descriptions', 'webmcp-tool-schemas', 'webmcp-declarative'], evidence: [] };
  const withFacts = states.filter((s) => s.facts);
  if (!withFacts.length) { c.status = 'na'; c.evidence.push('no state was rendered'); return c; }
  const tools = new Map();
  for (const s of withFacts) for (const t of [...(s.facts.webmcp?.tools ?? []), ...(s.facts.webmcp?.declarative ?? []).map((d) => ({ ...d, schema: true, schemaType: 'object', how: 'declarative' }))]) if (!tools.has(t.name)) tools.set(t.name, { ...t, state: s.key });
  if (!tools.size) { c.status = 'fail'; c.score = 0; c.evidence.push(`no WebMCP tool registered or declared in ${withFacts.length} rendered states`); c.fix = 'Register the page\'s main actions as WebMCP tools (navigator.modelContext.registerTool, or <form toolname tooldescription>) so agents call them instead of clicking.'; return c; }
  const list = [...tools.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema ? { type: t.schemaType ?? 'object' } : null }));
  const q = toolQuality(list);
  c.score = q.score; c.status = q.score >= 0.999 ? 'pass' : 'partial';
  c.evidence.push(`${q.n} tools: ${q.described}/${q.n} described, ${q.schemas}/${q.n} with an object input schema, ${q.named}/${q.n} clearly named`);
  for (const t of [...tools.values()].slice(0, 6)) c.evidence.push(`${t.how}: ${t.name} (in ${t.state})`);
  return c;
}

// The states to look at, each { key, label, cls, signedIn, url, mocked, open? , facts? }.
export async function statesOf({ urls = [], statesFile = null, statemapFile = null }) {
  if (statemapFile) {
    const sm = JSON.parse(readFileSync(statemapFile, 'utf8'));
    // (main's statemap: ids 000, 000o (the same route signed out), 000p (a sign-in provider's page);
    // `at` is a path under the app, a hash address, or a whole URL for a provider's page; a run cut
    // short leaves partial: true. A state the map could not render has no facts: it is listed, with why.)
    const states = sm.states.map((s) => {
      const where = s.auth ? 'signed in' : /p$/.test(s.id) ? 'signed out, at a sign-in provider' : 'signed out';
      const calls = Object.keys(s.recipe?.bodies ?? {}).map((k) => { const [method, ...p] = k.split(' '); try { return { method, url: new URL(p.join(' '), sm.app).href }; } catch { return null; } }).filter(Boolean);
      const why = s.agent?.error ?? (s.agent ? null : s.errors?.[0] ? `not rendered: ${String(s.errors[0]).slice(0, 120)}` : 'no agent facts (mapped without WRKR_AGENT=1)');
      return { key: `${s.at}${s.auth ? '' : ' (signed out)'} #${s.id}`, label: `${s.route} · ${where}`, cls: s.auth ? 'signed in' : 'signed out', signedIn: !!s.auth, signInPage: !!s.signIn, url: new URL(s.at, sm.app).href, mocked: true, calls, facts: s.agent && !s.agent.error ? s.agent : null, ...(why && !(s.agent && !s.agent.error) && { error: why }) };
    });
    if (!states.some((s) => s.facts)) throw new Error(`${statemapFile} has no agent facts: map the app again with WRKR_AGENT=1 (engine/statemap/map.mjs keeps them per state)`);
    return { app: sm.app, states, source: 'statemap', partial: !!sm.partial };
  }
  if (statesFile) {
    const { explored } = await import('../../cli/states.js');
    const { pageKey } = await import('../../cli/scan.js');
    const p = explored(statesFile);
    return { app: p.report.app, source: 'explored', states: p.all.map((s) => ({ key: pageKey(s.url, s.id), label: s.label, cls: s.cls, signedIn: /signed in/.test(s.label), url: s.url, mocked: true, open: s.open })) };
  }
  const { loadPage } = await import('../../cli/states.js');
  return { app: urls[0], source: 'urls', states: urls.map((u) => ({ key: new URL(u).pathname + new URL(u).search, label: `${new URL(u).pathname} · as loaded`, cls: 'as loaded', signedIn: false, url: u, mocked: false, open: (ctx) => loadPage(ctx, u) })) };
}

const tasksFor = (tasks, s, i) => tasks.filter((t) => (t.state === undefined ? i === 0 : t.state === '*' || t.state === s.key || s.key.startsWith(`${t.state} @`) || s.key === t.state || new URL(s.url).pathname === t.state));

export async function agentReadiness(opts) {
  const { urls = [], statesFile = null, statemapFile = null, reportDir = null, tasks = [], backend = 'script', allowLive = false, maxStates = Infinity, site = true, registry, log = () => {}, http = makeHttp() } = opts;
  const t0 = Date.now();
  const { app, states, source, partial = false } = await statesOf({ urls, statesFile, statemapFile });
  const scanReport = reportDir && existsSync(join(reportDir, 'report.json')) ? JSON.parse(readOwn(process.cwd(), join(reportDir, 'report.json'))) : null;
  if (reportDir && !scanReport) log(`no report.json in ${reportDir}: WCAG findings are not cited`);
  const picked = states.slice(0, maxStates);

  // 1. Every state's facts (opened here, or carried by the statemap).
  const toOpen = picked.filter((s) => !s.facts && s.open);
  if (toOpen.length) {
    const { chromium } = await import('playwright');
    const { CONTEXT } = await import('../state/render.js');
    const { launchOptions } = await import('../browser.js'); // the browser the engine resolved (exact build, cached, system, or installed once)
    const browser = await chromium.launch(launchOptions());
    try {
      for (const [i, s] of picked.entries()) {
        if (s.facts || !s.open) continue;
        const context = await browser.newContext({ ...CONTEXT });
        try {
          await context.addInitScript(WEBMCP_SHIM);
          const { page } = await s.open(context);
          await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
          s.facts = await agentFacts(page);
          log(`state ${s.key}: ${s.facts.controls.length} controls`);
          const mine = tasksFor(tasks, s, i);
          if (mine.length) {
            const host = new URL(s.url).hostname;
            s.tasks = [];
            for (const t of mine) {
              if (!s.mocked && !LOCAL.test(host) && !allowLive) { s.tasks.push({ id: t.id, goal: t.goal, verdict: 'not_run', why: `${host} is a live site, not a mocked state: pass --allow-live to drive it` }); continue; }
              // Each task starts from the state as opened.
              const fresh = s.tasks.length ? (await page.close(), (await s.open(context)).page) : page;
              const r = await runTask(fresh, t, { backend, mocked: s.mocked });
              s.tasks.push(r);
              log(`task ${t.id} on ${s.key}: ${r.verdict}${r.why ? ` (${r.why})` : ''}`);
            }
          }
        } catch (e) {
          s.error = String(e.message ?? e).split('\n')[0];
          log(`state ${s.key}: could not be opened: ${s.error}`);
        } finally {
          await context.close().catch(() => {});
        }
      }
    } finally {
      await browser.close().catch(() => {});
    }
  }
  for (const s of picked) if (s.facts) Object.assign(s, scoreState(s.facts, { findings: findingsFor(scanReport, s.key) }));

  // 2. Site checks, told what the states showed.
  const first = picked.find((s) => s.facts);
  // (A sign-in form: a page the engine judged a sign-in page, or a password field where the user
  // is signed out; a credential field on a signed-in settings page is not a way in.)
  const signIn = picked.find((s) => s.signInPage || (s.facts?.password && !s.signedIn));
  const api = picked.find((s) => s.facts?.api?.sameOrigin && s.facts.api.example && !STATIC_FILE.test(new URL(s.facts.api.example).pathname));
  // (The API calls the states made: the facts' same-origin calls, and a statemap's recorded requests.)
  const apiCalls = [...new Map(picked.flatMap((s) => [...(s.calls ?? []), ...(s.facts?.api?.urls ?? []).map((url) => ({ method: 'GET', url }))]).map((x) => [`${x.method} ${x.url}`, x])).values()];
  const appPath = new URL(app).pathname;
  const sited = site ? await siteChecks(app, { http, hints: { path: first && source !== 'statemap' ? new URL(first.url).pathname : appPath, renderedText: first?.facts?.textLength ?? null, signInSeen: signIn?.key ?? null, apiSeen: api?.facts.api.example ?? apiCalls[0]?.url ?? null, apiCalls, paths: picked.map((s) => s.url), ...(registry !== undefined && { registry }) } }) : null;
  const siteList = sited ? sited.checks : [];
  if (site) siteList.push(webmcpCheck(picked));

  // 3. One score.
  const scored = picked.filter((s) => s.score !== undefined && s.score !== null);
  const total = scoreAll({ site: siteList, states: scored });
  const result = {
    tool: 'wrkr agent-readiness', schema: 1, app: new URL(app).origin, source, ...(partial && { partial: true }), generated: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000),
    score: total.score, grade: total.grade, uncapped: total.uncapped, caps: total.caps, parts: total.parts,
    points: { site: SITE_POINTS, states: STATE_POINTS, stateChecks: Object.fromEntries(Object.entries(STATE_CHECKS).map(([k, v]) => [k, v.weight])) },
    site: siteList,
    states: picked.map((s) => ({ key: s.key, label: s.label, cls: s.cls, signedIn: s.signedIn, url: s.url, mocked: s.mocked, ...(s.error && { error: s.error }), score: s.score === undefined || s.score === null ? null : Math.round(s.score * 100), controls: s.controls ?? null, actions: s.actions ?? null, checks: s.checks ?? [], ...(s.tasks && { tasks: s.tasks }) })),
    operability: stateCheckSummary(scored).map((m) => ({ id: m.id, title: m.title, weight: m.weight, mean: Math.round(m.mean * 100), states: m.n, failingIn: m.failing.length, failing: m.failing.slice(0, 10) })),
    wcagReport: scanReport ? reportDir : null,
  };
  // (Not in the JSON: what the site checks learned and the states' facts, for --generate-files.)
  Object.defineProperty(result, 'learned', { value: { ...(sited?.learned ?? {}), app, facts: picked.filter((s) => s.facts).map((s) => ({ key: s.key, url: s.url, signedIn: s.signedIn, signInPage: !!(s.signInPage || (s.facts.password && !s.signedIn)), label: s.label, facts: s.facts })) }, enumerable: false });
  result.next = nextFixes(result);
  return result;
}

// Fixes ranked by the points they would win back.
export function nextFixes(r) {
  const out = [];
  for (const c of r.site) if (c.points && c.points.max - c.points.earned > 0.05 && c.fix) out.push({ where: 'site', check: c.id, gain: Math.round((c.points.max - c.points.earned) * 10) / 10, fix: c.fix });
  const statePart = r.parts.find((p) => p.part === 'states');
  if (statePart) {
    const per = statePart.max / statePart.states;
    const by = new Map();
    for (const s of r.states) {
      const scoredChecks = s.checks.filter((c) => c.score !== null);
      const w = scoredChecks.reduce((a, c) => a + c.weight, 0);
      for (const c of scoredChecks) if (c.score < 0.999 && c.fix) {
        const m = by.get(c.id) ?? { where: 'states', check: c.id, gain: 0, fix: c.fix, states: 0 };
        m.gain += (per * c.weight * (1 - c.score)) / w; m.states++;
        by.set(c.id, m);
      }
    }
    for (const m of by.values()) out.push({ ...m, gain: Math.round(m.gain * 10) / 10 });
  }
  return out.sort((a, b) => b.gain - a.gain);
}
