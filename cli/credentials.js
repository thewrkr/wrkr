// The wrkr Cloud sign-in of this user (`wrkr login`): which server, which org, and the token.
//   ~/.config/thewrkr/credentials.json   { api, org, user, store, at }  (no token in it, unless store is "file")
// The token itself goes to the OS keychain: macOS Keychain (security), Linux Secret Service
// (secret-tool), Windows: encrypted for this Windows user (DPAPI). When none is usable, or with
// WRKR_TOKEN_STORE=file, it is kept in the file, readable by this user only.
// WRKR_API_KEY (an org key, for CI) always wins over a login.
import { readFileSync, writeFileSync, mkdirSync, rmSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { configDir } from './ai/settings.js';
import { which } from '../engine/project.js';

export const DEFAULT_API = 'https://api.thewrkr.com';
const SERVICE = 'thewrkr';
export const credentialsPath = (env = process.env) => join(configDir(env), 'credentials.json');
const dpapiPath = (env) => join(configDir(env), 'token.dpapi');

function readJson(f) { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } }

function sh(bin, args, { input, env } = {}) {
  const r = spawnSync(bin, args, { input, encoding: 'utf8', windowsHide: true, timeout: 20000, env: { ...process.env, ...env } });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

// ---- token stores ----
const STORES = {
  keychain: {
    put: (acct, t) => sh('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', acct, '-w', t]).ok,
    get: (acct) => { const r = sh('security', ['find-generic-password', '-s', SERVICE, '-a', acct, '-w']); return r.ok ? r.out : null; },
    del: (acct) => sh('security', ['delete-generic-password', '-s', SERVICE, '-a', acct]).ok,
  },
  'secret-service': {
    put: (acct, t) => sh('secret-tool', ['store', '--label=the wrkr', 'service', SERVICE, 'account', acct], { input: t }).ok,
    get: (acct) => { const r = sh('secret-tool', ['lookup', 'service', SERVICE, 'account', acct]); return r.ok && r.out ? r.out : null; },
    del: (acct) => sh('secret-tool', ['clear', 'service', SERVICE, 'account', acct]).ok,
  },
  dpapi: {
    // The token travels in an environment variable, never on a command line.
    put: (acct, t, env) => {
      const r = sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'ConvertTo-SecureString -String $env:WRKR_T -AsPlainText -Force | ConvertFrom-SecureString'], { env: { WRKR_T: t } });
      if (!r.ok || !r.out) return false;
      mkdirSync(configDir(env), { recursive: true });
      writeFileSync(dpapiPath(env), r.out);
      return true;
    },
    get: (acct, env) => {
      let blob; try { blob = readFileSync(dpapiPath(env), 'utf8').trim(); } catch { return null; }
      const r = sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$s = ConvertTo-SecureString $env:WRKR_B; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))'], { env: { WRKR_B: blob } });
      return r.ok && r.out ? r.out : null;
    },
    del: (acct, env) => { rmSync(dpapiPath(env), { force: true }); return true; },
  },
};

function storeFor(env) {
  if (env.WRKR_TOKEN_STORE) return env.WRKR_TOKEN_STORE;
  if (process.platform === 'darwin') return 'keychain';
  if (process.platform === 'win32') return 'dpapi';
  return which('secret-tool') ? 'secret-service' : 'file';
}

export function readCredentials(env = process.env) {
  const c = readJson(credentialsPath(env));
  if (!c?.api) return null;
  const token = c.store === 'file' ? c.token : STORES[c.store]?.get(c.api, env) ?? null;
  return token ? { ...c, token } : { ...c, token: null };
}

export function saveCredentials({ api, token, org = null, user = null }, env = process.env) {
  let store = storeFor(env);
  if (store !== 'file' && !STORES[store]?.put(api, token, env)) store = 'file';
  const rec = { api, org, user, store, at: new Date().toISOString(), ...(store === 'file' ? { token } : {}) };
  const f = credentialsPath(env);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(f, 0o600); } catch { /* Windows: the user profile folder is already private */ }
  return { ...rec, token: undefined };
}

export function clearCredentials(env = process.env) {
  const c = readJson(credentialsPath(env));
  if (!c) return false;
  if (c.store && c.store !== 'file') STORES[c.store]?.del(c.api, env);
  rmSync(credentialsPath(env), { force: true });
  return true;
}

/** Who talks to the Cloud: { key, base, via: 'key'|'login'|null, org }. */
export function cloudAuth(env = process.env) {
  const base = (env.WRKR_API_URL?.trim() || DEFAULT_API).replace(/\/+$/, '');
  if (env.WRKR_API_KEY?.trim()) return { key: env.WRKR_API_KEY.trim(), base, via: 'key', org: null };
  const c = readCredentials(env);
  if (c?.token && (!env.WRKR_API_URL || c.api === base)) return { key: c.token, base: c.api, via: 'login', org: c.org };
  return { key: null, base, via: null, org: null };
}
