// Sign in to a coding agent over the Agent Client Protocol (ACP): JSON-RPC 2.0, one message per
// line on the agent's stdin/stdout. `initialize` lists the agent's sign-in methods; `authenticate`
// runs one (the agent opens its own browser sign-in and answers when it is done). When the agent
// offers none, its own login command runs in a terminal. We never see or store a token.
import { spawn } from 'node:child_process';
import { agentEnv, agentHome } from '../../engine/project.js';

export class Acp {
  constructor(cmd, { env = {}, cwd = agentHome(), timeoutMs = 5 * 60_000 } = {}) {
    Object.assign(this, { cmd, env, cwd, timeoutMs, nextId: 1, pending: new Map(), stderr: '' });
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const [bin, ...args] = this.cmd;
      const opts = { cwd: this.cwd, env: agentEnv(this.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
      if (process.platform === 'win32' && !/\.exe$/i.test(bin) && bin !== process.execPath) {
        const q = (s) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
        this.proc = spawn([bin, ...args].map(q).join(' '), [], { ...opts, shell: true });
      } else this.proc = spawn(bin, args, opts);
      const fail = (e) => { this.dead = e; for (const p of this.pending.values()) p.reject(e); this.pending.clear(); };
      this.proc.on('error', (e) => { fail(e); reject(e); });
      this.proc.on('exit', (code) => fail(new Error(`the agent stopped (exit ${code}). ${this.stderr.trim().split('\n').slice(-2).join(' ')}`)));
      this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
      let buf = '';
      this.proc.stdout.setEncoding('utf8');
      this.proc.stdout.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          let m; try { m = JSON.parse(line); } catch { continue; }
          this.onMessage(m);
        }
      });
      this.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true } }, clientInfo: { name: 'wrkr', version: '1' } })
        .then(resolve, reject);
    });
    return this.ready;
  }

  request(method, params) {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`the agent did not answer ${method} in ${Math.round(this.timeoutMs / 1000)} s`)); }, this.timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  onMessage(m) {
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(m.id); if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(m.error.message || 'error'), { code: m.error.code }));
      else p.resolve(m.result);
      return;
    }
    // Requests from the agent: we offer nothing during sign-in.
    if (m.id !== undefined) this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `${m.method} is not offered by the wrkr` } })}\n`);
  }

  async authMethods() { const init = await this.start(); return Array.isArray(init?.authMethods) ? init.authMethods : []; }
  async authenticate(methodId) { await this.start(); return this.request('authenticate', { methodId }); }
  close() { try { this.proc?.stdin.end(); this.proc?.kill(); } catch { /* gone */ } }
}

/** Run a sign-in command where a person can use it: this terminal, or a new terminal window. */
export function runInTerminal(cmd, { interactive, env = {} } = {}) {
  const [bin, ...args] = cmd;
  const e = agentEnv(env), cwd = agentHome();
  const shell = process.platform === 'win32' && !/\.exe$/i.test(bin);
  if (interactive) return new Promise((ok) => spawn(bin, args, { stdio: 'inherit', env: e, cwd, shell }).on('exit', (code) => ok({ code })).on('error', () => ok({ code: -1 })));
  const line = cmd.map((p) => (/[\s"]/.test(p) ? `"${p}"` : p)).join(' ');
  let p;
  if (process.platform === 'win32') p = spawn('cmd.exe', ['/c', 'start', '"Sign in"', 'cmd.exe', '/k', line], { env: e, cwd, detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
  else if (process.platform === 'darwin') p = spawn('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(line)}`], { detached: true, stdio: 'ignore' });
  else p = spawn('x-terminal-emulator', ['-e', line], { env: e, cwd, detached: true, stdio: 'ignore' });
  p.on('error', () => {});
  p.unref();
  return Promise.resolve({ code: 0, opened: true });
}

/**
 * Sign in to one detected agent: ACP `authenticate` with the agent's own method when it offers
 * one, else its terminal method, else its login command. Returns { how, ok, message }.
 */
export async function signIn(agent, { interactive = false, onStep = () => {}, terminal = runInTerminal, timeoutMs } = {}) {
  if (!agent?.installed) return { how: 'none', ok: false, message: `${agent?.label ?? 'That agent'} is not installed.` };
  const acp = new Acp(agent.acp, { env: agent.acpEnv ?? {}, timeoutMs });
  try {
    const methods = await acp.authMethods();
    const isTerminal = (m) => m.type === 'terminal' || !!m._meta?.['terminal-auth'];
    const managed = methods.find((m) => !isTerminal(m) && (!m.type || m.type === 'agent'));
    const term = methods.find(isTerminal);
    if (managed) {
      onStep(`Opening ${agent.label}'s sign-in (${managed.name || managed.id})...`);
      await acp.authenticate(managed.id);
      return { how: `acp:${managed.id}`, ok: true, message: `Signed in to ${agent.label}.` };
    }
    if (term) {
      const t = term._meta?.['terminal-auth'] || term;
      const cmd = t.command ? [t.command, ...(t.args || [])] : [...agent.acp, ...(t.args || [])];
      onStep(`Opening ${agent.label}'s sign-in in a terminal...`);
      await terminal(cmd, { interactive, env: agent.acpEnv ?? {} });
      return { how: `acp-terminal:${term.id}`, ok: true, message: `Finish signing in to ${agent.label} in the terminal window.` };
    }
  } catch (e) {
    onStep(`${agent.label} did not offer a sign-in over ACP (${String(e.message ?? e).slice(0, 120)}); using its own login.`);
  } finally { acp.close(); }
  if (!agent.login) return { how: 'none', ok: false, message: `Sign in to ${agent.label} the usual way, then check again.` };
  onStep(`Running: ${agent.login.join(' ')}`);
  await terminal(agent.login, { interactive, env: agent.acpEnv ?? {} });
  return { how: 'command', ok: true, message: interactive ? `Ran ${agent.label}'s sign-in.` : `Finish signing in to ${agent.label} in the terminal window.` };
}
