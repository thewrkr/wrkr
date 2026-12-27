// wrkr map <app-url> [--routes file] [--out dir] [--session file] [--only r1,r2] [--relearn]
//
// Every route of a running app, rendered signed in with the data its own code
// asks for (engine/statemap/map.mjs), then scored: which routes render cleanly,
// which only broken, which not at all (engine/static/coverage-from-run.mjs).
// Without --routes, the routes are read from the app's own shipped bundles
// (engine/static/extract-routes.mjs) and written to <out>/routes.json.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownPlace, writeProject } from '../engine/project.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function mapCommand(argv, usage) {
  const url = argv[0];
  if (!url || url.startsWith('--')) usage('wrkr map needs the app\'s URL: wrkr map <app-url> [--routes file] [--out dir]');
  try { new URL(url); } catch { usage(`not a URL: ${url}`); }
  const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
  const out = opt('--out') ?? 'wrkr-map';
  for (const f of ['routes.json', 'states.json']) ownPlace(process.cwd(), join(out, f));
  let routes = opt('--routes');
  const pass = [...argv.slice(1)];
  if (!routes) {
    const { extractRoutes } = await import('../engine/static/extract-routes.mjs');
    const found = await extractRoutes(url);
    const denominator = [...found.routes, ...found.parameterized].map((r) => (r === '' ? '/' : r));
    if (!denominator.length) usage(`no routes found in ${url}'s bundles; give them with --routes <file> (a JSON list of paths)`);
    routes = join(out, 'routes.json');
    writeProject(process.cwd(), routes, JSON.stringify({ url: found.url, source: found.source, denominator }, null, 2));
    console.error(`${denominator.length} routes from the app's bundles (${found.source}), written to ${routes}`);
    pass.push('--routes', routes);
  }
  if (!pass.includes('--out')) pass.push('--out', out);
  const run = (script, args) => spawnSync(process.execPath, [join(ROOT, script), ...args], { stdio: 'inherit' }).status ?? 1;
  const status = run('engine/statemap/map.mjs', [url, ...pass]);
  const states = join(out, 'states.json');
  if (!existsSync(states)) process.exit(status || 1);
  process.exit(run('engine/static/coverage-from-run.mjs', [states, url, '--routes', routes]) || status);
}
