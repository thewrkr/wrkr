// ai.allow / ai.agents for AI triage: never a source the policy rules out, never a fallback to one.
// lib/ai-policy.mjs is the same module as packages/review/src/ai-policy.js (a test keeps them equal).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyAiPolicy, allows, agentAllowed, allowedText, requireAllowed, PolicyError } from "../lib/ai-policy.mjs";
import { findBinary } from "../lib/index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER = path.join(here, "..", "bin", "thewrkr-security.mjs");
const engine = findBinary();

test("one policy module for review and security: the two copies are byte-equal", () => {
  const review = path.join(here, "..", "..", "review", "src", "ai-policy.js");
  if (!fs.existsSync(review)) return; // packed alone
  assert.equal(fs.readFileSync(path.join(here, "..", "lib", "ai-policy.mjs"), "utf8"), fs.readFileSync(review, "utf8"));
});

test("triage: nothing set allows everything; agent-only takes keys and endpoints out of the environment", () => {
  assert.ok(allows("key", {}) && allows("credits", {}) && agentAllowed("claude", {}));
  const env = { WRKR_AI_ALLOW: "agent", ANTHROPIC_API_KEY: "sk-x", ANTHROPIC_BASE_URL: "https://x.test", WRKR_API_KEY: "k" };
  applyAiPolicy(env);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(allows("credits", env), false, "credits are ruled out, so the Cloud triage branch is never taken");
  assert.throws(() => requireAllowed("key", null, env), (e) => e instanceof PolicyError && e.exitCode === 2
    && e.message === "The AI policy for this repository does not allow your own API key. Allowed: your coding agent, or no AI.");
});

test("triage: ai.agents lists the agents; --agent outside it is refused; WRKR_AI names the one source", () => {
  const env = { WRKR_AI_ALLOW: "agent", WRKR_AI_AGENTS: "claude" };
  assert.ok(agentAllowed("claude", env));
  assert.equal(agentAllowed("codex", env), false);
  assert.equal(allowedText(env), "your coding agent (claude), or no AI");
  assert.throws(() => requireAllowed("agent", "codex", env), /does not allow the agent codex/);
  assert.throws(() => applyAiPolicy({ WRKR_AI: "cloud", WRKR_AI_ALLOW: "agent" }), /does not allow the wrkr Cloud credits/);
  const named = { WRKR_AI: "key", WRKR_AI_ALLOW: "key,endpoint", ANTHROPIC_API_KEY: "sk", WRKR_AGENT: "claude", WRKR_AI_URL: "https://x.test" };
  applyAiPolicy(named);
  assert.equal(named.WRKR_AGENT, undefined);
  assert.equal(named.WRKR_AI_URL, undefined);
  assert.equal(named.ANTHROPIC_API_KEY, "sk");
  const own = { WRKR_AI: "endpoint", WRKR_AI_URL: "https://x.test", ANTHROPIC_API_KEY: "sk", OPENAI_API_KEY: "sk-other" };
  applyAiPolicy(own);
  assert.deepEqual([own.ANTHROPIC_API_KEY, own.OPENAI_API_KEY], ["none", undefined], "an address of one's own never gets a provider's key");
});

function repoWithDiff() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrkr-secai-"));
  const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "a.py"), "x = 1\n"); g("add", "-A"); g("commit", "-qm", "base");
  fs.writeFileSync(path.join(dir, "a.py"), "x = 2\n"); g("add", "-A"); g("commit", "-qm", "change");
  return dir;
}

test("thewrkr-security --ai: a source the policy rules out is exit 2 before anything is scanned or sent", { skip: !engine && "no wrkr-security engine here" }, () => {
  const dir = repoWithDiff();
  const base = {};
  for (const k of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "WRKR_SECURITY_BIN"]) if (process.env[k]) base[k] = process.env[k];
  const run = (args, env) => spawnSync(process.execPath, [WRAPPER, "--path", dir, ...args], { cwd: dir, encoding: "utf8", env: { ...base, ...env }, timeout: 120000 });
  const a = run(["--agent", "claude"], { WRKR_AI_ALLOW: "key" });
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.match(a.stderr, /does not allow your coding agent\. Allowed: your own API key, or no AI\./);
  const b = run(["--ai"], { WRKR_AI: "cloud", WRKR_AI_ALLOW: "agent", WRKR_API_KEY: "k", WRKR_API_URL: "http://127.0.0.1:1" });
  assert.equal(b.status, 2, b.stdout + b.stderr);
  assert.match(b.stderr, /does not allow the wrkr Cloud credits/);
  // Auto with a disallowed key in the environment: static results only, no call to the key's provider.
  const c = run(["--ai"], { WRKR_AI_ALLOW: "agent", ANTHROPIC_API_KEY: "sk-ant-not-real", ANTHROPIC_BASE_URL: "http://127.0.0.1:1" });
  assert.notEqual(c.status, 2, c.stdout + c.stderr);
  assert.match(c.stderr, /static results only/);
});
