// Checks beyond the re-scan that a delivered set must pass:
//   - the repository's own tests (when they fail on the unmodified copy, no
//     test may fail that passed there, compared by name);
//   - screenshots of every checked page, before and after: pixels that changed
//     outside the fixed elements are a visual regression.
// Neither uses a model.
import { existsSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { chromium } from 'playwright';
import { launchOptions, resolveBrowser } from '../../engine/browser.js';
import { PNG } from 'pngjs';
import { openKey } from '../prove.js';
import { projectEnv, readProject, writeProject } from '../../engine/project.js';

export function testCommand(repo) {
  const f = join(repo, 'package.json');
  if (!existsSync(f)) return null;
  const t = JSON.parse(readProject(repo, f)).scripts?.test;
  return t && !/no test specified/.test(t) ? 'npm test' : null;
}

// `log`: a file for the whole output (a run whose failing tests cannot be read is read there).
export function runTests(dir, cmd, { timeout = 10 * 60_000, log = null } = {}) {
  const t0 = Date.now();
  const keep = (text) => { if (log) writeProject(process.cwd(), log, `$ ${cmd}\n${text}`); };
  try {
    const out = execSync(cmd, { cwd: dir, stdio: 'pipe', timeout, env: projectEnv({ CI: 'true', FORCE_COLOR: '0' }) });
    keep(String(out));
    return { ok: true, seconds: Math.round((Date.now() - t0) / 1000), tail: String(out).trim().split('\n').slice(-5).join('\n'), failing: [], ...readOut(String(out)) };
  } catch (e) {
    const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim();
    keep(`${e.signal ? `killed by ${e.signal}` : `exit ${e.status}`}\n${out}`);
    return { ok: false, seconds: Math.round((Date.now() - t0) / 1000), tail: (e.signal ? `killed by ${e.signal}\n` : '') + out.split('\n').filter(Boolean).slice(-12).join('\n'), failing: e.signal ? null : failingTests(out), ...(BROWSER_MISSING.test(out) && { browserMissing: true, missing: /Executable doesn't exist at ([^\r\n]+)/.exec(out)?.[1]?.trim() }), ...readOut(out) };
  }
}

// The count of passed tests a runner prints (playwright, vitest, jest:
// "25 passed"; the names are in the run's log), and the projects a wrapper
// config left out (withBrowserConfig: their specs not run).
const readOut = (out) => {
  const plain = out.replace(/\x1b\[[0-9;]*m/g, '');
  const passed = [...plain.matchAll(/^\s*(?:Tests\s+)?(\d+) passed\b/gm)].reduce((n, m) => n + Number(m[1]), 0);
  const skipped = /wrkr-e2e skipped: ([^\r\n]+)/.exec(plain);
  return { ...(passed && { passed }), ...(skipped && { skipped: [...new Set(skipped[1].trim().split(', '))] }) };
};

// An end-to-end runner whose browser is not installed: every test fails at
// launch, before and after any fix, so its failures are no measurement.
// (vue3-realworld: playwright's chromium_headless_shell-1193 missing.)
const BROWSER_MISSING = /browserType\.launch: Executable doesn't exist|Please run the following command to download new browsers|Cypress (?:could not|failed to) (?:find|verify)[^\n]*browser/i;

// Names of the failing tests in a runner's output (vitest, jest, mocha, node
// --test, playwright), or null when none can be read: then a failing baseline
// cannot be compared and the tests are no gate.
export function failingTests(out) {
  const names = new Set();
  const plain = out.replace(/\x1b\[[0-9;]*m/g, '');
  for (const line of plain.split(/\r?\n/)) {
    const m = /^\s*(?:FAIL|×|✗|✕|✘)\s+(.+?)(?:\s+\d+m?s)?\s*$/.exec(line)   // vitest, jest file lines, × test lines
      ?? /^\s*●\s+(.+›.+?)\s*$/.exec(line)                                  // jest: ● Suite › test
      ?? /^\s*not ok \d+ - (.+?)\s*$/.exec(line)                            // TAP / node --test
      ?? /^\s*\d+\) \[[\w-]+\] › (.+?)\s*$/.exec(line)                      // playwright
      ?? /^::error\b.*?title=\[[\w-]+\] › (.+?)(?:,line=\d+.*)?::/.exec(line); // playwright's github reporter (CI)
    if (m) names.add(m[1].replace(/\s*\(\d+ tests? \| \d+ failed\).*$/, '').replace(/\s*─+$/, '').trim());
  }
  return names.size ? [...names].sort() : null;
}

// A run against a failing baseline: no regression when every test that fails
// now already failed before (compared by name).
export function newFailures(baseline, run) {
  if (run.ok) return [];
  if (!baseline.failing || !run.failing) return null;
  const was = new Set(baseline.failing);
  return run.failing.filter((n) => !was.has(n));
}

// The test script split into the runs it makes, when one of them is an
// end-to-end runner (playwright, cypress) last in its script, so it can be
// handed spec files: { unit: ['npm run test:unit'], e2e: { script, specs } }.
// vue3-realworld: "pnpm test:unit && pnpm test:e2e && tsx scripts/merge-coverage.ts",
// test:e2e "pnpm build && cross-env CI=true playwright test". Steps that run
// no tests (coverage merging) are left out. null: run the test script whole.
export function testSuites(repo) {
  const f = join(repo, 'package.json');
  if (!existsSync(f)) return null;
  const scripts = JSON.parse(readProject(repo, f)).scripts ?? {};
  if (!scripts.test) return null;
  const named = scripts.test.split(/\s*&&\s*/).map((p) => /^(?:npm run|pnpm(?: run)?|yarn(?: run)?)\s+([\w:.-]+)\s*$/.exec(p.trim())?.[1]);
  if (named.some((n, i) => !n && !/^(?:tsx|node|nyc|c8)\b.*\b(?:coverage|merge)/.test(scripts.test.split(/\s*&&\s*/)[i].trim()))) return null;
  const runs = named.filter((n) => n && scripts[n]);
  const e2e = runs.find((n) => /\b(?:playwright test|cypress run)\s*$/.test(scripts[n]));
  if (!e2e) return null;
  const unit = runs.filter((n) => n !== e2e && /\b(?:vitest|jest|mocha|node --test|karma|ng test)\b/.test(scripts[n]));
  const cypress = /cypress run/.test(scripts[e2e]);
  const dir = cypress ? 'cypress' : (/testDir:\s*['"]\.?\/?([^'"]+)['"]/.exec(['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'].map((c) => existsSync(join(repo, c)) ? readProject(repo, c) : '').join('\n'))?.[1] ?? 'tests');
  const specs = filesUnder(join(repo, dir)).filter((p) => /\.(?:spec|test|cy)\.[cm]?[jt]sx?$/.test(p)).map((p) => `${dir}/${p}`.replace(/\\/g, '/'));
  return specs.length ? { unit: unit.map((n) => `npm run ${n}`), e2e: { script: `npm run ${e2e}`, specs } } : null;
}

function filesUnder(dir, rel = '') {
  if (!existsSync(dir)) return [];
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((d) => (d.name === 'node_modules' || d.name.startsWith('.') ? [] : d.isDirectory() ? filesUnder(dir, join(rel, d.name)) : [join(rel, d.name)]));
}

// The end-to-end specs a change can reach: all of them when it changes what
// every page loads (a stylesheet, the HTML shell) or is on every page
// measured; otherwise the specs that name a changed file (Login.vue: "login")
// or a route its findings are on (/#/settings: "settings"), in the spec or in
// a file only some specs import (a page object). Over-selecting is safe;
// a spec left out is a test not run, so the run says which ran.
export function specsFor(repo, specs, { files, pages, allPages }) {
  const routeWords = (p) => p.split(' @')[0].split(/[/#?=&.]+/).filter((w) => /^[a-z][\w-]{2,}$/i.test(w));
  const everyPage = allPages.length > 1 && allPages.every((p) => pages.includes(p));
  if (everyPage || files.some((f) => /\.(?:css|scss|sass|less|html)$/i.test(f))) return { specs, all: true };
  const words = [...new Set([...files.map((f) => f.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').toLowerCase()), ...pages.flatMap((p) => routeWords(p).map((w) => w.toLowerCase()))])].filter((w) => w.length >= 3 && !/^(index|app|main|src|page|pages)$/.test(w));
  const read = (rel) => { try { return readProject(repo, rel); } catch { return ''; } };
  const importsOf = (rel, text) => [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const texts = new Map(specs.map((s) => [s, read(s)]));
  // (An import every spec shares, the routes' constants, names everything: not used.)
  const used = new Map();
  for (const [s, t] of texts) for (const i of new Set(importsOf(s, t))) used.set(i, (used.get(i) ?? 0) + 1);
  const resolveImport = (spec, i) => {
    const base = i.startsWith('.') ? join(spec, '..', i) : join(spec.split('/')[0], i);
    for (const ext of ['', '.ts', '.js', '.tsx', '.mjs']) { const t = read(`${base}${ext}`); if (t) return t; }
    return '';
  };
  const hit = (text) => words.some((w) => new RegExp(`(?:^|[^a-z0-9])${w.replace(/[-]/g, '[-_]?')}(?:[^a-z0-9]|$)`, 'i').test(text));
  const picked = specs.filter((s) => {
    const t = texts.get(s);
    if (hit(s) || hit(t)) return true;
    return importsOf(s, t).some((i) => used.get(i) < specs.length && hit(i + '\n' + resolveImport(s, i)));
  });
  return { specs: picked, all: picked.length === specs.length, words };
}

// The unit runs and the chosen specs, run apart (so a failing unit run does
// not hide the specs), as one result. A playwright e2e runs on the browser
// engine/browser.js resolves for the app's own playwright (once per run:
// suites.e2eBrowser), through a wrapper config: the exact build it wants
// when installed, else a recorded fallback or install. When none can be had,
// or the runner still cannot launch one, the specs are not run from then on
// (suites.e2eOff): `e2e` says "not run (no browser: ...)", never passed.
export function runSuites(dir, suites, specs, { log = null, ...opts } = {}) {
  const as = (i) => (log ? { ...opts, log: log.replace(/(\.log)?$/, `-${i}.log`) } : opts);
  const runs = suites.unit.map((c, i) => runTests(dir, c, as(`unit${i + 1}`)));
  let e2e = suites.e2eOff ?? (specs.length ? null : 'no spec reaches the change');
  if (!e2e && suites.e2eBrowser === undefined) {
    suites.e2eBrowser = PW_CONFIGS.some((c) => existsSync(join(dir, c))) ? resolveBrowser({ projectDir: dir }) : null;
    if (suites.e2eBrowser && !suites.e2eBrowser.ok) e2e = suites.e2eOff = suites.e2eBrowser.label;
  }
  if (!e2e) {
    const args = (extra) => (specs.length === suites.e2e.specs.length && !extra.length ? suites.e2e.script : `${suites.e2e.script} -- ${[...extra, ...specs].join(' ')}`);
    const b = suites.e2eBrowser;
    const r = b ? withBrowserConfig(dir, b.launch, (config) => runTests(dir, args(['--config', config]), as('e2e'))) : runTests(dir, args([]), as('e2e'));
    if (r.browserMissing) e2e = suites.e2eOff = `not run (no browser: the runner could not launch ${b ? b.browser : 'its browser'}${r.missing ? `, ${r.missing}` : ''})`;
    else {
      runs.push(r);
      e2e = `${specs.length} of ${suites.e2e.specs.length} specs${b ? ` on ${b.label}` : ''}${r.skipped?.length ? `; not run (no browser: only chromium resolved): project${r.skipped.length > 1 ? 's' : ''} ${r.skipped.join(', ')}` : ''}`;
    }
  }
  const failing = runs.some((r) => !r.ok && !r.failing) ? null : runs.flatMap((r) => r.failing ?? []);
  return { ok: runs.every((r) => r.ok), passed: runs.reduce((n, r) => n + (r.passed ?? 0), 0), unreadable: runs.filter((r) => !r.ok && !r.failing).map((r) => r.tail.split('\n')[0]), seconds: runs.reduce((a, r) => a + r.seconds, 0), tail: runs.filter((r) => !r.ok).map((r) => r.tail).join('\n') || runs.at(-1)?.tail || '', failing, specs: /^\d+ of \d+ specs/.test(e2e) ? specs.length : 0, e2e };
}

const PW_CONFIGS = ['playwright.config.ts', 'playwright.config.mjs', 'playwright.config.js'];


// A wrapper config beside the repository's (so its relative paths hold) that
// extends it and launches `browser` in every chromium project; projects of
// another browser are left out and named on stderr ("wrkr-e2e skipped:"),
// so their specs say not run. Removed after the run: the copy stays as it was.
export function withBrowserConfig(dir, browser, run) {
  const base = PW_CONFIGS.find((c) => existsSync(join(dir, c)));
  const name = `.wrkr-e2e.config.${base.split('.').pop()}`;
  const sub = JSON.stringify(browser.executablePath ? { launchOptions: { executablePath: browser.executablePath } } : { channel: browser.channel });
  writeFileSync(join(dir, name), `// wrkr: the repository's playwright config, run on an installed browser (removed after the run).
import base from './${base.endsWith('.ts') ? base.slice(0, -3) : base}';
const sub = ${sub};
const kind = (p) => p.use?.browserName ?? p.use?.defaultBrowserType ?? base.use?.browserName ?? 'chromium';
const put = (use = {}) => ({ ...use, ...sub, ...(sub.launchOptions && { launchOptions: { ...use.launchOptions, ...sub.launchOptions } }) });
const projects = base.projects?.length ? base.projects : null;
const skipped = projects ? projects.filter((p) => kind(p) !== 'chromium').map((p) => p.name ?? kind(p)) : [];
if (skipped.length) console.error('wrkr-e2e skipped: ' + skipped.join(', '));
export default { ...base, use: put(base.use), ...(projects && { projects: projects.filter((p) => kind(p) === 'chromium').map((p) => ({ ...p, use: put(p.use) })) }) };
`);
  const remove = () => rmSync(join(dir, name), { force: true });
  let r;
  try { r = run(name); } catch (e) { remove(); throw e; }
  if (typeof r?.then === 'function') return r.finally(remove);
  remove();
  return r;
}

// Screenshot each page (full page, capped) and the boxes of the given
// elements on it (by their rendered opening tag). A page key of an explored
// state is opened in its world (`states`, fix/prove.js openKey).
export async function shoot(serverUrl, pages, viewport, excerptsByPage, { states = null } = {}) {
  const browser = await chromium.launch(launchOptions());
  const out = {};
  try {
    for (const key of pages) {
      const { page, close } = await openKey(browser, serverUrl, key, { viewport, states, contextOptions: { reducedMotion: 'reduce' } });
      try {
        await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' }).catch(() => {});
        const boxes = await page.evaluate((excerpts) => {
          const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim();
          const strip = (open) => open.replace(/\s(aria-[\w-]+|alt|role|for|id|style|class|lang|title|tabindex|autocomplete)="[^"]*"/g, '');
          const out = [];
          for (const ex of excerpts) {
            const want = strip(ex.slice(0, ex.indexOf('>') + 1));
            const tag = /^<([\w-]+)/.exec(want)?.[1];
            if (!tag) continue;
            for (const el of document.getElementsByTagName(tag)) {
              const h = clean(el.outerHTML);
              if (strip(h.slice(0, h.indexOf('>') + 1)) !== want) continue;
              const r = el.getBoundingClientRect();
              out.push({ x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height });
            }
          }
          return out;
        }, excerptsByPage[key] ?? []);
        const height = Math.min(4000, await page.evaluate(() => document.documentElement.scrollHeight));
        const buf = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: viewport.width, height } });
        out[key] = { png: PNG.sync.read(buf), boxes };
      } finally { await close(); }
    }
  } finally { await browser.close(); }
  return out;
}

// Changed pixels outside the (padded) element boxes of either side. `n` is
// a second capture of the unmodified app: pixels that differ between the two
// (a clock, a carousel, random data) are noise and not counted; a page whose
// height differs between them is unstable and not judged.
export function visualDiff(a, b, n, { pad = 6, tolerance = 32 } = {}) {
  const res = {};
  const differs = (P, Q, x, y) => { const i = (y * P.width + x) * 4, j = (y * Q.width + x) * 4; return Math.abs(P.data[i] - Q.data[j]) + Math.abs(P.data[i + 1] - Q.data[j + 1]) + Math.abs(P.data[i + 2] - Q.data[j + 2]) > tolerance; };
  for (const key of Object.keys(a)) {
    if (!b[key]) { res[key] = { error: 'not captured after' }; continue; }
    const A = a[key].png, B = b[key].png, N = n?.[key]?.png;
    if (N && N.height !== A.height) { res[key] = { unstable: true }; continue; }
    const w = Math.min(A.width, B.width), h = Math.min(A.height, B.height);
    const boxes = [...a[key].boxes, ...b[key].boxes].map((r) => ({ x0: r.x - pad, y0: r.y - pad, x1: r.x + r.w + pad, y1: r.y + r.h + pad }));
    let changed = 0, outside = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!differs(A, B, x, y) || (N && differs(A, N, x, y))) continue;
      changed++;
      if (!boxes.some((r) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1)) outside++;
    }
    const heightChanged = A.height !== B.height;
    res[key] = { pixels: w * h, changed, outside, outsidePct: +(100 * outside / (w * h)).toFixed(3), heightChanged };
  }
  return res;
}

// A page regressed visually when more than 0.1% of it changed outside the fixed elements, or its height changed.
export const visualRegressed = (d) => Object.entries(d).filter(([, v]) => v.error || v.outsidePct > 0.1 || v.heightChanged).map(([k, v]) => ({ page: k, ...v }));
