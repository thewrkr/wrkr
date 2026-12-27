// AI triage on your own coding agent (Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode,
// or any ACP agent via WRKR_AGENT_CMD): no key, your plan pays, $0 to the wrkr.
// The ACP client and the list of agents are the review's; the agent may read files in the
// repository and nothing else (every edit and command is refused).

import { AcpAgent, extractJSON, schemaErrors } from "../../review/src/model/acp.js";

export { agentChoice } from "../../review/src/model/agents.js";

export class AgentJudge {
  constructor(choice, { cwd, timeoutMs = 10 * 60 * 1000 } = {}) {
    this.choice = choice;
    this.agent = new AcpAgent(choice, { cwd, timeoutMs });
  }

  /** One JSON answer that matches `schema`; one retry that names what was wrong. */
  async json(prompt, schema) {
    const base = `${prompt}\n\nAnswer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:\n${JSON.stringify(schema)}`;
    let p = base;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.agent.prompt(p);
      const j = extractJSON(r.text);
      const errs = j ? schemaErrors(j, schema) : ["the answer was not JSON"];
      if (!errs.length) return { json: j, model: r.model || null, usage: r.usage || null };
      p = `${base}\n\nYour previous answer could not be used: ${errs.slice(0, 5).join("; ")}. Answer again with only the JSON object.`;
    }
    return { json: null, model: this.agent.model };
  }

  close() {
    this.agent.close();
  }
}
