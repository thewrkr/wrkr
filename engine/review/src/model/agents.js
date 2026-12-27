// Every coding agent on this computer that can run the AI over ACP: the ones we
// know well (Claude Code incl. the Claude desktop app's own copy, Codex, Gemini
// CLI, Copilot CLI, OpenCode) plus any agent in the public ACP registry that is
// installed. For each: Ready / Sign in needed / Not installed / Blocked by policy,
// with the reason, and a sign-in that runs the agent's own login and comes back.
// We never read or store tokens: the agent keeps its own sign-in.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AcpAgent, findClaude, needsYes, safe, splitCmd } from './acp.js';
import { agentEnv, agentHome, startArgs, which } from '../../../project.js';
import { readSettings, writeSettings, settingsPath } from '../config/settings.js';

const WIN = process.platform === 'win32';
export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
export const STATUS_TEXT = { ready: 'Ready', signin: 'Sign in needed', missing: 'Not installed', blocked: 'Blocked by policy', unknown: 'Could not check' };

/**
 * Is Claude Code signed in, from the output of `claude auth status`? true / false / null (unreadable).
 * An API key in the environment makes it say loggedIn with authMethod "api_key", but as an agent
 * (ACP) it still answers "Authentication required" until someone signs in. So a key alone is not a
 * signed-in agent: the key itself is used instead (the key path), which is what that person pays for.
 */
export function claudeSignedIn(out) {
  let s;
  try { s = JSON.parse(String(out).slice(String(out).indexOf('{'))); } catch { return null; }
  if (!s || typeof s !== 'object') return null;
  if (!s.loggedIn) return false;
  return s.authMethod !== 'api_key' && s.authMethod !== 'none';
}

function runQuiet(cmd, timeout = 20000) {
  const [bin, ...args] = cmd;
  const r = spawnSync(...startArgs(bin, args, { encoding: 'utf8', timeout, env: agentEnv(), cwd: agentHome() }));
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** The agents we know well. cmd starts its ACP server; login is its own sign-in command; projectSettings 'off': see needsYes (acp.js). */
export const KNOWN = {
  claude: {
    label: 'Claude Code', registry: 'claude-acp', projectSettings: 'off',
    find: () => findClaude(),
    cmd: () => ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.116.0'],
    env: () => { const exe = findClaude(); return exe ? { CLAUDE_CODE_EXECUTABLE: exe } : {}; },
    // JSON with loggedIn; nothing secret is printed.
    quick: (exe) => { const s = claudeSignedIn(runQuiet([exe, 'auth', 'status']).out); return s === null ? null : s ? 'ok' : 'Not signed in to Claude Code.'; },
    login: (exe) => [exe, 'auth', 'login'],
    install: 'Install Claude Code (npm i -g @anthropic-ai/claude-code) or the Claude desktop app.',
  },
  codex: {
    label: 'Codex', registry: 'codex-acp',
    find: () => which('codex'),
    cmd: () => ['npx', '-y', '@agentclientprotocol/codex-acp@2.13.0'],
    quick: () => { const r = runQuiet(['codex', 'login', 'status']); return r.code === 0 ? 'ok' : 'Not signed in to Codex.'; },
    login: () => ['codex', 'login'],
    install: 'Install Codex: npm i -g @openai/codex',
  },
  gemini: {
    label: 'Gemini CLI', registry: 'gemini',
    find: () => which('gemini'),
    cmd: () => ['gemini', '--acp'],
    login: () => ['gemini'],
    install: 'Install Gemini CLI: npm i -g @google/gemini-cli',
  },
  copilot: {
    label: 'GitHub Copilot CLI', registry: 'github-copilot-cli',
    find: () => which('copilot'),
    cmd: () => ['copilot', '--acp'],
    login: () => ['copilot', 'login'],
    install: 'Install Copilot CLI: npm i -g @github/copilot',
  },
  opencode: {
    label: 'OpenCode', registry: 'opencode',
    find: () => which('opencode'),
    cmd: () => ['opencode', 'acp'],
    login: () => ['opencode', 'auth', 'login'],
    install: 'Install OpenCode: npm i -g opencode-ai',
  },
};

// ---- the ACP registry (cached for a day next to the settings file)

export async function loadRegistry({ fetchImpl = globalThis.fetch, maxAgeMs = 24 * 3600 * 1000 } = {}) {
  if (process.env.WRKR_NO_REGISTRY === '1') return [];
  const file = path.join(path.dirname(settingsPath()), 'acp-registry.json');
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
  if (cached && Date.now() - (cached.fetchedAt || 0) < maxAgeMs) return cached.agents || [];
  try {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 6000);
    const r = await fetchImpl(process.env.WRKR_ACP_REGISTRY || REGISTRY_URL, { signal: ac.signal });
    clearTimeout(t);
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), agents: j.agents || [] }));
    return j.agents || [];
  } catch { return cached?.agents || []; }
}

/** How a registry agent would be started if its own program is installed: [binName, args]. */
export function registryLaunch(entry) {
  const d = entry.distribution || {};
  const plat = `${WIN ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`;
  const b = d.binary?.[plat];
  if (b?.cmd) return { bin: path.basename(b.cmd).replace(/\.exe$/i, ''), args: b.args || [] };
  if (d.npx?.package) {
    const pkg = d.npx.package.replace(/@[^@/]+$/, '');
    return { bin: pkg.split('/').pop(), args: d.npx.args || [], npx: d.npx.package, env: d.npx.env || {} };
  }
  return null;
}

/**
 * Every agent worth listing: the known ones (installed or not), then registry
 * agents that are installed here. No network or agent calls beyond the registry fetch.
 */
export async function listAgents({ registry } = {}) {
  const out = [];
  for (const [id, k] of Object.entries(KNOWN)) {
    const where = safe(k.find);
    out.push({ id, label: k.label, installed: !!where, where: where || null, source: 'known' });
  }
  const reg = registry ?? await loadRegistry();
  const knownReg = new Set(Object.values(KNOWN).map((k) => k.registry));
  const cands = reg.filter((e) => !knownReg.has(e.id)).map((e) => ({ e, l: registryLaunch(e) })).filter((x) => x.l);
  for (const { e, l } of cands) {
    const where = which(l.bin);
    if (where) out.push({ id: e.id, label: e.name || e.id, installed: true, where, source: 'registry', launch: { bin: where, args: l.args, env: l.env || {} } });
  }
  return out;
}

/** How to start one agent's ACP server. */
export function agentChoiceFor(entry) {
  if (entry.source === 'registry') return { id: entry.id, label: entry.label, cmd: [entry.launch.bin, ...entry.launch.args], env: entry.launch.env };
  const k = KNOWN[entry.id];
  return { id: entry.id, label: k.label, cmd: k.cmd(), env: k.env ? k.env() : {}, projectSettings: k.projectSettings };
}

/** The --agent / WRKR_AGENT choice (or WRKR_AGENT_CMD for any ACP agent). */
export function agentChoice(name = process.env.WRKR_AGENT) {
  if (process.env.WRKR_AGENT_CMD) return { id: 'custom', label: 'your agent', cmd: splitCmd(process.env.WRKR_AGENT_CMD), env: {} };
  if (!name) return null;
  if (KNOWN[name]) return agentChoiceFor({ id: name, source: 'known' });
  const saved = readSettings().agents?.[name];
  if (saved?.launch) return { id: name, label: saved.label || name, cmd: [saved.launch.bin, ...saved.launch.args], env: saved.launch.env || {} };
  throw new Error(`unknown agent "${name}" (known: ${Object.keys(KNOWN).join(', ')}; run \`wrkr-review setup\` to find others, or set WRKR_AGENT_CMD)`);
}

/** needsYes for an agent by name. */
export function agentNeedsYes(name, dir) {
  const choice = safe(() => agentChoice(name === 'custom' ? undefined : name)); // (an agent nobody knows: the review says so)
  return choice && needsYes(choice, dir);
}

const AUTH_RE = /auth|sign ?in|log ?in|unauthenticated|credentials/i;
const POLICY_RE = /not authori[sz]ed|policy|enterprise|organi[sz]ation.*(disabled|enable)|not (enabled|available) for your|access denied|forbidden/i;

/** The sign-in command shown to people (and run by Sign in when ACP offers none). */
export function loginCommand(entry) {
  const k = KNOWN[entry.id];
  if (k) return k.login(entry.where);
  return null;
}
export const showCmd = (cmd) => cmd.map((p) => (/[\s"]/.test(p) ? `"${p}"` : p)).join(' ');

/**
 * Status of one agent. quick: local checks + open an ACP session (no model call).
 * deep: also send a one-word prompt, which is the only way to see a policy block.
 * The last deep result is remembered and shown until the next check or sign-in.
 */
export async function agentStatus(entry, { deep = false, timeoutMs = 90000, choice } = {}) {
  const base = { id: entry.id, label: entry.label, where: entry.where, source: entry.source };
  const login = loginCommand(entry);
  const withLogin = (o) => ({ ...base, ...o, ...(login ? { signIn: showCmd(login) } : {}) });
  if (!entry.installed) return { ...base, status: 'missing', reason: KNOWN[entry.id]?.install || 'Not installed.' };
  const k = KNOWN[entry.id];
  if (k?.quick) {
    const q = safe(() => k.quick(entry.where));
    if (q && q !== 'ok') return remember(withLogin({ status: 'signin', reason: q }));
  }
  const a = new AcpAgent(choice || agentChoiceFor(entry), { cwd: agentHome(), timeoutMs });
  try {
    const methods = await a.authMethods();
    await a.openSession();
    if (!deep) {
      const last = readSettings().agentChecks?.[entry.id];
      if (last?.status === 'blocked') return withLogin({ status: 'blocked', reason: last.reason, checkedAt: last.checkedAt, methods });
      return withLogin({ status: 'ready', reason: 'Signed in.', methods });
    }
    const r = await a.prompt('Reply with exactly the word OK and nothing else. Do not use any tools.');
    const t = (r.text || '').trim();
    if (/^\W*ok\W*$/i.test(t)) return remember(withLogin({ status: 'ready', reason: 'Signed in and answering.', methods }));
    if (POLICY_RE.test(t)) return remember(withLogin({ status: 'blocked', reason: t.slice(0, 240), methods }));
    if (AUTH_RE.test(t)) return remember(withLogin({ status: 'signin', reason: t.slice(0, 240), methods }));
    return remember(withLogin({ status: 'ready', reason: `Answered: ${t.slice(0, 80)}`, methods }));
  } catch (e) {
    const m = String(e?.message || e);
    if (AUTH_RE.test(m) || e?.code === -32000) return remember(withLogin({ status: 'signin', reason: m.replace(/^[^:]+: /, '').slice(0, 240) }));
    if (POLICY_RE.test(m)) return remember(withLogin({ status: 'blocked', reason: m.slice(0, 240) }));
    return withLogin({ status: 'unknown', reason: m.slice(0, 240) });
  } finally { a.close(); }
}

function remember(s) {
  const all = readSettings().agentChecks || {};
  all[s.id] = { status: s.status, reason: s.reason, checkedAt: new Date().toISOString() };
  writeSettings({ agentChecks: all });
  return s;
}

/** Statuses for every listed agent, checked in parallel. */
export async function allStatuses({ deep = false, registry } = {}) {
  const list = await listAgents({ registry });
  return Promise.all(list.map((e) => agentStatus(e, { deep, timeoutMs: deep ? 120000 : 60000 })));
}

/**
 * Run a command where a person can use it: in this terminal (interactive), or in
 * a new terminal window (from the local UI). Resolves when it exits (terminal)
 * or once the window is open.
 */
export function runForPerson(cmd, { interactive, title = 'Sign in', env = {} } = {}) {
  const [bin, ...args] = cmd;
  if (interactive) {
    const r = spawnSync(bin, args, { stdio: 'inherit', env: agentEnv(env), cwd: agentHome(), shell: WIN && !/\.exe$/i.test(bin) });
    return Promise.resolve({ code: r.status });
  }
  const line = showCmd(cmd);
  let p;
  if (WIN) p = spawn('cmd.exe', ['/c', 'start', `"${title}"`, 'cmd.exe', '/k', line], { env: agentEnv(env), cwd: agentHome(), detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
  else if (process.platform === 'darwin') p = spawn('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(line)}`], { detached: true, stdio: 'ignore' });
  else p = spawn('x-terminal-emulator', ['-e', line], { env: agentEnv(env), cwd: agentHome(), detached: true, stdio: 'ignore' });
  p.on('error', () => {});
  p.unref();
  return Promise.resolve({ code: 0, opened: true });
}

/**
 * Sign in to one agent. First ACP's own way: an agent-managed method through
 * `authenticate` (the agent opens its browser login and answers when done), or
 * a terminal method run with its args. Otherwise the agent's own login command.
 * Then the status is polled until it reads Ready (or the time runs out).
 */
export async function signIn(entry, { interactive = false, pollMs = 3000, timeoutMs = 5 * 60 * 1000, onStep = () => {}, runner = runForPerson, choice } = {}) {
  const ch = choice || agentChoiceFor(entry);
  let how = null;
  const a = new AcpAgent(ch, { cwd: agentHome(), timeoutMs });
  try {
    const methods = await a.authMethods();
    const isTerminal = (m) => m.type === 'terminal' || !!m._meta?.['terminal-auth'];
    const terminal = methods.find(isTerminal);
    const managed = methods.find((m) => !isTerminal(m) && (!m.type || m.type === 'agent'));
    if (managed) {
      onStep(`Opening ${entry.label}'s sign-in (${managed.name || managed.id})…`);
      await a.authenticate(managed.id);
      how = `acp:${managed.id}`;
    } else if (terminal) {
      const t = terminal._meta?.['terminal-auth'] || terminal;
      const cmd = t.command ? [t.command, ...(t.args || [])] : [...ch.cmd, ...(t.args || [])];
      onStep(`Opening ${entry.label}'s sign-in in a terminal…`);
      await runner(cmd, { interactive, title: `Sign in to ${entry.label}`, env: ch.env || {} });
      how = `acp-terminal:${terminal.id}`;
    }
  } catch (e) { onStep(`${entry.label} has no sign-in over ACP (${String(e.message || e).slice(0, 120)}); using its own login.`); } finally { a.close(); }
  if (!how) {
    const cmd = loginCommand(entry);
    if (!cmd) return { ...(await agentStatus(entry, { choice: ch })), how: 'none', note: 'This agent has no sign-in we can start. Sign in to it the usual way, then check again.' };
    onStep(`Running: ${showCmd(cmd)}`);
    await runner(cmd, { interactive, title: `Sign in to ${entry.label}`, env: ch.env || {} });
    how = 'command';
  }
  // The agent stores its own sign-in; we only watch for the status to flip.
  const all = readSettings().agentChecks || {}; delete all[entry.id]; writeSettings({ agentChecks: all });
  const end = Date.now() + timeoutMs;
  let s;
  for (;;) {
    s = await agentStatus(entry, { choice: ch, timeoutMs: 60000 });
    if (s.status === 'ready' || Date.now() > end) break;
    onStep(`Waiting for you to finish signing in… (${STATUS_TEXT[s.status]})`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
  if (s.status === 'ready') s = await agentStatus(entry, { choice: ch, deep: true });
  return { ...s, how };
}

/** Remember registry agents found here, so --agent <id> can start them later. */
export function rememberAgents(list) {
  const agents = {};
  for (const e of list) if (e.source === 'registry' && e.installed) agents[e.id] = { label: e.label, launch: e.launch };
  writeSettings({ agents });
}
