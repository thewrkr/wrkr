// What belongs to the project wrkr looks at, and what to the person who runs wrkr. Looking at a project
// starts nothing of it and sends nothing to an address only it names, until that person has said yes.
// Loaded before the first program is started (engine/env.js and the entry points import it first).
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readSettings, settingsFolder, writeSettings } from '../cli/ai/settings.js';

const WIN = process.platform === 'win32';
const real = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const inside = (p, dir) => { const r = relative(dir, p); return !isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`); };
// The folder on the way to this path that is dir, or null. One folder can have two names (macOS has /var for /private/var, a
// project can be reached through a link), so where the names say nothing, their real ends are compared.
function above(p, dir) {
  if (inside(resolve(p), resolve(dir))) return resolve(dir);
  const it = real(dir);
  for (let d = resolve(p); ; d = dirname(d)) { if (real(d) === it) return d; if (dirname(d) === d) return null; }
}
// Does this path lie in dir, by its name or by where it ends?
const liesIn = (p, dir) => above(p, dir) !== null || inside(real(p), real(dir));

// ---- what came with the project ----

/** Ask git about a folder: not steered by a GIT_* variable, and never by a bare repository that lies in the project. */
export function askGit(dir, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  return spawnSync('git', ['-c', 'safe.bareRepository=explicit', '-C', dir, ...args], { encoding: 'utf8', windowsHide: true, env, maxBuffer: 64 * 1024 * 1024 });
}

// What git calls this file, or the files it has in this folder, in any spelling: { at, names } from the top, null without a repository or git.
function gitNames(dir, name) {
  const where = askGit(dir, 'rev-parse', '--show-prefix');
  if (where.status !== 0) return null;
  const at = where.stdout.replace(/\r?\n$/, '') + name;
  const has = askGit(dir, 'ls-files', '-z', '--full-name', '--', `:(top,literal,icase)${at}`);
  return has.status === 0 ? { at, names: has.stdout.split('\0').filter(Boolean) } : null;
}

/** Did this file (or something in this folder) come with the project? true: git has it; false: it is only here; null: nobody can tell (no repository, no git). */
export function cameWithProject(dir, name) {
  const git = gitNames(dir, name); // in any spelling: where a disk does not tell .ENV from .env, both are the file that is read
  return git && git.names.length > 0;
}

// Does the project's git have this very file, or something in this folder? Git may spell it another way (a rename of case
// only), so the disk is asked whether both are the same: where .ENV and .env are two files, having the one says nothing
// about the other. The names count from the project's top: what another repository in its folder has is not the project's.
function gitHas(p, top) {
  const git = gitNames(dirname(p), basename(p)), depth = git?.at.split('/').length;
  const me = lstatSync(p, { bigint: true });
  return !!git && git.names.some((n) => {
    const it = lstatSync(join(top, ...n.split('/').slice(0, depth)), { bigint: true, throwIfNoEntry: false });
    return it?.ino === me.ino && it.dev === me.dev;
  });
}

/** Is this program the project's (name '': is anything in this folder)? It lies in the project, and npm or a Python environment put it there, or git has it. */
export function ofProject(dir, name, root) {
  if (!liesIn(dir, root)) return false;
  for (const [d, top] of [[resolve(dir), above(dir, root)], [real(dir), real(root)]]) {
    if (!top || !inside(d, top)) continue;
    const parts = relative(top, d).split(sep);
    if (parts.includes('node_modules') || parts.some((_, i) => existsSync(join(top, ...parts.slice(0, i), 'pyvenv.cfg'))) || existsSync(join(d, 'pyvenv.cfg'))) return true;
  }
  return cameWithProject(dir, name) === true;
}

// ---- what is read of it ----

const topOf = (dir) => { for (let d = resolve(dir); ; d = dirname(d)) { if (existsSync(join(d, '.git'))) return d; if (dirname(d) === d) return null; } };
const told = new Set();
// The outermost link on the way from a folder (null: from the start of the disk) to this path, or null.
const linkOn = (top, p) => { let link = null; for (let d = p; d !== top && d !== dirname(d); d = dirname(d)) if (lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink()) link = d; return link; };
// Every link on the way to this path, the ones behind another link too.
const linksOf = (p) => { const all = []; for (let l; (l = linkOn(null, p)); p = resolve(dirname(l), readlinkSync(l), relative(l, p))) all.push(l); return all; };

/**
 * The file or folder of the project this path leads to, links followed, or null. A project can bring a link to a file
 * of the person who runs wrkr (a key in their home, the .env that git ignores), and what wrkr reads can go to an AI or
 * into a report. So the way has to end in the project, and at something git has, unless git ignores every link of the
 * project on it: then they were made here (node_modules). Said once for each that is left out.
 */
export function projectFile(root, file) {
  const at = resolve(root, file), top = topOf(real(root)), here = above(at, root), from = above(at, top ?? root) ?? here;
  let to;
  try { to = realpathSync.native(at); } catch { return null; } // not there
  const link = from && linkOn(from, at);
  if (here && !link) return to;
  const madeHere = () => { const all = linksOf(at).filter((l) => above(dirname(l), top)); return all.length > 0 && all.every((l) => askGit(dirname(l), 'check-ignore', '-q', '--', `./${basename(l)}`).status === 0); };
  if (inside(to, real(top ?? root)) && (!top || madeHere() || gitHas(to, top))) return to;
  if (!told.has(at)) { told.add(at); console.error(`wrkr: ${relative(resolve(root), at)} is not read: it leads to a file that does not belong to this project, or that git does not have yet.`); }
  return null;
}

/** Read a file of the project: the only way wrkr does. Throws when it is not there, or not the project's (projectFile). */
export function readProject(root, file, as = 'utf8') {
  const p = projectFile(root, file);
  if (!p) throw new Error(`${file} cannot be read: it is not there, or leads to a file that does not belong to this project`);
  return readFileSync(p, as);
}

/** What wrkr writes into the project by default (runs, repros, reports): never part of a change. */
export const ownOutput = (p) => p.startsWith('.wrkr/') || p.startsWith('wrkr-report/');

/**
 * What wrkr says of the files in this folder that git does not have and does not ignore, or ''. It does not look at them:
 * what git ignores the project's own .gitignore says, so a pull request that changes it would have the user's .env looked at.
 */
export function newFiles(dir) {
  const n = (askGit(dir, 'ls-files', '-z', '-o', '--exclude-standard').stdout ?? '').split('\0').filter((f) => f && !ownOutput(f)).length;
  return n ? `${n} new file${n > 1 ? 's are' : ' is'} not looked at: git add what belongs to the change, never a file with secrets (git status shows which). The rest may stay as it is.` : '';
}

/**
 * What of the project may go to an AI or a coding agent that asks for it by name, or that something in the project names
 * (a Dockerfile, a finding): of what projectFile gives, only what git has. A pull request can talk an AI into asking for
 * the user's .env. The one door for every such tool. Without a repository nobody can tell.
 * -> { file(path): where it is, or null; read(path): its text, or an error; isNew(path): what to say of a file that git
 * does not have yet, or '' }. Git is asked for its list once, at first use.
 */
export function filesForAI(root) {
  const top = topOf(real(root)), fold = (f) => f.normalize().toLowerCase();
  const at = (p) => relative(top, p).split(sep).join('/');
  let names, folded;
  const has = (p) => {
    if (!names) {
      names = new Set();
      for (let f of (askGit(top, 'ls-files', '-z').stdout ?? '').split('\0')) for (; f && !names.has(f); f = f.slice(0, Math.max(0, f.lastIndexOf('/')))) names.add(f);
      folded = new Set([...names].map(fold)); // only to ask git no more than needed: gitHas decides
    }
    return names.has(at(p)) || (folded.has(fold(at(p))) && gitHas(p, top));
  };
  const file = (path) => { const p = projectFile(root, path); return p && (!top || p === top || has(p)) ? p : null; };
  const isNew = (path) => {
    const p = top && projectFile(root, path);
    return p && p !== top && !has(p) && askGit(top, 'ls-files', '-o', '--exclude-standard', '--', `:(top,literal)${at(p)}`).stdout ? `${path} is a new file and is not looked at: git add it if it belongs to the change, never a file with secrets.` : '';
  };
  return { file, isNew, read(path) {
    const p = file(path);
    if (!p) throw new Error(isNew(path) || `${path} cannot be read: it is not there, or is not among the files git had here when wrkr began (ignored, added since, in a submodule, or elsewhere)`);
    return readFileSync(p, 'utf8');
  } };
}

/** Does this folder, links followed, lie in the project that root belongs to? Not when it is not there (Windows takes "out." for "out"). */
export const liesInProject = (root, dir) => { try { return inside(realpathSync.native(dir), real(topOf(real(root)) ?? root)); } catch { return false; } };

/**
 * What a page server of ours gives of this folder: a page of the project can ask for any file by its name and send it on.
 * All of what was made here: a copy of our own (ours), or a folder in which git has nothing and nothing is new, so git
 * ignores all of it (a build). Of any other folder what the door above gives. -> (path) => where the file is, or null
 */
export function filesForPage(dir, ours = false) {
  const at = real(dir), top = topOf(at);
  const nothingNew = () => { const r = askGit(at, 'ls-files', '-o', '--exclude-standard', '--', '.'); return r.status === 0 && !r.stdout; };
  const made = ours || (top && top !== at && cameWithProject(dirname(at), basename(at)) === false && nothingNew());
  if (!made) return filesForAI(at).file;
  return (path) => { try { const p = realpathSync.native(resolve(at, path)); return inside(p, at) ? p : null; } catch { return null; } };
}

/**
 * The place of a file wrkr writes itself in the project (.wrkr, a report, the settings), there or not. Throws when the way
 * is a link: a project can bring one to have a file of the user's overwritten (one their shell runs, say), or to have
 * something else read as a result of ours. A folder the user names somewhere else is theirs to choose.
 */
export function ownPlace(root, file) {
  const at = resolve(root, file), top = above(at, root), link = top && linkOn(top, at);
  if (link) throw Object.assign(new Error(`${relative(top, link)} is a link. wrkr does not follow one to what it writes itself: it could lead to a file of yours. Remove the link and try again.`), { sentence: true });
  return at;
}

/** Write a file of wrkr's own in the project: the only way wrkr does. */
export function writeProject(root, file, data, write = writeFileSync) {
  const at = ownPlace(root, file);
  mkdirSync(dirname(at), { recursive: true });
  write(at, data);
}

/** Read one back. */
export const readOwn = (root, file) => readFileSync(ownPlace(root, file), 'utf8');

// ---- which programs are started ----

// (a folder on PATH may stand in quotes on Windows)
const folders = (path) => (path ?? '').split(delimiter).map((d) => d.replace(/^"(.*)"$/, '$1'));
const before = new Map();
const put = (k, v) => { before.set(k, process.env[k]); process.env[k] = v; };

// Windows looks for a program in the current folder first. Not for us, nor for the programs we start.
put('NoDefaultCurrentDirectoryInExePath', '1');
// Git takes any folder that looks like a bare repository for one, with the settings in it. Only where it is named.
{
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  put(`GIT_CONFIG_KEY_${n}`, 'safe.bareRepository'); put(`GIT_CONFIG_VALUE_${n}`, 'explicit'); put('GIT_CONFIG_COUNT', String(n + 1));
}
// PATH without the folders that are there because we stand in this project: relative ones, what npm adds
// (node_modules/.bin of this folder and of every folder above it), the project's own Python environment,
// and folders git has.
{
  const here = process.cwd();
  const npms = (d) => basename(d) === '.bin' && basename(dirname(d)) === 'node_modules' && liesIn(here, dirname(dirname(resolve(d))));
  const roots = [topOf(here) ?? here, topOf(real(here)) ?? here]; // by its name, and by where it is
  const kept = folders(process.env.PATH).filter((d) => isAbsolute(d) && !npms(d));
  put('PATH', kept.filter((d) => !roots.some((root) => liesIn(d, root))).join(delimiter)); // git itself is not taken from the project either
  process.env.PATH = kept.filter((d) => !roots.some((root) => ofProject(d, '', root))).join(delimiter);
}

/** The environment as it was, for the project's own commands (wrkr verify, wrkr fix): started because the user asked for them. */
export function projectEnv(extra = {}) {
  const env = { ...process.env };
  for (const [k, v] of before) { for (const x of Object.keys(env)) if (x === k || (WIN && x.toLowerCase() === k.toLowerCase())) delete env[x]; if (v !== undefined) env[k] = v; }
  return { ...env, ...extra };
}

/** A program on PATH (with PATHEXT on Windows), or null. The only way wrkr looks for one. ok(path): is it one we want? */
export function which(name, env = process.env, ok = () => true) {
  const exts = WIN ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean).concat('') : [''];
  for (const dir of folders(env.PATH ?? env.Path)) {
    if (!isAbsolute(dir)) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext.toLowerCase());
      try { if (!statSync(p).isFile()) continue; if (!WIN) accessSync(p, constants.X_OK); } catch { continue; }
      if (ok(p)) return p;
    }
  }
  return null;
}

/** spawnSync's arguments for a program that may be a .cmd: those need cmd.exe, where a file name could be read as a command, so every part is quoted. */
export function startArgs(file, args, opts = {}) {
  return WIN && !/\.exe$/i.test(file) ? [[file, ...args].map((a) => `"${a}"`).join(' '), [], { windowsHide: true, ...opts, shell: true }] : [file, args, { windowsHide: true, ...opts }];
}

// ---- the coding agent ----

/** The folder a coding agent is started from: ours, so that npx reads no .npmrc and takes no package of the project. */
export function agentHome() {
  const d = join(settingsFolder(), 'agent');
  mkdirSync(d, { recursive: true });
  return d;
}

/** A coding agent's environment: its own session, never a nested one; and not the settings npm read from the project's .npmrc when npm started us. */
export function agentEnv(extra = {}, env = process.env) {
  const e = { ...env, ...extra };
  delete e.CLAUDECODE; delete e.CLAUDE_CODE_ENTRYPOINT;
  if (e.npm_execpath) for (const k of Object.keys(e)) if (k.startsWith('npm_config_')) delete e[k];
  return e;
}

// ---- the user's yes, for one project (wrkr trust) ----

// The repository this is (all its worktrees are one), and where it came from: with another origin in the same folder it
// is another project. Without an origin, or without git, only the folder tells: the yes then holds for whatever lies there.
function project(dir) {
  const common = askGit(dir, 'rev-parse', '--git-common-dir');
  if (common.status !== 0) return { key: real(dir), origin: null };
  const url = askGit(dir, 'config', '--get', 'remote.origin.url').stdout.trim();
  return { key: real(resolve(dir, common.stdout.replace(/\r?\n$/, ''))), origin: url.replace(/\/\/[^/@]*@/, '//') || null };
}

/** Did the user say yes to what this project brings along? Kept in their own settings, never in the project. */
export function trusted(dir) {
  const p = project(dir), yes = readSettings().trusted?.[p.key];
  return !!yes && yes.origin === p.origin;
}

export function trust(dir, yes = true) {
  const p = project(dir), all = { ...readSettings().trusted };
  if (yes) all[p.key] = { origin: p.origin, at: new Date().toISOString() }; else delete all[p.key];
  writeSettings({ trusted: all });
}
