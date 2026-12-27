// Run the user's app on this computer: their start command (`npm run dev`), on a free port given
// as PORT, until a page answers. The address is the one the command prints, else localhost:PORT.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { projectEnv } from '../../engine/project.js';

export function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

const URL_IN = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w.-]+\.localhost)(?::\d+)?(?:\/[^\s"'`)\]]*)?/g;
// (ANSI colours some dev servers print around the address.)
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

/** Addresses a start command printed, localhost first, 0.0.0.0 made reachable. */
export function urlsIn(text) {
  return [...new Set((plain(text).match(URL_IN) ?? []).map((u) => u.replace('0.0.0.0', 'localhost').replace(/[.,;:]+$/, '')))];
}

async function answers(url, ms = 3000) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(ms) });
    await r.arrayBuffer().catch(() => {});
    return r.status < 500 || r.status === 503 ? r.status : null;
  } catch { return null; }
}

export function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else { try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } } }
}

/**
 * Start `cmd` in `cwd` and wait for it to serve. Returns { url, port, stop, output }.
 * The app gets PORT (and the usual HOST/BROWSER quieting) in its environment.
 */
export async function startApp({ cmd, cwd, name = 'app', env = projectEnv(), timeoutMs = 180_000, log = () => {} }) {
  const port = await freePort();
  const child = spawn(cmd, { cwd, shell: true, detached: process.platform !== 'win32', windowsHide: true, env: { ...env, PORT: String(port), BROWSER: 'none', FORCE_COLOR: '0', CI: env.CI ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const keep = (b) => { output += b.toString(); if (output.length > 200_000) output = output.slice(-100_000); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let exited = null;
  child.on('exit', (code) => { exited = code ?? 'signal'; });
  const stop = () => killTree(child);
  const started = Date.now();
  log(`  ${name}: ${cmd} (PORT=${port})`);
  while (Date.now() - started < timeoutMs) {
    if (exited !== null) { stop(); throw new Error(`${name}: \`${cmd}\` stopped (exit ${exited}) before serving.\n${plain(output).trim().split('\n').slice(-8).join('\n')}`); }
    for (const u of [...urlsIn(output), `http://localhost:${port}/`]) {
      if (await answers(u)) { log(`  ${name}: serving at ${u} (${((Date.now() - started) / 1000).toFixed(0)} s)`); return { url: u, port, stop, output: () => output, child }; }
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  stop();
  throw new Error(`${name}: \`${cmd}\` did not serve a page within ${timeoutMs / 1000} s (tried the address it printed and localhost:${port}).`);
}

/** Wait for a URL the user gave to answer. */
export async function reachable(url, { timeoutMs = 15_000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) { if (await answers(url)) return true; await new Promise((r) => setTimeout(r, 500)); }
  return false;
}
