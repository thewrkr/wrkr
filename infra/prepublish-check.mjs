// Run by `npm publish` (prepublishOnly). Refuses a publish that would ship something broken:
// a README placeholder, or a dependency on a local file. thewrkr is one self-contained package
// (the config, review and security engines are folded in and resolved through the "imports" map),
// so it must carry no file:/link: dependency; the optional @thewrkr/security-<platform> binary
// packages are pinned to their registry version, not a local path.
// `npm publish --dry-run` only warns, so the package contents can be checked any time.
// It also packs the package (dry run) and follows every import from the entry points: a file a
// command loads that is not in the tarball, or a package imported but not declared, stops the
// publish (infra/pack-closure.mjs). thewrkr@1.0.0 shipped without cli/verify/drivers/.
// And a clone has to get through `npm ci`: 1.0.0 to 1.0.2 did not, the lock file lacked our binary packages.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packClosure } from './pack-closure.mjs';

const dry = process.env.npm_config_dry_run === 'true';
const problems = [];
if (/(^|[^$]){{/.test(readFileSync('README.md', 'utf8'))) problems.push('README.md still has a {{placeholder}}: fill it before publishing');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
  if (/^(file|link):/.test(spec)) problems.push(`${name} is "${spec}": publish it, then depend on its registry version`);
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const pack = JSON.parse(execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 }))[0];
const closure = packClosure({ root: process.cwd(), pkg, packed: new Set(pack.files.map((f) => f.path)) });
for (const m of closure.missing) problems.push(`${m.file} is loaded (by ${m.from}) but not in the package: add it to "files"`);
for (const u of closure.undeclared) problems.push(`${u.name} is imported (by ${u.from}) but not declared in dependencies`);
for (const u of closure.unresolved) problems.push(`${u.spec} (in ${u.from}) does not resolve to a file`);
for (const c of closure.computed) problems.push(`${c.from} imports a path worked out at run time (import(${c.spec}...)): name the file literally, or add it to COMPUTED_OK in infra/pack-closure.mjs with why`);
// The lock file: every dependency has its entry (npm says nothing of an optional one that is not on npm yet, and leaves
// it out), and npm ci takes it as it is, tried on a copy of the package files.
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
const absent = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.devDependencies }).filter((n) => !lock[`node_modules/${n}`]);
if (absent.length) problems.push(`package-lock.json has no entry for ${absent.join(', ')}: npm ci stops`);
const copy = mkdtempSync(join(tmpdir(), 'wrkr-lock-'));
copyFileSync('package-lock.json', join(copy, 'package-lock.json'));
for (const dir of ['', ...Object.values(lock).filter((p) => p.link).map((p) => p.resolved)]) { mkdirSync(join(copy, dir), { recursive: true }); copyFileSync(join(dir, 'package.json'), join(copy, dir, 'package.json')); }
const ci = spawnSync(npm, ['ci', '--dry-run', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: copy, encoding: 'utf8', shell: process.platform === 'win32' });
if (ci.status !== 0) problems.push(`npm ci does not work in a clone:\n${ci.stderr}`);
rmSync(copy, { recursive: true, force: true });
if (!problems.length) console.log(`prepublish-check: ${closure.reached.length} files reached from the entry points, all in the package (${pack.files.length} packed)`);
for (const p of problems) console.error(`${dry ? 'warning' : 'error'}: ${p}`);
if (problems.length && !dry) process.exit(1);
