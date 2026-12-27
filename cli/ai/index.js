// One call for "who runs the AI here": detect agents, read .wrkr.yml's ai section, fetch the org
// policy when logged in, resolve (cli/ai/resolve.js), and give the environment for the tools.
import { detectAgents, defaultDetectDeps, detectKeys } from './detect.js';
import { resolveAi, childEnv, parseAiFlag, AiError, ORDER_TEXT } from './resolve.js';
import { getPolicy, effectivePolicy, describeSources } from './policy.js';
import { loadConfig, aiPolicy } from '#config';
import { Cloud, cloudConfig } from '../cloud.js';
import { agentNeedsYes } from '#review/src/model/agents.js';

export { AiError, parseAiFlag, ORDER_TEXT, describeSources };

export function cloudClient(env = process.env, client = { name: 'wrkr', version: '1' }) {
  const c = cloudConfig(env);
  return c.key ? new Cloud({ key: c.key, base: c.base, client }) : null;
}

/**
 * The rules for this repository: .wrkr.yml's ai.allow / ai.agents (in CI read from the base branch,
 * WRKR_CONFIG_REF) under the org's policy, which overrides the file. Throws AiError when the file
 * cannot be read at that ref: a pull request never gets its own copy instead.
 */
export function rulesFor({ root = process.cwd(), env = process.env, org = null } = {}) {
  let c;
  try { c = loadConfig(root, { ref: env.WRKR_CONFIG_REF || null }); } catch (e) { throw new AiError(e.message); }
  return { config: c, policy: effectivePolicy({ file: aiPolicy(c.effective), org, ref: c.ref ?? null }) };
}

/** { source, agent?, endpoint?, label, why, skipped, env, policy, org } — throws AiError (exit 2). */
export async function aiFor({ root = process.cwd(), env = process.env, flag = null, typed = true, interactive = false, ask, agents, cloud = cloudClient(env), policy } = {}) {
  const org = policy !== undefined ? policy : await getPolicy(cloud, { env });
  const { config, policy: rules } = rulesFor({ root, env, org });
  const list = agents ?? detectAgents(defaultDetectDeps(env));
  const r = await resolveAi({ flag: typeof flag === 'string' ? parseAiFlag(flag) : flag, typed, config: config.effective.ai ?? {}, agents: list, env, policy: rules, loggedIn: !!cloud, interactive, ask });
  const why = r.source === 'agent' && agentNeedsYes(r.agent, root);
  if (why) throw new AiError(why);
  return { ...r, env: childEnv(r, cloud?.key, rules), policy: org, rules };
}

/** Everything `wrkr ai` shows: agents, keys, endpoint, Cloud, the order, the policy and the choice. */
export async function aiReport({ root = process.cwd(), env = process.env, flag = null, agents } = {}) {
  const list = agents ?? detectAgents(defaultDetectDeps(env));
  const cloud = cloudClient(env);
  const policy = await getPolicy(cloud, { env });
  let choice;
  let rules = null;
  try { rules = rulesFor({ root, env, org: policy }).policy; } catch (e) { choice = { error: e.message }; }
  if (!choice) try { choice = await aiFor({ root, env, flag, agents: list, cloud, policy }); } catch (e) { choice = { error: e.message }; }
  return { agents: list, ...detectKeys(env), cloud: !!cloud, policy, rules, allowedText: rules ? describeSources(rules) : null, order: ORDER_TEXT, choice };
}
