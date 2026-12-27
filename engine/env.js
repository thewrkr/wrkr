// Loads project settings from .env, with .env.local on top for local
// development and test overrides. Import it first in every entry point.
//
// Order, strongest first: a variable already set in the shell, then
// .env.local, then .env. .env.example lists every setting.
//
// In this repository (a checkout or a worktree under .claude/worktrees/) the
// files are looked for in the current directory and each parent, and every
// setting in them is loaded. An installed copy (under node_modules) runs inside
// someone else's project: their .env is theirs, so only wrkr's own settings
// (WRKR_*, such as WRKR_API_KEY for the wrkr Cloud) are read from it, never their
// other API keys. A key for the fix agent
// (BYOK) is taken from the shell, where the user put it on purpose.
//
// Only a file of the user's own counts. One that git has came with the project: whoever can write to the
// project, in a pull request too, would choose which program is started, where the code is sent and which
// rules hold. It is not read, and that is said. What a team wants to share stands in .wrkr.yml.
import { cameWithProject } from './project.js';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function findDir(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.env')) || existsSync(join(dir, '.env.local'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

export const INSTALLED = fileURLToPath(import.meta.url).split(sep).includes('node_modules');
export const ENV_DIR = findDir(process.cwd());

if (ENV_DIR) {
  const file = {};
  for (const name of ['.env', '.env.local']) {
    const path = join(ENV_DIR, name);
    if (!existsSync(path)) continue;
    // An empty value (KEY=) is a placeholder, not an override.
    const set = Object.entries(parseEnv(readFileSync(path, 'utf8'))).filter(([k, v]) => v !== '' && (!INSTALLED || k.startsWith('WRKR_')));
    if (!set.length) continue;
    const came = cameWithProject(ENV_DIR, name);
    if (came || (came === null && INSTALLED)) {
      const names = set.map(([k]) => k).filter((k) => k.startsWith('WRKR_') && !process.env[k]);
      // (said once: the programs wrkr starts read the same file)
      if (names.length && !process.env.WRKR_ENV_TOLD) console.error(`wrkr: ${names.join(', ')} in ${path} ${names.length > 1 ? 'are' : 'is'} not used: ${came ? 'git has this file, so it came with the project and is not a setting of yours' : 'without git nobody can tell whether this file came with the project'}. Set ${names.length > 1 ? 'them' : 'it'} in your shell${came ? ', or in a .env.local that git does not have' : ''}.`);
      if (names.length) process.env.WRKR_ENV_TOLD = '1';
      continue;
    }
    for (const [k, v] of set) file[k] = v;
  }
  for (const [k, v] of Object.entries(file)) if (!process.env[k]) process.env[k] = v;
}
