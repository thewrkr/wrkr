// Who runs the AI part of a local check (docs/flows.md D1): in this order, the first that works
//   agent     your coding agent on this computer over ACP (Claude Code, Codex, Gemini, opencode, Copilot)
//   key       your own ANTHROPIC_API_KEY / OPENAI_API_KEY
//   endpoint  any OpenAI-compatible URL (WRKR_AI_URL; ai.endpoint in .wrkr.yml once you named the same one)
//   credits   the wrkr Cloud's credits: only after you said yes once (asked the first time)
//   none      the checks that need no AI, and a hand-off pack for an agent
// --ai (or ai.source in .wrkr.yml) picks one. Your org's policy (GET /v1/policy) can rule a
// source out: asked for by name, that is an error (exit 2) with the admin's words.
import { allowed, describeSources, policyEnv, effectivePolicy } from './policy.js';
import { readSettings, writeSettings } from './settings.js';

export class AiError extends Error {
  constructor(message) { super(message); this.exitCode = 2; }
}

export const SOURCES = ['auto', 'agent', 'key', 'endpoint', 'credits', 'none'];
const KNOWN_IDS = ['claude', 'codex', 'gemini', 'opencode', 'copilot'];

/** --ai auto | agent[:id] | key | endpoint[:URL] | credits | none */
export function parseAiFlag(s) {
  if (!s) return null;
  const m = String(s).match(/^(auto|agent|key|endpoint|credits|none)(?::(.+))?$/);
  if (!m) throw new AiError(`--ai must be auto, agent, agent:<name>, key, endpoint, endpoint:<url>, credits or none (got "${s}")`);
  return { source: m[1], agent: m[1] === 'agent' ? m[2] : undefined, endpoint: m[1] === 'endpoint' ? m[2] : undefined };
}

const keyName = (env) => (env.ANTHROPIC_API_KEY?.trim() ? 'ANTHROPIC_API_KEY' : env.OPENAI_API_KEY?.trim() ? 'OPENAI_API_KEY' : null);

/** The environment the review / security tools are started with, for a resolved source. */
export function childEnv(r, cloudKey, policy = null) {
  return { ...sourceEnv(r, cloudKey), ...policyEnv(policy) };
}

function sourceEnv(r, cloudKey) {
  switch (r.source) {
    case 'agent': return r.agent === 'custom' ? { WRKR_AI: 'agent' } : { WRKR_AI: 'agent', WRKR_AGENT: r.agent };
    case 'key': return { WRKR_AI: 'key' };
    case 'endpoint': return { WRKR_AI: 'endpoint', WRKR_AI_URL: r.endpoint };
    case 'credits': return { WRKR_AI: 'cloud', ...(cloudKey ? { WRKR_API_KEY: cloudKey } : {}) };
    default: return { WRKR_AI: 'none' };
  }
}

/**
 * Decide. Inputs are plain data so this is easy to test:
 *   flag      parsed --ai (or null); config: effective .wrkr.yml `ai` section
 *   agents    detectAgents(); env; policy (or null); loggedIn: a Cloud token or key is there
 *   typed     --ai stands on the user's own command line (false: a calling agent asked for it)
 *   interactive + ask(question) -> Promise<boolean>: the first-time question about credits
 * Returns { source, agent?, endpoint?, label, why, skipped: [reasons] }.
 */
export async function resolveAi({ flag = null, typed = true, config = {}, agents = [], env = process.env, policy = null, loggedIn = false, interactive = false, ask = async () => false, settingsEnv = env } = {}) {
  const want = flag ?? (config.source && config.source !== 'auto' ? { source: config.source, agent: config.agent, endpoint: config.endpoint } : { source: 'auto' });
  const byName = want.source !== 'auto';
  const from = flag ? '--ai' : 'ai.source in .wrkr.yml';
  const settings = readSettings(settingsEnv);
  const skipped = [];
  const pol = policy && !policy.by && policy.local ? effectivePolicy({ org: policy }) : policy;
  policy = pol;
  // Only agents the policy lets run are candidates in auto (and for a bare --ai agent).
  const agentOk = (id) => !pol?.agents || pol.agents.includes(id);
  const usable = (agentId) => agents.find((a) => a.id === agentId && a.installed);

  const check = (cand) => {
    const p = allowed(policy, cand);
    if (p.ok) return cand;
    if (byName) throw new AiError(p.message);
    skipped.push(p.message);
    return null;
  };

  const tryAgent = () => {
    const named = want.agent ?? (byName ? config.agent : null) ?? config.agent ?? settings.ai?.agent ?? (env.WRKR_AGENT_CMD ? 'custom' : null);
    if (byName && want.source === 'agent') {
      const id = named ?? agents.find((a) => a.installed && a.signedIn === true && agentOk(a.id))?.id;
      if (!id) throw new AiError(`No coding agent is signed in on this computer. Run \`wrkr ai\` to see them and sign in.`);
      const a = usable(id);
      // Not one of the five we detect: an agent from the public ACP registry, found by the review tool itself.
      if (!a && !KNOWN_IDS.includes(id) && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) return check({ source: 'agent', agent: id, label: `${id} (your agent; your plan pays)`, why: `asked for by ${from}` });
      if (!a) throw new AiError(`${id} is not installed here (\`wrkr ai\` lists what is).`);
      if (a.signedIn === false) throw new AiError(`${a.label} is installed but not signed in: run \`wrkr ai signin ${id}\` (or ${a.login?.join(' ')}).`);
      return check({ source: 'agent', agent: id, label: `${a.label} (your agent; your plan pays)`, why: `asked for by ${from}` });
    }
    const pick = (named && agentOk(named) && usable(named)?.signedIn !== false && usable(named)) || agents.find((a) => a.installed && a.signedIn === true && agentOk(a.id));
    if (!pick || (pick.signedIn !== true && pick.id !== 'custom' && pick.id !== named)) return null;
    return check({ source: 'agent', agent: pick.id, label: `${pick.label} (your agent; your plan pays)`, why: pick.signedIn ? 'signed in on this computer' : 'named in your settings' });
  };
  const tryKey = () => {
    const k = keyName(env);
    if (!k) { if (byName) throw new AiError(`--ai key needs ANTHROPIC_API_KEY or OPENAI_API_KEY in the environment.`); return null; }
    return check({ source: 'key', label: `your ${k === 'ANTHROPIC_API_KEY' ? 'Anthropic' : 'OpenAI'} key`, why: `${k} is set` });
  };
  const tryEndpoint = () => {
    const url = want.endpoint ?? env.WRKR_AI_URL?.trim() ?? config.endpoint;
    if (!url) { if (byName) throw new AiError('--ai endpoint needs a URL: --ai endpoint:https://..., or WRKR_AI_URL.'); return null; }
    try { new URL(url); } catch { throw new AiError(`Not a URL: ${url}`); }
    const c = check({ source: 'endpoint', endpoint: url, label: `your endpoint ${new URL(url).host}`, why: 'an OpenAI-compatible endpoint is set' });
    // The code goes there, and a key: only to an address the user named, never to one only the project (or a calling agent) names.
    const mine = [env.WRKR_AI_URL?.trim(), typed ? flag?.endpoint : null].some((u) => u && URL.canParse(u) && new URL(u).href === new URL(url).href);
    if (c && !mine) throw new AiError(`${flag?.endpoint ? 'The calling agent' : '.wrkr.yml'} names ${url} for the AI. Your code would be sent there, and you have not named this address yourself, so nothing was sent. To allow it: set WRKR_AI_URL=${url} in your shell, or run with --ai endpoint:${url}. To go on without it: --ai none.`);
    return c;
  };
  const tryCredits = async () => {
    if (!loggedIn) { if (byName) throw new AiError('Cloud credits need `wrkr login` (or WRKR_API_KEY) first.'); return null; }
    const c = check({ source: 'credits', label: 'the wrkr Cloud credits', why: 'logged in' });
    if (!c) return null;
    const said = settings.credits?.consent;
    if (said === 'yes') return c;
    if (said === 'no' && !byName) { skipped.push('You said no to Cloud credits (`wrkr ai credits on` changes that).'); return null; }
    if (!interactive) {
      if (byName) throw new AiError('The first use of Cloud credits needs a yes: run this in a terminal, or `wrkr ai credits on` once.');
      skipped.push('Cloud credits are not used until you say yes once (`wrkr ai credits on`).');
      return null;
    }
    const yes = await ask('No coding agent, key or endpoint is set up. Use your wrkr Cloud credits for the AI part? (a review is $0.50; you can change this with `wrkr ai credits off`) [y/N] ');
    writeSettings({ credits: { consent: yes ? 'yes' : 'no', at: new Date().toISOString() } }, settingsEnv);
    if (!yes) { skipped.push('You said no to Cloud credits.'); if (byName) throw new AiError('Cloud credits not used: you said no.'); return null; }
    return c;
  };
  const tryNone = () => check({ source: 'none', label: 'no AI: the checks that need none, and a hand-off pack', why: byName ? `asked for by ${from}` : 'nothing else is set up' });

  const steps = { agent: tryAgent, key: tryKey, endpoint: tryEndpoint, credits: tryCredits, none: tryNone };
  if (byName) {
    if (!steps[want.source]) throw new AiError(`Unknown AI source "${want.source}".`);
    return { ...(await steps[want.source]()), skipped };
  }
  for (const s of ['agent', 'key', 'endpoint', 'credits']) {
    const r = await steps[s]();
    if (r) return { ...r, skipped };
  }
  const none = tryNone();
  if (!none) throw new AiError(`${skipped.join(' ')} Nothing allowed is set up here. Allowed: ${describeSources(pol)}.`);
  return { ...none, skipped };
}

export const ORDER_TEXT = 'agent → key → endpoint → credits (asks first) → none';
