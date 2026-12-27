// Per-user settings of the wrkr, shared with @thewrkr/review (same file):
//   ~/.config/thewrkr/settings.json   (WRKR_CONFIG_DIR overrides the folder)
// Never in a repository. Holds choices (which agent, the yes to cloud credits), never secrets.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function configDir(env = process.env) {
  return env.WRKR_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'thewrkr');
}
export const settingsPath = (env = process.env) => join(configDir(env), 'settings.json');

/** The folder, made when it is not there yet. */
export function settingsFolder(env = process.env) {
  const d = configDir(env);
  try { mkdirSync(d, { recursive: true }); } catch (e) { throw cannotKeep(d, e); }
  return d;
}
const cannotKeep = (d, e) => Object.assign(new Error(`wrkr cannot keep its settings in ${d} (${e.code}). Name a folder it can write to in WRKR_CONFIG_DIR.`), { sentence: true });

export function readSettings(env = process.env) {
  try { return JSON.parse(readFileSync(settingsPath(env), 'utf8')); } catch { return {}; }
}

export function writeSettings(patch, env = process.env) {
  const d = settingsFolder(env), next = { ...readSettings(env), ...patch };
  try { writeFileSync(settingsPath(env), `${JSON.stringify(next, null, 2)}\n`); } catch (e) { throw cannotKeep(d, e); }
  return next;
}
