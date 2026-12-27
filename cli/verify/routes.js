// Which screens a change touches: changed files mapped to routes. File-based routing
// (Next.js pages/ and app/, SvelteKit, Nuxt, Remix, Astro, plain .html) maps directly; a changed
// component counts for the routes whose files import it (followed two levels up). What can't be
// mapped is left to the AI plan, which sees the diff and the app's pages.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { projectFile } from '../../engine/project.js';

const CODE = /\.(jsx?|tsx?|mjs|cjs|vue|svelte|astro|mdx?|html?)$/;
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', 'coverage', '.wrkr', 'out', '.output', 'vendor']);

/** The route a file serves under file-based routing, or null. `[id]` segments stay as patterns. */
export function routeOfFile(path) {
  const p = path.replace(/\\/g, '/');
  if (!CODE.test(p) || /(^|\/)(node_modules|__tests__|tests?)\//.test(p) || /\.(test|spec|stories)\./.test(p)) return null;
  let m = /^(?:.*\/)?(?:src\/)?app\/(.*?)(?:^|\/)?page\.(?:jsx?|tsx?|mdx?)$/.exec(p);
  if (m) return clean(m[1]);
  m = /^(?:.*\/)?src\/routes\/(.*?)\/?\+page(?:\.server)?\.(?:svelte|ts|js)$/.exec(p);
  if (m) return clean(m[1]);
  m = /^(?:.*\/)?(?:src\/)?pages\/(.+)\.(?:jsx?|tsx?|vue|astro|mdx?)$/.exec(p);
  if (m && !/^(_app|_document|_error|api\/)/.test(m[1])) return clean(m[1].replace(/(^|\/)index$/, ''));
  m = /^(?:.*\/)?app\/routes\/(.+)\.(?:jsx?|tsx?)$/.exec(p);
  if (m) return clean(m[1].replace(/\./g, '/').replace(/(^|\/)_index$/, '').replace(/\$(\w+)/g, '[$1]'));
  m = /^(?:public\/|static\/|site\/|www\/)?([^/]+(?:\/[^/]+)*)\.html?$/.exec(p);
  if (m && !/(^|\/)(node_modules|dist|build)\//.test(p)) return m[1] === 'index' ? '/' : `/${m[1].replace(/\/index$/, '/')}${/\/index$/.test(m[1]) ? '' : '.html'}`;
  return null;
}
const clean = (s) => `/${s.split('/').filter((x) => x && !/^\(.*\)$/.test(x) && !x.startsWith('@')).join('/')}`.replace(/\/+$/, '') || '/';

/** Does a route pattern (`/items/[id]`) match a path? */
export function matches(pattern, path) {
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = pattern.split('/').map((seg) => (/^\[\.\.\.\w+\]$/.test(seg) ? '.+' : /^\[\w+\]$/.test(seg) ? '[^/]+' : esc(seg))).join('/');
  return new RegExp(`^${body}/?$`).test(path.replace(/\/+$/, '') || '/');
}

function files(root, max = 4000) {
  const out = [];
  const walk = (d) => {
    if (out.length >= max) return;
    let names;
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      if (SKIP.has(n) || n.startsWith('.')) continue;
      const p = join(d, n);
      if (!projectFile(root, p)) continue;
      let s;
      try { s = statSync(p); } catch { continue; }
      if (s.isDirectory()) walk(p);
      else if (CODE.test(n) && s.size < 400_000) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** Files that import any of `targets` (repository paths), from import/require/import() specifiers. */
function importersOf(root, all, targets) {
  const stems = new Map(targets.map((t) => [t.replace(/\.[^.]+$/, '').replace(/\/index$/, ''), t]));
  const hits = new Map();
  for (const f of all) {
    const rel = relative(root, f).replace(/\\/g, '/');
    let src;
    try { src = readFileSync(f, 'utf8'); } catch { continue; }
    for (const m of src.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)|<script[^>]*\ssrc=["']([^"']+)["']/g)) {
      const spec = m[1] ?? m[2] ?? m[3] ?? (m[4] && !/^(https?:)?\/\//.test(m[4]) && !m[4].startsWith('/') && !m[4].startsWith('.') ? `./${m[4]}` : m[4]);
      let to;
      if (spec.startsWith('.')) to = join(dirname(rel), spec).replace(/\\/g, '/');
      else if (/^[@~]\//.test(spec)) to = `src/${spec.slice(2)}`;
      else if (spec.startsWith('/')) to = spec.slice(1);
      else continue;
      to = to.replace(/\.[^./]+$/, '').replace(/\/index$/, '');
      for (const cand of [to, to.replace(/^src\//, ''), `public/${to}`]) if (stems.has(cand)) hits.set(rel, stems.get(cand));
    }
  }
  return hits;
}

/**
 * Routes the changed files touch: [{ route, from, via? }], and the changed files no route was
 * found for (`unmapped`). Changed components are followed to the routes that import them.
 */
export function touchedRoutes(root, changed, { depth = 3 } = {}) {
  const routes = new Map();
  const add = (route, from, via) => { if (route && !routes.has(route)) routes.set(route, { route, from, ...(via ? { via } : {}) }); };
  const code = changed.filter((f) => f.status !== 'D' && CODE.test(f.path)).map((f) => f.path.replace(/\\/g, '/'));
  for (const p of code) add(routeOfFile(p), p);
  const mapped = new Set(code.filter((p) => routeOfFile(p)));
  // Each file reached is followed back to the changed file it came from.
  const origin = new Map(code.filter((p) => !routeOfFile(p)).map((p) => [p, p]));
  let frontier = [...origin.keys()];
  if (frontier.length) {
    const all = files(root);
    for (let level = 0; level < depth && frontier.length; level++) {
      const hits = importersOf(root, all, frontier);
      const next = [];
      for (const [importer, target] of hits) {
        const from = origin.get(target);
        const r = routeOfFile(importer);
        if (r) { add(r, from, importer); mapped.add(from); } else if (!origin.has(importer)) { origin.set(importer, from); next.push(importer); }
      }
      frontier = next;
    }
  }
  return { routes: [...routes.values()], unmapped: code.filter((p) => !mapped.has(p)) };
}

export const _test = { clean, importersOf };
