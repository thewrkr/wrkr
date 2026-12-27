// Which coding agents are on this computer, and is each one signed in? (`wrkr ai`, `wrkr ui`)
// Five we know: Claude Code (also the copy the Claude desktop app ships), Codex, Gemini CLI,
// opencode, Copilot CLI; plus any ACP agent named in WRKR_AGENT_CMD. Checks are local and
// quick: the agent's own status command or its own sign-in file. We never read a token's
// value: only whether the agent says it is signed in.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentEnv, agentHome, startArgs, which } from '../../engine/project.js';
import { claudeSignedIn } from '#review/src/model/agents.js';

export const AGENTS = {
  claude: { label: 'Claude Code', bin: 'claude', acp: ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.116.0'], login: (exe) => [exe, 'auth', 'login'], install: 'npm i -g @anthropic-ai/claude-code, or the Claude desktop app' },
  codex: { label: 'Codex', bin: 'codex', acp: ['npx', '-y', '@agentclientprotocol/codex-acp@2.13.0'], login: (exe) => [exe, 'login'], install: 'npm i -g @openai/codex' },
  gemini: { label: 'Gemini CLI', bin: 'gemini', acp: (exe) => [exe, '--experimental-acp'], login: (exe) => [exe], install: 'npm i -g @google/gemini-cli' },
  opencode: { label: 'opencode', bin: 'opencode', acp: (exe) => [exe, 'acp'], login: (exe) => [exe, 'auth', 'login'], install: 'npm i -g opencode-ai' },
  copilot: { label: 'Copilot CLI', bin: 'copilot', acp: (exe) => [exe, '--acp'], login: (exe) => [exe, 'login'], install: 'npm i -g @github/copilot' },
};
export const AGENT_IDS = Object.keys(AGENTS);

function listDir(d) { try { return readdirSync(d); } catch { return []; } }
function cmpVer(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}

/** The newest claude.exe the Claude desktop app keeps under %LOCALAPPDATA%/Claude-Data/<id>/claude-code/<ver>/<hash>/. */
export function bundledClaude(env = process.env, { exists = existsSync, list = listDir } = {}) {
  if (!env.LOCALAPPDATA) return null;
  const base = join(env.LOCALAPPDATA, 'Claude-Data');
  let best = null;
  for (const d of list(base)) {
    const cc = join(base, d, 'claude-code');
    for (const ver of list(cc)) {
      if (!/^\d+(\.\d+)*$/.test(ver)) continue;
      for (const h of list(join(cc, ver))) {
        const exe = join(cc, ver, h, 'claude.exe');
        if (exists(exe) && (!best || cmpVer(ver, best.ver) > 0)) best = { ver, exe };
      }
    }
  }
  return best?.exe ?? null;
}

function run(cmd, { env = process.env, timeout = 15000 } = {}) {
  const [bin, ...args] = cmd;
  const r = spawnSync(...startArgs(bin, args, { encoding: 'utf8', timeout, env: agentEnv({}, env), cwd: agentHome() }));
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const nonEmpty = (f) => { try { return statSync(f).size > 2; } catch { return false; } };

export function defaultDetectDeps(env = process.env) {
  return { env, which: (n) => which(n, env), run: (cmd) => run(cmd, { env }), home: env.WRKR_HOME || homedir(), exists: existsSync, readJson, nonEmpty, bundledClaude: () => bundledClaude(env) };
}

// Is it signed in? true / false / null (we cannot tell without asking the agent itself).
const SIGNED_IN = {
  claude(exe, d) {
    const r = d.run([exe, 'auth', 'status']);
    const s = claudeSignedIn(r.out);
    if (s !== null) return s;
    return /logged in|signed in/i.test(r.out) && !/not (logged|signed) in/i.test(r.out) ? true : null;
  },
  codex(exe, d) {
    if (d.nonEmpty(join(d.home, '.codex', 'auth.json'))) return true;
    const r = d.run([exe, 'login', 'status']);
    return r.code === 0 && !/not logged in/i.test(r.out);
  },
  gemini(_exe, d) {
    if (d.env.GEMINI_API_KEY || d.env.GOOGLE_API_KEY) return true;
    return d.nonEmpty(join(d.home, '.gemini', 'oauth_creds.json'));
  },
  opencode(_exe, d) {
    const auth = d.readJson(join(d.env.XDG_DATA_HOME || join(d.home, '.local', 'share'), 'opencode', 'auth.json'));
    return !!auth && Object.keys(auth).length > 0;
  },
  copilot(_exe, d) {
    if (d.env.COPILOT_GITHUB_TOKEN) return true;
    const cfg = d.readJson(join(d.home, '.copilot', 'config.json'));
    if (cfg?.logged_in_users?.length || cfg?.last_logged_in_user) return true;
    return cfg ? false : null;
  },
};

/**
 * Every known agent: { id, label, installed, where, signedIn: true|false|null, reason, login, acp }.
 * login and acp are argv arrays (how to sign in; how to start its ACP server).
 */
export function detectAgents(deps = defaultDetectDeps()) {
  const out = [];
  for (const [id, a] of Object.entries(AGENTS)) {
    let where = deps.which(a.bin);
    let bundled = false;
    if (!where && id === 'claude') { where = deps.bundledClaude(); bundled = !!where; }
    if (!where) { out.push({ id, label: a.label, installed: false, where: null, signedIn: null, reason: `Not installed (${a.install}).` }); continue; }
    let signedIn = null;
    try { signedIn = SIGNED_IN[id](where, deps); } catch { signedIn = null; }
    const acp = typeof a.acp === 'function' ? a.acp(where) : a.acp;
    out.push({
      id, label: bundled ? `${a.label} (from the Claude desktop app)` : a.label, installed: true, where, bundled, signedIn,
      reason: signedIn === true ? 'Signed in.' : signedIn === false ? 'Installed, not signed in.' : 'Installed; sign-in not known until it is used.',
      login: a.login(where), acp, ...(id === 'claude' ? { acpEnv: { CLAUDE_CODE_EXECUTABLE: where } } : {}),
    });
  }
  if (deps.env.WRKR_AGENT_CMD) {
    out.push({ id: 'custom', label: 'Your agent (WRKR_AGENT_CMD)', installed: true, where: deps.env.WRKR_AGENT_CMD, signedIn: null, reason: 'Named in WRKR_AGENT_CMD.', login: null, acp: splitCmd(deps.env.WRKR_AGENT_CMD) });
  }
  return out;
}

export function splitCmd(s) { return (s.match(/"[^"]*"|\S+/g) || []).map((x) => x.replace(/^"|"$/g, '')); }

/** Keys and endpoints found in the environment (names only, never values). */
export function detectKeys(env = process.env) {
  return {
    keys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].filter((k) => env[k]?.trim()),
    endpoint: env.WRKR_AI_URL?.trim() || null,
  };
}
