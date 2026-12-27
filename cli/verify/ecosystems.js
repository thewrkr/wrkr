// Ecosystem registry — makes the surface engine handle EVERY product type, not just
// JS/Node. verify's value is "see every surface of every product": the drive/diff/
// report logic (surfaces.js, drivers/cli.js, drivers/library.js) is language-agnostic,
// and this file is the ONLY place a language lives. Each ecosystem says, from a dir's
// manifest: which CLI and library surfaces it exposes, how to LAUNCH a CLI (the argv
// prefix the driver's invocations append to), and how to run a library's TESTS.
//
// Adding a language = adding one entry here; no driver changes. Web/GUI/API surfaces
// are detected in surfaces.js (framework deps / Electron / Dockerfile) and already span
// languages via the Docker "world"; this registry is for the cli + library surfaces,
// which were JS-only before.
//
// Detection is lightweight and conservative (manifest presence + a marker/name), not a
// full manifest parser — enough to know a surface exists and how to run it.

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readProject } from '../../engine/project.js';

const read = (f) => { try { return readProject(dirname(f), f); } catch { return null; } };
const readJSON = (f) => { try { return JSON.parse(readProject(dirname(f), f)); } catch { return null; } };
const has = (dir, ...names) => names.some((n) => existsSync(join(dir, n)));
// crude TOML: a `name = "x"` under no table, and whether a [table] / [[array]] exists
const tomlName = (txt) => (txt && /(?:^|\n)\s*name\s*=\s*["']([^"']+)["']/.exec(txt)?.[1]) || null;
const tomlHas = (txt, section) => !!txt && new RegExp(`(^|\\n)\\s*\\[+\\s*${section.replace(/[.[\]]/g, '\\$&')}`, 'm').test(txt);

// Each ecosystem: id, the manifest(s) that mark it, and cli()/library() → surface(s) or [],
// where a cli surface carries run={cmd, baseArgs} and a library surface carries testCmd.
export const ECOSYSTEMS = [
  {
    id: 'node',
    manifests: ['package.json'],
    cli(dir) {
      const pkg = readJSON(join(dir, 'package.json'));
      if (!pkg?.bin) return [];
      const name = (pkg.name || '').replace(/^@[^/]+\//, '') || 'cli';
      const bins = typeof pkg.bin === 'string' ? { [name]: pkg.bin } : pkg.bin;
      return Object.entries(bins).map(([command, entry]) => ({ command, entry, run: { cmd: 'node', baseArgs: [entry] } }));
    },
    library(dir) {
      const pkg = readJSON(join(dir, 'package.json'));
      if (!pkg || pkg.bin) return []; // a bin is a CLI, not a library
      if (!(pkg.exports || pkg.main || pkg.module)) return [];
      return [{ testCmd: pkg.scripts?.test ? 'npm test' : null }];
    },
  },
  {
    id: 'rust',
    manifests: ['Cargo.toml'],
    cli(dir) {
      const txt = read(join(dir, 'Cargo.toml'));
      const name = tomlName(txt);
      const binNames = [...String(txt || '').matchAll(/\[\[bin\]\][^[]*?name\s*=\s*["']([^"']+)["']/gs)].map((m) => m[1]);
      const hasMain = existsSync(join(dir, 'src', 'main.rs'));
      const cmds = binNames.length ? binNames : (hasMain && name ? [name] : []);
      return cmds.map((command) => ({ command, run: { cmd: 'cargo', baseArgs: ['run', '--quiet', '--bin', command, '--'] } }));
    },
    library(dir) {
      const txt = read(join(dir, 'Cargo.toml'));
      const isLib = existsSync(join(dir, 'src', 'lib.rs')) || tomlHas(txt, 'lib');
      return isLib ? [{ testCmd: 'cargo test' }] : [];
    },
  },
  {
    id: 'go',
    manifests: ['go.mod'],
    cli(dir) {
      const out = [];
      // cmd/<name>/main.go is the Go convention for multiple binaries
      const cmdDir = join(dir, 'cmd');
      if (existsSync(cmdDir)) {
        for (const name of safeReaddir(cmdDir)) if (existsSync(join(cmdDir, name, 'main.go')) || hasGoMain(join(cmdDir, name))) {
          out.push({ command: name, run: { cmd: 'go', baseArgs: ['run', `./cmd/${name}`] } });
        }
      }
      // a root main package
      if (!out.length && hasGoMain(dir)) {
        const name = goModule(dir)?.split('/').pop() || 'app';
        out.push({ command: name, run: { cmd: 'go', baseArgs: ['run', '.'] } });
      }
      return out;
    },
    library(dir) {
      // a Go module with package code but no main → a library; run its tests
      return (existsSync(join(dir, 'go.mod')) && !hasGoMain(dir) && !existsSync(join(dir, 'cmd')))
        ? [{ testCmd: 'go test ./...' }] : [];
    },
  },
  {
    id: 'python',
    manifests: ['pyproject.toml', 'setup.py', 'setup.cfg'],
    cli(dir) {
      const py = read(join(dir, 'pyproject.toml')) || '';
      const scripts = [...py.matchAll(/\[project\.scripts\][^[]*/gs)].flatMap((b) => [...b[0].matchAll(/(^|\n)\s*([\w-]+)\s*=/g)].map((m) => m[2]));
      if (scripts.length) return scripts.map((command) => ({ command, run: { cmd: command, baseArgs: [] } }));
      // console_scripts in setup.cfg/setup.py, or a __main__.py module
      const pkg = tomlName(py) || firstPkgDir(dir);
      if (pkg && existsSync(join(dir, pkg, '__main__.py'))) return [{ command: pkg, run: { cmd: 'python', baseArgs: ['-m', pkg] } }];
      return [];
    },
    library(dir) {
      const hasTests = existsSync(join(dir, 'tests')) || existsSync(join(dir, 'test')) || globPy(dir);
      const isPkg = has(dir, 'pyproject.toml', 'setup.py', 'setup.cfg') && !!firstPkgDir(dir);
      return isPkg && hasTests ? [{ testCmd: 'pytest -q' }] : [];
    },
  },
  {
    id: 'java',
    manifests: ['pom.xml', 'build.gradle', 'build.gradle.kts'],
    cli(dir) {
      const maven = existsSync(join(dir, 'pom.xml'));
      const gradle = has(dir, 'build.gradle', 'build.gradle.kts');
      const mainClass = /<mainClass>([^<]+)<\/mainClass>/.exec(read(join(dir, 'pom.xml')) || '')?.[1]
        || /mainClass\s*=\s*["']([^"']+)["']/.exec(read(join(dir, 'build.gradle')) || read(join(dir, 'build.gradle.kts')) || '')?.[1];
      if (!mainClass) return [];
      return [{ command: mainClass.split('.').pop(), run: maven ? { cmd: 'mvn', baseArgs: ['-q', 'exec:java'] } : { cmd: 'gradle', baseArgs: ['-q', 'run', '--args'] } }];
    },
    library(dir) {
      if (existsSync(join(dir, 'pom.xml'))) return [{ testCmd: 'mvn -q test' }];
      if (has(dir, 'build.gradle', 'build.gradle.kts')) return [{ testCmd: 'gradle -q test' }];
      return [];
    },
  },
  {
    id: 'ruby',
    manifests: ['Gemfile', '*.gemspec'],
    cli(dir) {
      const binDir = ['exe', 'bin'].map((b) => join(dir, b)).find(existsSync);
      if (!binDir) return [];
      return safeReaddir(binDir).filter((f) => !f.endsWith('.bat') && !['setup', 'console'].includes(f))
        .map((command) => ({ command, run: { cmd: 'ruby', baseArgs: [join(binDir, command)] } }));
    },
    library(dir) {
      const isGem = gemspecIn(dir) && existsSync(join(dir, 'lib'));
      if (!isGem) return [];
      const testCmd = existsSync(join(dir, 'Rakefile')) ? 'rake test' : (existsSync(join(dir, 'spec')) ? 'rspec' : null);
      return [{ testCmd }];
    },
  },
  {
    id: 'dotnet',
    manifests: ['*.csproj', '*.fsproj'],
    cli(dir) {
      const proj = projIn(dir);
      if (!proj) return [];
      const txt = read(join(dir, proj)) || '';
      if (!/<OutputType>\s*Exe\s*<\/OutputType>/i.test(txt)) return [];
      return [{ command: proj.replace(/\.(cs|fs)proj$/, ''), run: { cmd: 'dotnet', baseArgs: ['run', '--project', dir, '--'] } }];
    },
    library(dir) {
      const proj = projIn(dir);
      if (!proj) return [];
      const txt = read(join(dir, proj)) || '';
      const isTest = /<IsTestProject>\s*true|Microsoft\.NET\.Test\.Sdk|xunit|nunit/i.test(txt);
      const isLib = !/<OutputType>\s*Exe/i.test(txt);
      return isLib ? [{ testCmd: isTest ? 'dotnet test' : 'dotnet test' }] : [];
    },
  },
];

// ---- helpers ----
function safeReaddir(d) { try { return readdirSync(d); } catch { return []; } }
function hasGoMain(dir) {
  for (const f of safeReaddir(dir)) if (f.endsWith('.go')) { const t = read(join(dir, f)); if (t && /^\s*package\s+main\b/m.test(t) && /func\s+main\s*\(/.test(t)) return true; }
  return false;
}
function goModule(dir) { return /^\s*module\s+(\S+)/m.exec(read(join(dir, 'go.mod')) || '')?.[1] || null; }
function firstPkgDir(dir) {
  for (const n of safeReaddir(dir)) { try { if (existsSync(join(dir, n, '__init__.py'))) return n; } catch { /* skip */ } }
  return null;
}
function globPy(dir) { return safeReaddir(dir).some((f) => /^test_.*\.py$|_test\.py$/.test(f)); }
function gemspecIn(dir) { return safeReaddir(dir).find((f) => f.endsWith('.gemspec')) || null; }
function projIn(dir) { return safeReaddir(dir).find((f) => /\.(cs|fs)proj$/.test(f)) || null; }

/** The ecosystems whose manifest is present in `dir`. */
export function ecosystemsInDir(dir) {
  return ECOSYSTEMS.filter((e) => e.manifests.some((m) => m.includes('*') ? safeReaddir(dir).some((f) => new RegExp(`^${m.replace('.', '\\.').replace('*', '.*')}$`).test(f)) : existsSync(join(dir, m))));
}

/** Every CLI surface in `dir`, across the ecosystems present, tagged with ecosystem + run command. */
export function cliSurfacesIn(dir, workspace) {
  return ecosystemsInDir(dir).flatMap((e) => e.cli(dir).map((s) => ({ kind: 'cli', ecosystem: e.id, workspace, dir, ...s })));
}

/** Every library surface in `dir` that has a runnable test command, tagged with ecosystem + testCmd. */
export function librarySurfacesIn(dir, workspace) {
  return ecosystemsInDir(dir).flatMap((e) => e.library(dir).filter((s) => s.testCmd).map((s) => ({ kind: 'library', ecosystem: e.id, workspace, dir, ...s })));
}
