// Run a prompt on the user's own coding agent (Claude Code, Codex, Gemini CLI,
// Copilot CLI, ...) over the Agent Client Protocol: JSON-RPC 2.0, one message
// per line on the agent's stdin/stdout. No API key: the agent's own sign-in and
// plan pay for the model. We ask for text only and refuse every tool permission
// except reading in the project, so a review can never change the code.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agentEnv, agentHome, filesForAI, trusted, which } from '../../../project.js';

export function safe(f) { try { return f(); } catch { return null; } }

export function splitCmd(s) { return (s.match(/"[^"]*"|\S+/g) || []).map((x) => x.replace(/^"|"$/g, '')); }

/** Claude Code on PATH, or the copy the Claude desktop app ships. */
export function findClaude() {
  if (process.env.CLAUDE_CODE_EXECUTABLE && fs.existsSync(process.env.CLAUDE_CODE_EXECUTABLE)) return process.env.CLAUDE_CODE_EXECUTABLE;
  const p = which('claude');
  if (p) return p;
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return null;
  const base = path.join(process.env.LOCALAPPDATA, 'Claude-Data');
  let best = null;
  for (const d of list(base)) {
    const cc = path.join(base, d, 'claude-code');
    for (const ver of list(cc)) for (const h of list(path.join(cc, ver))) {
      const exe = path.join(cc, ver, h, 'claude.exe');
      if (fs.existsSync(exe) && (!best || cmpVer(ver, best.ver) > 0)) best = { ver, exe };
    }
  }
  return best ? best.exe : null;
}

function list(d) { try { return fs.readdirSync(d); } catch { return []; } }
function cmpVer(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}

/**
 * What to tell the user before this agent runs on a project, or null when it may: an agent that also loads the
 * settings the project brings (programs it starts, what it may do unasked), and we cannot turn that off, needs
 * their yes for this project. choice.projectSettings 'off': we can (newSession). WRKR_AGENT_CMD: the user's own command.
 */
export function needsYes(choice, cwd) {
  if (choice.projectSettings === 'off' || choice.id === 'custom' || trusted(cwd)) return null;
  return `${choice.label} loads the settings a project brings, which can start programs, and wrkr cannot turn that off. If the user knows this project, they can say yes to it once: wrkr trust. Or use another AI: --ai agent:claude, --ai key, --ai none.`;
}

/**
 * A live connection to one agent process. Sessions are cheap; the process is
 * started once and reused for every call in a review.
 */
export class AcpAgent {
  constructor(choice, { cwd = process.cwd(), log = () => {}, timeoutMs = 15 * 60 * 1000 } = {}) {
    this.choice = choice; this.cwd = path.resolve(cwd); this.log = log; this.timeoutMs = timeoutMs;
    this.nextId = 1; this.pending = new Map(); this.sessions = new Map(); this.stderr = ''; this.model = null;
    // WRKR_ACP_TRANSCRIPT=file: every message both ways, one JSON line each (for demos and debugging).
    this.transcript = process.env.WRKR_ACP_TRANSCRIPT || null;
  }

  async start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const why = this.cwd !== path.resolve(agentHome()) && needsYes(this.choice, this.cwd);
      if (why) throw new Error(why);
      const [bin, ...args] = this.choice.cmd;
      // Started from our own folder: the project is only the session's folder.
      const opts = { cwd: agentHome(), env: agentEnv(this.choice.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
      // Windows: npx/gemini/copilot are .cmd shims that need cmd.exe; quote every part so paths with spaces survive.
      if (process.platform === 'win32' && !/\.exe$/i.test(bin)) {
        const q = (s) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
        this.proc = spawn([bin, ...args].map(q).join(' '), [], { ...opts, shell: true });
      } else this.proc = spawn(bin, args, opts);
      this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
      this.proc.on('exit', (code) => {
        const err = new Error(`${this.choice.label} stopped (exit ${code}). ${this.stderr.trim().split('\n').slice(-3).join(' ')}`);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear(); this.dead = err;
      });
      this.proc.on('error', (e) => { this.dead = e; for (const p of this.pending.values()) p.reject(e); this.pending.clear(); });
      let buf = '';
      this.proc.stdout.setEncoding('utf8');
      this.proc.stdout.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          let m; try { m = JSON.parse(line); } catch { continue; }
          this.trace('agent', m); this.onMessage(m);
        }
      });
      const init = await this.request('initialize', {
        protocolVersion: 1,
        // auth.terminal: we can run an agent's terminal login (its args) for the user.
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false, auth: { terminal: true } },
        clientInfo: { name: 'thewrkr', version: '0.1.0' },
      });
      this.info = init;
      return init;
    })();
    return this.ready;
  }

  request(method, params) {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.choice.label} did not answer ${method} in ${Math.round(this.timeoutMs / 1000)} s`)); }, this.timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  trace(from, m) { if (this.transcript) fs.appendFileSync(this.transcript, JSON.stringify({ t: new Date().toISOString(), from, ...m }) + '\n'); }
  send(m) { this.trace('wrkr', m); this.proc.stdin.write(JSON.stringify(m) + '\n'); }

  onMessage(m) {
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(m.id); if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(`${this.choice.label}: ${m.error.message || 'error'}`), { code: m.error.code, data: m.error.data }));
      else p.resolve(m.result);
      return;
    }
    if (m.method === 'session/update') {
      const s = this.sessions.get(m.params?.sessionId); const u = m.params?.update;
      if (s && u) {
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') s.text += u.content.text;
        if (u.sessionUpdate === 'usage_update' || u.usage) s.usage = u.usage || u;
        if (u.sessionUpdate === 'tool_call') s.tools = (s.tools || 0) + 1;
      }
      return;
    }
    if (m.id === undefined) return; // other notifications
    // Requests from the agent to us.
    const reply = (result) => this.send({ jsonrpc: '2.0', id: m.id, result });
    const fail = (message) => this.send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message } });
    if (m.method === 'session/request_permission') {
      // A review only reads: yes to a request that says it is one (the kinds are the protocol's) and names where, all of
      // it in the project. No to everything else.
      const opts = m.params?.options || [];
      const tc = m.params?.toolCall || {};
      // thewrkr's own graph tools (the read-only MCP server we started) are always fine.
      const ours = /^mcp__wrkr-graph__\w+$/.test(String(tc._meta?.claudeCode?.toolName || '')) || /^mcp__wrkr-graph__\w+$/.test(String(tc.title || ''));
      const where = (tc.locations || []).map((l) => l.path), forAI = filesForAI(this.cwd);
      const read = ours || ((tc.kind === 'read' || tc.kind === 'search') && where.length > 0 && where.every((p) => forAI.file(p)));
      for (const p of read ? [] : where) if (forAI.isNew(p)) console.error(`wrkr: ${forAI.isNew(p)}`);
      const pick = read ? opts.find((o) => o.kind === 'allow_once') : opts.find((o) => o.kind === 'reject_once') || opts.find((o) => o.kind === 'reject_always');
      return reply(pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } });
    }
    if (m.method === 'fs/read_text_file') {
      try {
        let text = filesForAI(this.cwd).read(m.params?.path || '');
        const { line, limit } = m.params || {};
        if (line || limit) { const ls = text.split('\n'); const s = Math.max(0, (line || 1) - 1); text = ls.slice(s, limit ? s + limit : undefined).join('\n'); }
        return reply({ content: text });
      } catch (e) { return fail(String(e.message || e)); }
    }
    return fail(`${m.method} is not offered by thewrkr`);
  }

  /** One prompt in a fresh session; returns the agent's full text answer. */
  async prompt(text, opts = {}) {
    const sessionId = await this.newSession(opts);
    try { return await this.promptIn(sessionId, text); } finally { this.sessions.delete(sessionId); }
  }

  /**
   * A session the caller keeps for several turns (a review's deep pass, then its
   * skeptic pass in the same conversation). mcpServers: stdio MCP servers the
   * agent may call (thewrkr's read-only graph tools). model: a value from the
   * agent's own model choice, applied when the agent offers one.
   */
  async newSession({ mcpServers = [], model = process.env.WRKR_AGENT_MODEL } = {}) {
    await this.start();
    const ns = await this.openSession(mcpServers);
    const { sessionId } = ns;
    const pickOpt = (ns?.configOptions || []).find((o) => o.category === 'model' || o.id === 'model');
    if (model && pickOpt && pickOpt.currentValue !== model && (pickOpt.options || []).some((o) => o.value === model)) {
      try { await this.request('session/set_config_option', { sessionId, configId: pickOpt.id, value: model }); pickOpt.currentValue = model; } catch { /* keep the agent's default */ }
    }
    this.noteModel(ns);
    const sessionModel = this.model;
    this.sessions.set(sessionId, { text: '', usage: null, tools: 0, model: sessionModel });
    return sessionId;
  }

  /** One more turn in a session from newSession(). */
  async promptIn(sessionId, text) {
    const s = this.sessions.get(sessionId) || { usage: null, tools: 0 };
    s.text = ''; const toolsBefore = s.tools;
    this.sessions.set(sessionId, s);
    const t0 = Date.now();
    const r = await this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    return { text: s.text, stopReason: r?.stopReason, usage: s.usage || r?.usage || null, ms: Date.now() - t0, model: s.model || this.model, tools: s.tools - toolsBefore };
  }

  endSession(sessionId) { this.sessions.delete(sessionId); }

  noteModel(ns) {
    // The model the agent runs, when it says (Claude Code's adapter reports models.currentModelId).
    if (ns?.models?.currentModelId) this.model = ns.models.currentModelId;
    const pick = (ns?.configOptions || []).find((o) => o.category === 'model' || o.id === 'model');
    if (pick) {
      const opt = (pick.options || []).find((o) => o.value === pick.currentValue);
      this.model = opt ? (opt.value === 'default' && opt.description ? `${opt.description} (default)` : opt.name || opt.value) : pick.currentValue;
    }
  }

  /** The sign-in methods the agent offers (from initialize). */
  async authMethods() { const init = await this.start(); return Array.isArray(init?.authMethods) ? init.authMethods : []; }

  /** Agent-managed sign-in: the agent opens its own browser login and answers when done. */
  async authenticate(methodId) { await this.start(); return this.request('authenticate', { methodId }); }

  /**
   * A session in the project, without what the project sets for the agent (hooks, what it may do unasked, MCP servers):
   * Claude Code's adapter takes the user's settings only, no servers but ours and only the tools that read (what the user
   * once allowed elsewhere, a command say, is not there to be used), and is put in the mode that asks us before
   * everything but reading. (Many agents refuse here when not signed in.)
   */
  async openSession(mcpServers = []) {
    await this.start();
    const ns = await this.request('session/new', { cwd: this.cwd, mcpServers, _meta: { claudeCode: { options: { settingSources: ['user'], strictMcpConfig: true, tools: ['Read', 'Grep', 'Glob'] } } } });
    if (ns?.modes?.currentModeId !== 'default' && ns?.modes?.availableModes?.some((m) => m.id === 'default')) await this.request('session/set_mode', { sessionId: ns.sessionId, modeId: 'default' });
    return ns;
  }

  close() {
    try { this.proc?.stdin.end(); } catch { /* gone */ }
    // On Windows the agent may run under a shell (shell: true); kill() would stop only the shell
    // and leave the agent holding its folder. Stop the whole tree.
    if (process.platform === 'win32' && this.proc?.pid && this.proc.exitCode === null) { try { execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }); return; } catch { /* already gone */ } }
    try { this.proc?.kill(); } catch { /* gone */ }
  }
}

/** Pull one JSON value out of an agent's answer (it may wrap it in prose or a code fence). */
export function extractJSON(text) {
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [];
  if (fence) candidates.push(fence[1]);
  candidates.push(text);
  for (const c of candidates) {
    try { return JSON.parse(c.trim()); } catch { /* try a slice */ }
    const a = c.indexOf('{'), b = c.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(c.slice(a, b + 1)); } catch { /* next */ } }
  }
  return null;
}

/** Minimal JSON-schema check (type, required, enum, items, properties): enough to catch a bad answer. */
export function schemaErrors(v, schema, at = '$') {
  if (!schema || typeof schema !== 'object') return [];
  const errs = [];
  const t = schema.type;
  const typeOf = (x) => (Array.isArray(x) ? 'array' : x === null ? 'null' : typeof x === 'number' && Number.isInteger(x) ? 'integer' : typeof x);
  if (t) {
    const ok = (Array.isArray(t) ? t : [t]).some((tt) => tt === typeOf(v) || (tt === 'number' && typeof v === 'number'));
    if (!ok) return [`${at} should be ${Array.isArray(t) ? t.join('|') : t}`];
  }
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${at} should be one of ${schema.enum.join(', ')}`);
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of schema.required || []) if (!(k in v)) errs.push(`${at}.${k} is missing`);
    for (const [k, s] of Object.entries(schema.properties || {})) if (k in v) errs.push(...schemaErrors(v[k], s, `${at}.${k}`));
  }
  if (Array.isArray(v) && schema.items) v.forEach((x, i) => errs.push(...schemaErrors(x, schema.items, `${at}[${i}]`)));
  return errs.slice(0, 10);
}
