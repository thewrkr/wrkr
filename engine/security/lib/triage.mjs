// AI triage for wrkr-security findings: confirm or dismiss each finding with
// the code in front of the model, explain the exploit and propose a fix.
// Model ladder: Claude Haiku 5.5 first (cheap); escalate to Claude Sonnet 5.5
// only when Haiku is unsure or wants to dismiss a high/critical finding.
// Uses the official Anthropic SDK; the key comes from the environment (BYOK).
// Or your own coding agent over ACP (`agent` option, --agent claude): no key, your plan pays,
// one model, no ladder.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { filesForAI } from "../../project.js";

// USD per million tokens (input, output). Haiku 5.5 price is for prompts up to 100K tokens.
export const PRICES = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2.0, out: 10.0 },
  "claude-opus-5-5": { in: 4.0, out: 20.0 },
};

const CHEAP = process.env.WRKR_AI_MODEL || "claude-haiku-5-5";
const STRONG = process.env.WRKR_AI_ESCALATE_MODEL || "claude-sonnet-5-5";

const SYSTEM = `You triage findings from a static security analyzer for a developer.
For each finding you get the analyzer's claim (rule, data path from attacker input to a dangerous call) and the relevant source code.
Decide whether it is a real, exploitable vulnerability in this code as written:
- true_positive: attacker-controlled data really reaches the sink in a dangerous form and nothing on the path neutralizes it.
- false_positive: the path is impossible (dead branch, constant value, overwritten variable, wrong collection key), the value is sanitized/validated/typed for this sink, or the sink is not dangerous here.
- uncertain: the code shown is not enough to decide.
Judge only from the code shown; do not assume protections you cannot see, and do not invent ones.
Be concrete and brief: "exploit" is the exact request/input an attacker sends and what happens; "fix" is the specific code change.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "confidence", "reason", "exploit", "fix"],
  properties: {
    verdict: { type: "string", enum: ["true_positive", "false_positive", "uncertain"] },
    confidence: { type: "integer", description: "0-100" },
    reason: { type: "string", description: "one or two sentences" },
    exploit: { type: "string", description: "concrete attacker input and effect, empty if false_positive" },
    fix: { type: "string", description: "specific code change, empty if false_positive" },
  },
};

function cacheDir() {
  const base = process.env.WRKR_CACHE_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "wrkr");
  const d = path.join(base, "ai");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function excerpt(root, finding) {
  // Lines around every step of the data path, merged per file, capped.
  const want = new Map();
  const add = (file, line) => {
    if (!file || !line) return;
    if (!want.has(file)) want.set(file, []);
    want.get(file).push(line);
  };
  for (const s of finding.trace || []) add(s.file, s.line);
  add(finding.file, finding.line);
  const forAI = filesForAI(root);
  let out = "";
  let budget = 260; // lines
  for (const [file, lines] of want) {
    let text;
    try {
      text = forAI.read(file).split(/\r?\n/);
    } catch {
      continue;
    }
    const ranges = lines
      .map((l) => [Math.max(1, l - 30), Math.min(text.length, l + 12)])
      .sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 3) last[1] = Math.max(last[1], r[1]);
      else merged.push([...r]);
    }
    out += `\n=== ${file}\n`;
    for (const [a, b] of merged) {
      for (let i = a; i <= b && budget > 0; i++, budget--) out += `${String(i).padStart(5)}| ${text[i - 1]}\n`;
      out += "  ...\n";
    }
  }
  return out;
}

function costOf(model, usage) {
  const p = PRICES[model] || PRICES["claude-sonnet-5-5"];
  const input = (usage.input_tokens || 0) + 1.25 * (usage.cache_creation_input_tokens || 0) + 0.1 * (usage.cache_read_input_tokens || 0);
  return (input * p.in + (usage.output_tokens || 0) * p.out) / 1e6;
}

export class Triage {
  constructor({ root, maxUsd = Number(process.env.WRKR_AI_MAX_USD || 2), log = () => {}, agent = null }) {
    this.root = root;
    this.maxUsd = maxUsd;
    this.log = log;
    this.agent = agent; // an AgentJudge (lib/agent.mjs), or null for the API
    this.cost = { usd: 0, model_calls: 0, input_tokens: 0, output_tokens: 0, cache_hits: 0, by_model: {}, ...(agent ? { paid_by: "your plan" } : {}) };
  }

  async api() {
    if (!this.client) {
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      this.client = new Anthropic({ maxRetries: 4 });
    }
    return this.client;
  }

  async askAgent(finding, claim, code) {
    const key = createHash("sha256").update(JSON.stringify([`agent:${this.agent.choice.id}`, SYSTEM, claim, code])).digest("hex");
    const cp = path.join(cacheDir(), `${key}.json`);
    if (fs.existsSync(cp)) {
      this.cost.cache_hits++;
      return JSON.parse(fs.readFileSync(cp, "utf8"));
    }
    const r = await this.agent.json(`${SYSTEM}\n\nYou may read files in this repository to check the claim; do not edit anything or run commands.\n\nFinding:\n${JSON.stringify(claim, null, 2)}\n\nCode:\n${code}`, SCHEMA);
    this.cost.model_calls++;
    const model = `agent:${this.agent.choice.id}`;
    const bm = (this.cost.by_model[model] ||= { calls: 0, usd: 0 });
    bm.calls++;
    const out = r.json || { verdict: "uncertain", confidence: 0, reason: "the agent's answer could not be used", exploit: "", fix: "" };
    out.model = r.model ? `${model} (${r.model})` : model;
    if (r.json) fs.writeFileSync(cp, JSON.stringify(out));
    return out;
  }

  async ask(model, finding, code, effort) {
    const claim = {
      rule: finding.rule,
      title: finding.title,
      severity: finding.severity,
      location: `${finding.file}:${finding.line}`,
      message: finding.message,
      data_path: (finding.trace || []).map((t) => `${t.file}:${t.line} ${t.note}`),
    };
    if (this.agent) return this.askAgent(finding, claim, code);
    const key = createHash("sha256").update(JSON.stringify([model, SYSTEM, claim, code])).digest("hex");
    const cp = path.join(cacheDir(), `${key}.json`);
    if (fs.existsSync(cp)) {
      this.cost.cache_hits++;
      return JSON.parse(fs.readFileSync(cp, "utf8"));
    }
    if (this.cost.usd >= this.maxUsd) return null;
    const client = await this.api();
    const resp = await client.messages.create({
      model,
      max_tokens: 4000,
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      output_config: { effort, format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: `Finding:\n${JSON.stringify(claim, null, 2)}\n\nCode:\n${code}` }],
    });
    const c = costOf(model, resp.usage);
    this.cost.usd += c;
    this.cost.model_calls++;
    this.cost.input_tokens += resp.usage.input_tokens || 0;
    this.cost.output_tokens += resp.usage.output_tokens || 0;
    const bm = (this.cost.by_model[model] ||= { calls: 0, usd: 0 });
    bm.calls++;
    bm.usd += c;
    if (resp.stop_reason === "refusal") return { verdict: "uncertain", confidence: 0, reason: "model declined", exploit: "", fix: "", model };
    const text = resp.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    let out;
    try {
      out = JSON.parse(text);
    } catch {
      out = { verdict: "uncertain", confidence: 0, reason: "unparseable model output", exploit: "", fix: "" };
    }
    out.model = model;
    fs.writeFileSync(cp, JSON.stringify(out));
    return out;
  }

  async judge(finding) {
    const code = excerpt(this.root, finding);
    let v = await this.ask(CHEAP, finding, code, "low");
    if (!v) return null;
    if (this.agent) return v; // one agent, one model: no ladder
    const high = finding.severity === "critical" || finding.severity === "high";
    if (v.verdict === "uncertain" || (v.verdict === "false_positive" && high && v.confidence < 85)) {
      const s = await this.ask(STRONG, finding, code, "medium");
      if (s) v = { ...s, escalated_from: { model: v.model, verdict: v.verdict, confidence: v.confidence } };
    }
    return v;
  }

  /** Triage the code findings of a report in place. Dependency/secret findings are not sent. */
  async run(report, { concurrency = this.agent ? 1 : 8, onlyIds = null } = {}) {
    const todo = report.findings.filter((f) => f.kind === "code" && (!onlyIds || onlyIds.includes(f.id)));
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const f = todo[i++];
        try {
          const v = await this.judge(f);
          if (v) f.ai = v;
        } catch (e) {
          if (e?.status === 401 || e?.agentFailed) throw e;
          this.log(`ai: ${f.id}: ${e.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
    // never cry wolf: confident false positives leave the main list (kept under `dismissed`)
    report.dismissed = report.dismissed || [];
    report.findings = report.findings.filter((f) => {
      if (f.ai?.verdict === "false_positive" && f.ai.confidence >= 70) {
        report.dismissed.push(f);
        return false;
      }
      return true;
    });
    report.cost = { ...report.cost, ...this.cost, usd: Math.round(this.cost.usd * 1e6) / 1e6 };
    if (this.cost.usd >= this.maxUsd) report.notes.push(`AI triage stopped at the $${this.maxUsd} budget (WRKR_AI_MAX_USD); remaining findings are untriaged.`);
    return report;
  }
}
