// Where the app's code is read from, best first:
//   sourceMaps(url): the original files a deployed app ships in its source
//     maps' sourcesContent (every script chunk the entry page loads or names).
//   repository(dir): a checkout of the app's source.
//   bundle(url): the served scripts themselves (minified), when there is
//     nothing better. Property names survive minification; types don't.
// Each yields { path, text } and says how it got them.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { projectFile } from '../project.js';

const CODE = /\.(m?[jt]sx?|cjs|vue|svelte)$|\.component\.html$/;
// Not the app: tests, stories, mocks, declarations of other packages, build output.
const SKIP_FILE = /(\.test\.|\.spec\.|\.stories\.|\.story\.|__tests__|__mocks__|\/test\/|\/tests\/|\/e2e\/|\/cypress\/|\.config\.)/;
const SKIP_DIR = new Set(['node_modules', 'dist', 'build', '.git', '.nuxt', '.next', '.svelte-kit', 'coverage', 'public', 'vendor']);
// Library code inside a source map: read only for declared types.
export const LIBRARY = /node_modules|\/vite\/|webpack\/runtime|\(webpack\)|vite-browser-external/;

export function* repository(dir) {
  const walk = function* (d) {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (!projectFile(dir, p)) continue;
      const s = statSync(p);
      if (s.isDirectory()) { if (!SKIP_DIR.has(name) && !name.startsWith('.')) yield* walk(p); continue; }
      const rel = relative(dir, p).replace(/\\/g, '/');
      if (CODE.test(name) && !SKIP_FILE.test(`/${rel}`) && s.size < 2_000_000) yield { path: rel, text: readFileSync(p, 'utf8') };
    }
  };
  yield* walk(dir);
}

const get = (url) => fetch(url).then((r) => (r.ok ? r.text() : null)).catch(() => null);

// The entry page's scripts, and every chunk they name, same origin, breadth first.
async function scripts(appUrl, limit = 400) {
  const html = (await get(appUrl)) ?? '';
  const queue = [...html.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/g), ...html.matchAll(/<link[^>]*rel=["']modulepreload["'][^>]*href=["']([^"']+)["']/g)].map((m) => new URL(m[1], appUrl).href);
  const seen = new Set(queue);
  const out = [];
  const origin = new URL(appUrl).origin;
  while (queue.length && out.length < limit) {
    const url = queue.shift();
    const text = await get(url);
    if (!text || /^\s*</.test(text)) continue; // (an HTML fallback page, not a script)
    out.push({ url, text });
    for (const m of text.matchAll(/["'`]((?:\.{0,2}\/)?[\w./-]*?[\w-]+\.m?js)["'`]/g)) {
      let u;
      try { u = new URL(m[1], url); } catch { continue; }
      if (u.origin !== origin || seen.has(u.href) || !/\.m?js$/.test(u.pathname)) continue;
      seen.add(u.href);
      queue.push(u.href);
    }
  }
  return out;
}

export async function sourceMaps(appUrl) {
  const files = new Map();
  let maps = 0;
  const chunks = await scripts(appUrl);
  await Promise.all(chunks.map(async ({ url, text }) => {
    const ref = text.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
    let map = null;
    try {
      if (ref?.startsWith('data:')) map = JSON.parse(Buffer.from(ref.split(',')[1], 'base64').toString());
      else { const t = await get(ref ? new URL(ref, url).href : `${url}.map`); if (t && /^\s*\{/.test(t)) map = JSON.parse(t); }
    } catch {}
    if (!map?.sourcesContent) return;
    maps++;
    map.sources.forEach((s, i) => {
      const text = map.sourcesContent[i];
      if (!text || files.has(s)) return;
      // (Paths as the build named them: ../../src/App.tsx -> src/App.tsx.)
      files.set(s, { path: s.replace(/^(\.\.\/|\.\/|webpack:\/\/\/?|[\w-]+:\/\/\/?)+/, ''), text, library: LIBRARY.test(s) });
    });
  }));
  return { files: [...files.values()], chunks: chunks.length, maps };
}

export async function bundle(appUrl) {
  const chunks = await scripts(appUrl);
  return { files: chunks.map(({ url, text }) => ({ path: new URL(url).pathname, text, library: false })), chunks: chunks.length };
}
