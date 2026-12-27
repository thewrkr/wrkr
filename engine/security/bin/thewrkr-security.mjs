#!/usr/bin/env node
// thewrkr-security: zero-config entry point (also installed as `wrkr-security`).
//   npx @thewrkr/security                          scan the current repo (no key needed)
//   npx @thewrkr/security --json --diff - < x.diff only what the diff adds or touches, as wrkr.report/v1
//   npx @thewrkr/security --json --base origin/main --sarif out.sarif
//   npx @thewrkr/security --json --pr 12           only what pull request 12 changes (gh or GITHUB_TOKEN)
//   npx @thewrkr/security --ai                     + AI triage (ANTHROPIC_API_KEY, or WRKR_API_KEY for wrkr Cloud)
//   npx @thewrkr/security --agent claude           + AI triage on your own coding agent over ACP (no key; also codex, gemini, copilot, opencode)
//   npx @thewrkr/security explain --report r.json --id <finding id>
// Every other flag goes to the engine binary, prebuilt for this platform (no Rust needed).

import "../../project.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBinary, notFoundMessage } from "../lib/binary.mjs";
import { applyAiPolicy, allows, requireAllowed } from "../lib/ai-policy.mjs";

function take(args, flag, hasValue) {
  const i = args.indexOf(flag);
  if (i < 0) return hasValue ? undefined : false;
  const v = hasValue ? args[i + 1] : true;
  args.splice(i, hasValue ? 2 : 1);
  return v;
}

function engine() {
  const found = findBinary();
  if (!found) {
    console.error(notFoundMessage());
    process.exit(2);
  }
  return found.bin;
}

const run = (bin, args, stdio) => spawnSync(bin, args, { stdio, env: process.env, windowsHide: true });

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "security") args.shift(); // `thewrkr security ...` via an umbrella CLI

  if (args[0] === "explain" || args[0] === "fix") {
    args.shift();
    const reportPath = take(args, "--report", true);
    const id = take(args, "--id", true);
    if (!reportPath || !id) {
      console.error("usage: thewrkr-security explain --report report.json --id <finding id>");
      process.exit(2);
    }
    const report = readNative(engine(), reportPath);
    const bare = id.replace(/^security:/, "");
    const f = [...report.findings, ...(report.dismissed || [])].find((x) => x.id === bare);
    if (!f) {
      console.error(`no finding with id ${id}`);
      process.exit(2);
    }
    const { Triage } = await import("../lib/triage.mjs");
    const judge = await agentJudge(take(args, "--agent", true), report.root);
    const t = new Triage({ root: report.root, log: (m) => console.error(m), agent: judge });
    try {
      const v = await t.judge(f);
      console.log(JSON.stringify({ finding: f, ai: v, cost: t.cost }, null, 2));
    } finally {
      judge?.close();
    }
    return;
  }

  const bin = engine();
  const agentName = take(args, "--agent", true);
  const ai = take(args, "--ai", false) || !!agentName;
  // The AI policy (.wrkr.yml ai.allow / the org's, passed by the wrkr CLI): triage never runs on a
  // source it rules out, and never falls back to one on its own.
  if (ai) {
    try {
      if (agentName) requireAllowed("agent", agentName);
      applyAiPolicy(process.env);
    } catch (e) {
      console.error(`thewrkr-security: ${e.message}`);
      process.exit(2);
    }
  }
  if (!ai) {
    const r = run(bin, args, "inherit");
    if (r.error) {
      console.error(`thewrkr-security: cannot start ${bin}: ${r.error.message}`);
      process.exit(2);
    }
    process.exit(r.status ?? 2);
  }

  // --ai: scan to the engine's own JSON, triage, then render in the requested format
  const fmt = take(args, "--format", true) || take(args, "-f", true) || (take(args, "--json", false) ? "json" : "text");
  const output = take(args, "--output", true) || take(args, "-o", true);
  const sarif = take(args, "--sarif", true);
  const failOn = take(args, "--fail-on", true);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wrkr-"));
  const raw = path.join(tmp, "report.json");
  const scan = run(bin, [...args, "--format", "native", "--output", raw], ["inherit", "inherit", "inherit"]);
  if (scan.status !== 0 && scan.status !== 1) process.exit(scan.status ?? 2);
  const report = JSON.parse(fs.readFileSync(raw, "utf8"));
  report.target = report.target || {};

  const judge = await agentJudge(agentName, report.root);
  if (judge) {
    const { Triage } = await import("../lib/triage.mjs");
    console.error(`AI triage: ${judge.choice.label} on this computer (your own plan pays; no API key)`);
    const t = new Triage({ root: report.root, log: (m) => console.error(m), agent: judge });
    try {
      await t.run(report);
    } finally {
      judge.close();
    }
    report.target.ai_source = "agent";
    report.target.ai_agent = judge.choice.id;
  } else if ((!process.env.WRKR_AI || process.env.WRKR_AI === "cloud") && allows("credits") && process.env.WRKR_API_KEY && process.env.WRKR_API_URL) {
    // wrkr Cloud: same contract, hosted model + shared fix memory
    const res = await fetch(`${process.env.WRKR_API_URL.replace(/\/$/, "")}/v1/security/triage`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.WRKR_API_KEY}` },
      body: JSON.stringify(report),
    });
    if (!res.ok) {
      console.error(`wrkr Cloud triage failed: HTTP ${res.status}`);
      process.exit(2);
    }
    Object.assign(report, await res.json());
    report.target.ai_source = "credits";
  } else if ((process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) && allows(process.env.ANTHROPIC_BASE_URL ? "endpoint" : "key")) {
    const { Triage } = await import("../lib/triage.mjs");
    const t = new Triage({ root: report.root, log: (m) => console.error(m) });
    await t.run(report);
    report.target.ai_source = process.env.ANTHROPIC_BASE_URL ? "endpoint" : "key";
  } else {
    const why = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "your AI policy does not allow that key" : "no ANTHROPIC_API_KEY or WRKR_API_KEY set";
    report.notes.push(`--ai: ${why}; showing static results only.`);
    console.error(`--ai: ${why}; showing static results only.`);
  }

  const triaged = path.join(tmp, "triaged.json");
  fs.writeFileSync(triaged, JSON.stringify(report, null, 2));
  const renderArgs = ["render", triaged, "--format", fmt];
  if (output) renderArgs.push("--output", output);
  const r = run(bin, renderArgs, "inherit");
  if (sarif) run(bin, ["render", triaged, "--format", "sarif", "--output", sarif], "inherit");
  if (r.status !== 0) process.exit(r.status ?? 2);
  const order = ["low", "medium", "high", "critical"];
  if (failOn && report.findings.some((f) => order.indexOf(f.severity) >= order.indexOf(failOn))) process.exit(1);
}

/** The ACP agent named by --agent (or WRKR_AGENT / WRKR_AGENT_CMD), or null. */
async function agentJudge(name, root) {
  if (!name && !process.env.WRKR_AGENT && !process.env.WRKR_AGENT_CMD) return null;
  requireAllowed("agent", name || process.env.WRKR_AGENT || "custom");
  const { agentChoice, AgentJudge } = await import("../lib/agent.mjs");
  const choice = agentChoice(name || process.env.WRKR_AGENT);
  return choice ? new AgentJudge(choice, { cwd: root }) : null;
}

/** A saved report in either schema, as the engine's own JSON (the engine converts). */
function readNative(bin, file) {
  const r = spawnSync(bin, ["render", file, "--format", "native"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) {
    console.error(`cannot read report ${file}: ${(r.stderr || "").trim()}`);
    process.exit(2);
  }
  return JSON.parse(r.stdout);
}

main().catch((e) => {
  console.error(`thewrkr-security: ${e.message}`);
  process.exit(2);
});
