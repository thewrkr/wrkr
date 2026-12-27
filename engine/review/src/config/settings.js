// Your choice of who runs the AI, remembered per user (not per repo, never in git):
//   ~/.config/thewrkr/settings.json  (WRKR_CONFIG_DIR overrides the folder)
// Environment variables and flags always win over this file.
import { allows, agentAllowed } from '../model/ai-policy.js';
import { readSettings } from '../../../../cli/ai/settings.js';

export { readSettings, settingsPath, writeSettings } from '../../../../cli/ai/settings.js';

/** Apply the saved choice to this process unless the environment already says otherwise. */
export function applySettings() {
  const s = readSettings();
  const ai = s.ai || {};
  const envSaysSomething = process.env.WRKR_AGENT || process.env.WRKR_AGENT_CMD || process.env.WRKR_AI;
  if (envSaysSomething) return s;
  // A saved choice the AI policy rules out is not applied.
  if (ai.mode && ai.mode !== 'none' && !allows(ai.mode === 'cloud' ? 'credits' : ai.mode)) return s;
  if (ai.mode === 'agent' && ai.agent && !agentAllowed(ai.agent)) return s;
  if (ai.mode === 'agent' && ai.agent) process.env.WRKR_AGENT = ai.agent;
  if (ai.mode) process.env.WRKR_AI = ai.mode;
  return s;
}
