// Which AI sources this run may use: the repository's .wrkr.yml (ai.allow, ai.agents) under the
// org's policy, decided by the wrkr CLI and passed down as
//   WRKR_AI_ALLOW   agent,key,endpoint,credits (any subset; "none": no AI at all)
//   WRKR_AI_AGENTS  claude,codex (missing: any agent)
//   WRKR_AI         the source the CLI picked: agent | key | endpoint | cloud | none
// Nothing set: everything is allowed, as before. The review never falls back on its own to a
// source the policy rules out: applyAiPolicy() takes the rest out of the environment, and the
// places that actually call an AI (llm.js getClient / the agent, cloud.js) check again.

const LIST = (v) => (v == null || String(v).trim() === '' ? null : String(v).split(',').map((s) => s.trim()).filter(Boolean));
const TEXT = { agent: 'your coding agent', key: 'your own API key', endpoint: 'your own model endpoint', credits: 'the wrkr Cloud credits' };

export class PolicyError extends Error {
  constructor(message) { super(message); this.exitCode = 2; this.code = 'ai_not_allowed'; }
}

/** { sources: [..] | null (any), agents: [..] | null (any) } */
export function aiPolicy(env = process.env) {
  const s = LIST(env.WRKR_AI_ALLOW);
  return { sources: s ? s.filter((x) => x !== 'none') : null, agents: LIST(env.WRKR_AI_AGENTS) };
}

export function allows(source, env = process.env) {
  const p = aiPolicy(env);
  return !p.sources || p.sources.includes(source);
}

export function agentAllowed(id, env = process.env) {
  const p = aiPolicy(env);
  return allows('agent', env) && (!p.agents || p.agents.includes(id));
}

/** "your coding agent (claude), or no AI" */
export function allowedText(env = process.env) {
  const p = aiPolicy(env);
  if (!p.sources) return 'any AI source';
  const list = p.sources.map((s) => (s === 'agent' && p.agents ? `${TEXT.agent} (${p.agents.join(', ')})` : TEXT[s] ?? s));
  return list.length ? `${list.join(', ')}, or no AI` : 'no AI only';
}

export function refuse(what, env = process.env) {
  return new PolicyError(`The AI policy for this repository does not allow ${what}. Allowed: ${allowedText(env)}.`);
}

/** Throw unless `source` (agent | key | endpoint | credits) may run; agent: its id. */
export function requireAllowed(source, agent = null, env = process.env) {
  if (!allows(source, env)) throw refuse(TEXT[source] ?? source, env);
  if (source === 'agent' && agent && !agentAllowed(agent, env)) throw refuse(`the agent ${agent}`, env);
}

const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY'];
const ENDPOINT = ['ANTHROPIC_BASE_URL', 'WRKR_AI_URL'];
const AGENT = ['WRKR_AGENT', 'WRKR_AGENT_CMD'];
const drop = (env, keys) => { for (const k of keys) delete env[k]; };

/**
 * Leave in the environment only the AI this run may use (env is changed in place).
 * WRKR_AI names one source: only that one stays, and it must be allowed (else PolicyError).
 * Without WRKR_AI (auto) every source the policy rules out is removed, so auto cannot pick it.
 */
export function applyAiPolicy(env = process.env) {
  const mode = env.WRKR_AI;
  const agentId = env.WRKR_AGENT || (env.WRKR_AGENT_CMD ? 'custom' : null);
  if (mode === 'agent') { requireAllowed('agent', agentId, env); drop(env, [...KEYS, ...ENDPOINT]); }
  else if (mode === 'key') { requireAllowed('key', null, env); drop(env, [...AGENT, ...ENDPOINT]); }
  else if (mode === 'endpoint') {
    requireAllowed('endpoint', null, env);
    drop(env, AGENT);
    if (env.WRKR_AI_URL) env.ANTHROPIC_BASE_URL = env.WRKR_AI_URL;
    // The endpoint gets its own key (WRKR_AI_KEY), never the one for Anthropic or OpenAI. The SDK needs some key.
    drop(env, KEYS);
    env.ANTHROPIC_API_KEY = env.WRKR_AI_KEY || 'none';
  } else if (mode === 'cloud') { requireAllowed('credits', null, env); drop(env, [...AGENT, ...KEYS, ...ENDPOINT]); }
  else if (mode === 'none') drop(env, [...AGENT, ...KEYS, ...ENDPOINT]);
  else {
    if (!allows('key', env)) drop(env, KEYS);
    if (!allows('endpoint', env)) drop(env, ENDPOINT);
    if (!allows('agent', env) || (agentId && !agentAllowed(agentId, env))) drop(env, AGENT);
  }
  return aiPolicy(env);
}
