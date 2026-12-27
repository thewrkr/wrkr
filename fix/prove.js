// Proof: a fix counts as working only when it was measured. The repository
// is copied, built and served twice or more (as it is, and with fixes
// applied) and checked by the same scanner on the same pages:
//   - the finding is gone: the delta machinery (cli/store.js) classifies it
//     "fixed", which it only does when a page it was on was re-checked with
//     every check completing;
//   - nothing regressed: for every (rule, page) checked cleanly both times,
//     the number of findings after is at most the number before minus the
//     findings claimed fixed there. Fingerprints include accessible names,
//     so a renamed element is counted, not trusted: a finding that only
//     changed its fingerprint shows up as a regression and the fix is
//     rejected.
// When the whole set regresses, each patch unit is measured on its own to
// find the culprit; the delivered set is then measured again as delivered.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { filesForAI, filesForPage, projectEnv, readProject, writeProject } from '../engine/project.js';
import { scan, pageKey } from '../cli/scan.js';
import { loadPage, asLoaded, explored } from '../cli/states.js';
import { applyEdits } from './plan.js';
import { isOutputDir } from './source.js';

const COPY_SKIP = new Set(['node_modules', '.git', '.wrkr', 'wrkr-report', 'wrkr-fix', 'dist', 'build', 'out', '.svelte-kit', '.angular', '.next', '.nuxt', '.output', '.cache', 'coverage']);
const TEST_OUTPUT = new Set(['playwright-report', 'test-results', 'blob-report', '.nyc_output']);
const SERVER = fileURLToPath(new URL('../builder/static-server.mjs', import.meta.url));

// Without a build the pages are the repository's own files, and a page can ask for any of them: the copy gets only what git
// has. A build may need more (its .env). -> what was left out for that
export function copyRepo(repo, dir, build) {
  const door = filesForAI(repo), left = [];
  const gives = (src) => { const rel = relative(repo, src), ok = build || door.file(rel); if (!ok) left.push(rel.replace(/\\/g, '/')); return ok; };
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const n of readdirSync(repo)) {
    if (COPY_SKIP.has(n) || isOutputDir(join(repo, n))) continue;
    cpSync(join(repo, n), join(dir, n), { recursive: true, verbatimSymlinks: !build, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src.slice(repo.length)) && !isOutputDir(src) && gives(src) });
  }
  // Installed dependencies are linked, not copied (a junction on Windows needs no privileges).
  if (existsSync(join(repo, 'node_modules'))) symlinkSync(resolve(repo, 'node_modules'), join(dir, 'node_modules'), 'junction');
  return left;
}

// A hash of the files copyRepo copies (paths and contents; line endings as they are):
// the same for a repository and an unmodified copy of it, whatever was built
// or tested in the copy (a test run's reports: playwright-report, test-results).
export function sourceHash(dir, build = true) {
  const gives = build ? () => true : filesForAI(dir).file;
  const h = createHash('sha256');
  const walk = (rel) => {
    for (const d of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if ((!rel && (COPY_SKIP.has(d.name) || TEST_OUTPUT.has(d.name))) || d.name === 'node_modules' || d.name === '.git' || isOutputDir(join(dir, r))) continue;
      if (d.isDirectory()) walk(r);
      else if (d.isFile() && gives(r)) h.update(`${r}\0`).update(readFileSync(join(dir, r))).update('\0');
    }
  };
  walk('');
  return h.digest('hex');
}

export function buildCommand(repo) {
  const pkgFile = join(repo, 'package.json');
  if (!existsSync(pkgFile)) return null;
  const pkg = JSON.parse(readProject(repo, pkgFile));
  return pkg.scripts?.build ? 'npm run build' : null;
}

export function serveDir(dir, given) {
  if (given) return join(dir, given);
  for (const d of ['dist', 'build', 'out', '_site', 'www']) {
    const p = join(dir, d);
    if (existsSync(join(p, 'index.html'))) return p;
    // Angular: dist/<project>/browser
    if (d === 'dist' && existsSync(p)) for (const sub of readdirSync(p)) for (const leaf of ['browser', '']) if (existsSync(join(p, sub, leaf, 'index.html'))) return join(p, sub, leaf);
  }
  return dir;
}

const freePort = () => new Promise((ok, no) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }).on('error', no); });

// Served in this process (the same rules as builder/static-server.mjs: SPA fallback for paths
// without an extension). A fix run measures many copies; a node child per copy failed on a
// loaded Windows machine (exit 0xC000026B, DLL init failed) and cost memory for nothing.
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json', '.txt': 'text/plain',
};

// What it gives: engine/project.js filesForPage (ours: a copy wrkr made). `kept` says what a page asked for and did not get.
export async function serve(root, ours = false) {
  const { readFile, stat } = await import('node:fs/promises');
  const { extname, normalize } = await import('node:path');
  const gives = filesForPage(root, ours), kept = new Set();
  const give = (path) => { const p = gives(path); if (!p && path !== '.' && existsSync(join(root, path))) kept.add(path.replace(/\\/g, '/')); return p; };
  const server = createHttpServer(async (req, res) => {
    try {
      const path = join('.', normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, ''));
      let file = give(path);
      if (file && (await stat(file)).isDirectory()) file = give(join(path, 'index.html'));
      else if (!file && !extname(path)) file = give('index.html'); // the page is not told whether it is there
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((ok, no) => server.listen(0, '127.0.0.1', ok).on('error', no));
  const { port } = server.address();
  const said = () => (kept.size ? `The page asked for ${kept.size} file${kept.size > 1 ? 's' : ''} it did not get: ${[...kept][0]}${kept.size > 1 ? ' and others' : ''}. Git does not have ${kept.size > 1 ? 'them' : 'it'} here, or the way there leads out of the folder. To check the site with everything, start it yourself and give wrkr accessibility its address.` : '');
  return { url: `http://127.0.0.1:${port}/`, kept: said, close: () => { server.close(); server.closeAllConnections(); } };
}

// Build one working copy (when there is a build); throws "build failed …".
export function buildCopy(dir, { build, serveSubdir, log = () => {} }) {
  if (!build) return;
  log(`  build: ${build}`);
  try { execSync(build, { cwd: dir, stdio: 'pipe', timeout: 15 * 60_000, env: projectEnv({ CI: '1', BROWSER: 'none' }) }); } catch (e) {
    const out = `${e.stderr ?? ''}${e.stdout ?? ''}`.trim();
    throw new Error(`build failed in ${dir}: ${e.signal ? `killed by ${e.signal}` : `exit ${e.status}`}${out ? `: ${out.slice(-1500)}` : ' (no output)'}`);
  }
  // Some builds fail and still exit 0 (takenote's webpack on a newer
  // Node). The copy starts without build output, so no output now means
  // the build did not run: serving the source tree would measure the wrong app.
  if (!serveSubdir && serveDir(dir) === dir && !existsSync(join(dir, 'index.html'))) throw new Error(`build failed in ${dir}: \`${build}\` exited 0 but wrote no servable output (no index.html in dist/, build/, out/, …)`);
  if (serveSubdir && !existsSync(join(dir, serveSubdir))) throw new Error(`build failed in ${dir}: \`${build}\` exited 0 but ${serveSubdir}/ does not exist`);
}

// Build (if there is a build) and serve one working copy; scan the given
// page paths; return the report and the store it was recorded in.
// With `states` (an exploration's states.json, engine/state/explore.js), each
// page is checked as loaded and in every explored state of its route (signed
// in, a variant, ...), each opened in its world on this build: the same
// mocked answers, stored login and session (cli/states.js explored). `paths`
// are page keys: '/route' as loaded, '/route @state' in a state. Before: the
// paths given and every explored route. `exact` (after a fix): exactly the
// keys given, the proof's scope (report.asked; evaluate judges only those).
export async function measure(dir, { build, serveSubdir, paths, pages, outDir, storeDir, viewport, log, states = null, exact = false }) {
  buildCopy(dir, { build, serveSubdir, log });
  const server = await serve(serveDir(dir, serveSubdir), true);
  try {
    const at = (p) => new URL(p.split(' @')[0].replace(/^\//, ''), server.url).href;
    let urls = [...new Set(paths.map(at))];
    let provider = asLoaded;
    let cap = pages ?? urls.length;
    // Explored states with the same id (same route and world, kept twice by
    // the explorer: vue3 has 292 states, 214 ids) are checked once; the result
    // counts once per state (page record and finding occurrences repeated), as
    // a baseline that checked each one counts it.
    const copies = new Map();
    if (states) {
      const ex = explored(states, { app: server.url });
      const keys = new Set(paths);
      provider = {
        name: 'fix',
        states: async (url) => {
          const out = [], seen = new Map();
          for (const st of [...(await asLoaded.states(url)), ...(await ex.states(url))]) {
            const k = pageKey(url, st.id);
            if (exact && !keys.has(k)) continue;
            seen.set(k, (seen.get(k) ?? 0) + 1);
            if (seen.get(k) === 1) out.push(st);
          }
          for (const [k, c] of seen) copies.set(k, c);
          return out;
        },
      };
      // (The explored routes come on top of the pages asked for.)
      if (!exact) { const more = ex.urls().filter((u) => !urls.includes(u)); urls = [...urls, ...more]; cap += more.length; }
    }
    const { report } = await scan({ url: urls[0], urls, pages: cap, viewport, outDir, formats: ['json', 'html'], storeDir, provider, log: () => {}, target: dir, checkOptions: { bestPractice: true } });
    const n = (k) => copies.get(k) ?? 1;
    if ([...copies.values()].some((c) => c > 1)) {
      report.pages = report.pages.flatMap((p) => Array(n(p.key)).fill(p));
      for (const f of report.findings) f.occurrences = f.occurrences.flatMap((o) => Array(n(o.page)).fill(o));
      report.statesCheckedOnce = [...copies].filter(([, c]) => c > 1).length;
      // (On disk as counted: a later run reuses this measurement from there.)
      writeProject(process.cwd(), join(outDir, 'report.json'), JSON.stringify(report, null, 1));
    }
    report.servedAt = server.url;
    if (exact) report.asked = paths;
    return report;
  } finally {
    server.close();
    if (server.kept()) log(server.kept());
  }
}

// Facts the fixers need from the running app that the report doesn't hold:
// the effective background behind a contrast failure, and the page text for
// the language.
export async function probeFindings(report, findings, { serverUrl, states = null }) {
  const want = findings.filter((f) => /contrast/.test(f.rule) || /html-has-lang|html-lang-valid/.test(f.rule));
  if (!want.length) return {};
  const out = {};
  const browser = await chromium.launch(launchOptions());
  try {
    const byKey = new Map();
    for (const f of want) { const k = f.occurrences[0].page; byKey.set(k, [...(byKey.get(k) ?? []), f]); }
    for (const [key, fs] of byKey) {
      let opened = null;
      try {
        // Opened the way the scanner opens it (network quiet; a state in its
        // world), or elements an app renders from fetched data are not there yet.
        opened = await openKey(browser, serverUrl, key, { viewport: report.run.viewport, states });
        const { page } = opened;
        for (const f of fs) {
          out[f.fingerprint] = await page.evaluate(([excerpt, isLang]) => {
            if (isLang) return { text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 5000) };
            const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim();
            const open = excerpt.slice(0, excerpt.indexOf('>') + 1);
            const tag = /^<([\w-]+)/.exec(open)?.[1];
            const els = tag ? [...document.getElementsByTagName(tag)].filter((e) => clean(e.outerHTML).startsWith(open)) : [];
            if (!els.length) return { why: 'element not found on a fresh load' };
            const parse = (s) => { const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(s); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] } : null; };
            const bgs = new Set();
            for (const el of els) {
              let bg = null;
              for (let e = el; e; e = e.parentElement) {
                const cs = getComputedStyle(e);
                if (cs.backgroundImage !== 'none') return { why: `a background image or gradient on <${e.tagName.toLowerCase()}>` };
                const c = parse(cs.backgroundColor);
                if (c && c.a > 0) {
                  if (c.a < 1) return { why: `a translucent background on <${e.tagName.toLowerCase()}>` };
                  bg = c; break;
                }
              }
              bg ??= { r: 255, g: 255, b: 255, a: 1 };
              bgs.add(JSON.stringify(bg));
            }
            if (bgs.size > 1) return { why: 'the same markup sits on different backgrounds' };
            return { bg: JSON.parse([...bgs][0]) };
          }, [f.evidence.excerpt, /lang/.test(f.rule)]);
        }
      } catch (e) {
        for (const f of fs) out[f.fingerprint] ??= { why: `page did not load for probing: ${e.message.split('\n')[0]}` };
      } finally {
        await opened?.close();
      }
    }
  } finally {
    await browser.close();
  }
  return out;
}

// A page key ('/route', or '/route @state' for an explored state) opened on
// the build served at serverUrl, in a browser context of its own (a state's
// world lives in its context: routes, stored login, cookies). Without the
// exploration a state key opens as its route, loaded.
export async function openKey(browser, serverUrl, key, { viewport, states = null, contextOptions = {} }) {
  const context = await browser.newContext({ viewport, ...contextOptions });
  try {
    const [path, id] = key.split(' @');
    const st = id && states ? explored(states, { app: serverUrl }).all.find((x) => x.id === id) : null;
    if (id && states && !st) throw new Error(`state ${id} of ${path} is not in the exploration given`);
    const { page, replay } = st ? await st.open(context) : await loadPage(context, new URL(path.replace(/^\//, ''), serverUrl).href);
    return { page, replay, close: () => context.close() };
  } catch (e) {
    await context.close();
    throw e;
  }
}

const cleanPages = (r) => new Set(r.pages.filter((p) => p.status === 'ok' && !p.checkErrors.length).map((p) => p.key));
function buckets(r) {
  const b = new Map();
  for (const f of r.findings) for (const o of f.occurrences) { const k = `${f.rule}\u0000${o.page}`; b.set(k, (b.get(k) ?? 0) + 1); }
  return b;
}

// The element a finding is about, as markup, without the attributes a fix
// may have set (so the same element is recognised after its fix).
const SET_BY_FIXES = ['aria-label', 'alt', 'for', 'id', 'style', 'role', 'lang', 'autocomplete'];
const identity = (f) => {
  const ex = f.evidence?.excerpt ?? '';
  const open = ex.slice(0, ex.indexOf('>') + 1);
  return `${f.rule}\u0000${SET_BY_FIXES.reduce((s, a) => s.replace(new RegExp(`\\s${a}="[^"]*"`, 'g'), ''), open)}\u0000${ex.slice(open.length, open.length + 80)}`;
};

// Compare a measurement with fixes applied against the baseline.
// A finding is gone when no finding of its rule on its pages is about the
// same element any more, and one of its pages was re-checked cleanly. (Not
// by fingerprint alone: a fix may change what the fingerprint is made of,
// e.g. the accessible name in the locator.)
export function evaluate(before, after, fixes) {
  const clean = cleanPages(before);
  const cleanAfter = cleanPages(after);
  const still = new Set();
  for (const f of after.findings) for (const o of f.occurrences) still.add(`${identity(f)}\u0000${o.page}`);
  const isGone = (fp) => {
    const f = before.findings.find((x) => x.fingerprint === fp);
    const pages = f.occurrences.map((o) => o.page);
    return pages.some((p) => cleanAfter.has(p)) && !pages.some((p) => still.has(`${identity(f)}\u0000${p}`));
  };
  const gone = new Set(fixes.filter((fx) => isGone(fx.fingerprint)).map((fx) => fx.fingerprint));
  const claims = new Map();
  for (const fx of fixes) if (gone.has(fx.fingerprint)) {
    const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
    for (const o of f.occurrences) { const k = `${f.rule}\u0000${o.page}`; claims.set(k, (claims.get(k) ?? 0) + 1); }
  }
  const b0 = buckets(before), b1 = buckets(after);
  const regressions = [];
  for (const [k, n1] of b1) {
    const [rule, page] = k.split('\u0000');
    if (!clean.has(page) || !cleanAfter.has(page)) continue;
    const excess = n1 - ((b0.get(k) ?? 0) - (claims.get(k) ?? 0));
    if (excess > 0) regressions.push({ rule, page, excess, findings: after.findings.filter((f) => f.rule === rule && f.delta === 'new' && f.occurrences.some((o) => o.page === page)).map((f) => ({ fingerprint: f.fingerprint, locator: f.locator })) });
  }
  // A page that checked cleanly before but not after is not a measurement of
  // anything. (Of the pages the after-measure was asked to check: with
  // explored states it checks a scope, not every state; measure's `asked`.)
  const asked = after.asked ? new Set(after.asked) : null;
  const lost = [...clean].filter((p) => (!asked || asked.has(p)) && !cleanAfter.has(p));
  return { gone, regressions, lost };
}

export function writeJson(file, v) { writeFileSync(file, JSON.stringify(v, null, 1)); }
export { applyEdits };
