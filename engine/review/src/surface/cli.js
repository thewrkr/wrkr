#!/usr/bin/env node
// wrkr-review CLI. Zero config: run it inside a git repo on a branch.
//   wrkr-review                      review current branch (+ uncommitted changes) against main
//   wrkr-review --base main --head feature --json
//   wrkr-review --pr 123             fetch PR 123 from origin and review it (uses gh for title/body if present)
//   wrkr-review github               GitHub Action mode: post review comments + check run
//   wrkr-review context --json       the context pack only, for an agent that brings its own model
//   wrkr-review explain|apply <result.json> <finding-id>
//   wrkr-review mcp                  MCP server over stdio
import { newFiles, writeProject } from '../../../project.js';
import { applyAiPolicy, allows, requireAllowed } from '../model/ai-policy.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { review, VERSION } from '../core/review.js';
import { loadConfig } from '../config/config.js';
import { repoRoot, defaultBase, revParse, git } from '../source/git.js';
import { toSarif, toText, summaryMarkdown } from '../report/output.js';
import { toReport } from '../report/v1.js';
import { applySettings } from '../config/settings.js';
import { aiSource, closeAgent } from '../model/llm.js';

const SEV = { none: 99, critical: 4, high: 3, medium: 2, low: 1 };

export function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const [k, v] = t.slice(2).split('=');
      const key = k.replace(/-(\w)/g, (_, c) => c.toUpperCase());
      if (v !== undefined) a[key] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && !['json', 'noLlm', 'help', 'version', 'exactBase', 'cloud', 'verify', 'quiet', 'check', 'full', 'legacyJson'].includes(key)) a[key] = argv[++i];
      else a[key] = true;
    } else a._.push(t);
  }
  return a;
}

export async function runReview(args, { log = (m) => process.stderr.write(m + '\n') } = {}) {
  const root = repoRoot(path.resolve(args.repo || args.path || process.cwd()));
  const cfg = loadConfig(root, args.config);
  if (args.minConfidence) cfg.minConfidence = +args.minConfidence;
  if (args.effort) cfg.effort = args.effort;
  if (args.noSkeptic) cfg.skeptic = false;
  let base = args.base;
  let head = args.head;
  let title = args.title || '';
  let body = args.body || '';
  if (args.pr) {
    const num = String(args.pr).match(/(\d+)\s*$/)[1];
    git(root, ['fetch', '-q', 'origin', `pull/${num}/head:refs/wrkr/pr-${num}`]);
    head = `refs/wrkr/pr-${num}`;
    const meta = ghJSON(root, ['pr', 'view', num, '--json', 'title,body,baseRefName']);
    if (meta) {
      title = title || meta.title; body = body || meta.body || '';
      if (!base) { git(root, ['fetch', '-q', 'origin', meta.baseRefName], { allowFail: true }); base = `origin/${meta.baseRefName}`; }
    }
  }
  if (!base) base = defaultBase(root);
  if (!base) throw new Error('No base branch found. Pass --base <ref>.');
  if (!head) {
    const dirty = (git(root, ['status', '--porcelain', '--untracked-files=no'], { allowFail: true }) || '').trim();
    head = dirty ? 'WORKTREE' : 'HEAD';
  }
  if (!title && head !== 'WORKTREE') title = (git(root, ['log', '-1', '--format=%s', head], { allowFail: true }) || '').trim();
  log(`wrkr-review ${VERSION}: ${base}..${head === 'WORKTREE' ? 'working tree' : head}`);
  const unseen = args.pr || args.head ? '' : newFiles(root);
  if (unseen) log(unseen);

  // Only what the AI policy allows stays in the environment (WRKR_AI_ALLOW / WRKR_AI_AGENTS from the wrkr CLI).
  if (!args.noLlm) applyAiPolicy(process.env);
  if (args.cloud && !args.noLlm) requireAllowed('credits');
  const ai = process.env.WRKR_AI;
  const agent = process.env.WRKR_AGENT || process.env.WRKR_AGENT_CMD;
  if (!args.noLlm && (args.cloud || ai === 'cloud' || (!agent && !ai && allows('credits') && process.env.WRKR_API_KEY && !process.env.ANTHROPIC_API_KEY))) {
    log('AI: thewrkr Cloud (your credit)');
    const { cloudReview } = await import('../model/cloud.js');
    return cloudReview({ root, base, head, title, body, cfg, log });
  }
  const noLlm = !!args.noLlm || (ai === 'none' && !agent);
  log(noLlm ? 'AI: off (static checks only)' : `AI: ${aiSource().text}`);
  // --only-lines <file.json> ({ "path": [newLine, ...] }): review only those lines (incremental re-review of new commits).
  const onlyLines = args.onlyLines ? new Map(Object.entries(JSON.parse(fs.readFileSync(args.onlyLines, 'utf8'))).map(([p, ls]) => [p, new Set(ls.map(Number))])) : null;
  const r = await review({ root, base, head, title, body, prNumber: args.pr ? String(args.pr) : null, config: cfg, noLlm, exactBase: !!args.exactBase, includePacks: !!args.includePacks, verify: !!args.verify, models: pickModels(args), ...(onlyLines ? { onlyLines } : {}) });
  if (unseen) r.new_files = unseen;
  if (onlyLines) r.incremental = { files: onlyLines.size, lines: [...onlyLines.values()].reduce((n, s) => n + s.size, 0) };
  return r;
}

function pickModels(a) {
  const m = {};
  if (a.model) m.deep = a.model;
  if (a.triageModel) m.triage = a.triageModel;
  if (a.checkModel) m.check = a.checkModel;
  return m;
}

function ghJSON(root, args) {
  try { return JSON.parse(execFileSync('gh', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
}

function writeOutputs(r, a) {
  if (a.out) writeProject(process.cwd(), a.out, JSON.stringify(a.legacyJson ? r : toReport(r), null, 2));
  if (a.sarif) writeProject(process.cwd(), a.sarif, JSON.stringify(toSarif(r), null, 2));
  if (a.md) writeProject(process.cwd(), a.md, summaryMarkdown(r, { inline: false }));
}

const HELP = `wrkr-review ${VERSION} — AI code review with blast radius and bloat detection

Usage:
  wrkr-review [options]                 review the current branch against its base
  wrkr-review github                    GitHub Action mode (post review, check run, handle replies)
  wrkr-review pr [--host H] [--pr N]    review the pull/merge request of this CI build on any git host:
                                        GitHub, GitLab, Bitbucket Cloud/Data Center, Azure DevOps, Gitea, Forgejo
                                        (host, repository, PR and token come from the CI variables; see docs/git-hosts)
  wrkr-review context [options]         print the review context pack (bring your own model)
  wrkr-review explain <result.json> <id> [--question "..."]
  wrkr-review apply <result.json> <id>  apply a finding's suggested fix to the working tree
  wrkr-review mcp                       run as an MCP server (stdio)

Options:
  --base <ref>        base to diff against (default: origin/HEAD, main, master)
  --head <ref>        head to review (default: HEAD, or the working tree when it has changes)
  --pr <n|url>        review GitHub PR n from origin
  --repo <path>       repository path (default: cwd; --path is the same)
  --json              print the result as JSON (schema wrkr.report/v1) to stdout
  --legacy-json       print the older wrkr-review/1 JSON instead
  --out <file>        also write JSON;  --sarif <file>  SARIF 2.1.0;  --md <file>  Markdown summary
  --no-llm            static analysis only: blast radius, checked facts, bloat (free, no key)
  --fail-on <sev>     exit 1 when a finding at or above critical|high|medium|low exists
  --model <id>        deep model (default claude-opus-5-5); --triage-model (default claude-haiku-5-5)
  --effort <level>    deep reviewer effort (default high)
  --agent <name>      run the AI on your own coding agent, no key: claude | codex | gemini | copilot
  --cloud             send to wrkr Cloud (needs WRKR_API_KEY)
  --config <file>     config file (default .wrkr.yml)

  wrkr-review setup [--use <agent|key|cloud|none>] [--check]
                      choose who runs the AI (remembered for you, not stored in the repo);
                      lists every coding agent here with its status and offers to sign in
  wrkr-review agents [--check] [--json]   every coding agent here: Ready, Sign in needed,
                      Not installed or Blocked by policy (--check asks each for a one-word reply)
  wrkr-review signin <agent>              sign in to an agent (its own login), wait until Ready
  wrkr-review ai      show who runs the AI right now
  wrkr-review local-api [--port 4319]     the agent list and Sign in for the local thewrkr UI (loopback only)

Who runs the AI (first match wins):
  --agent / WRKR_AGENT     your coding agent on this computer, over ACP; your plan pays, no key
  WRKR_AGENT_CMD           any other ACP agent, e.g. "my-agent --acp"
  ANTHROPIC_API_KEY        your own key (BYOK)
  WRKR_API_KEY             thewrkr Cloud (your credit; works in CI)
  nothing                  static checks only (free)

Git host (pr): WRKR_GIT_TOKEN, or the host's own CI token; WRKR_GIT_HOST, WRKR_GIT_URL (self-managed servers), WRKR_GIT_REPO, WRKR_PR.`;

export async function main(argv = process.argv.slice(2)) {
  applySettings();
  const a = parseArgs(argv);
  const cmd = a._[0] || 'review';
  if (a.help || cmd === 'help') { process.stdout.write(HELP + '\n'); return 0; }
  if (a.version) { process.stdout.write(VERSION + '\n'); return 0; }
  if (typeof a.agent === 'string') { process.env.WRKR_AGENT = a.agent; delete process.env.WRKR_AGENT_CMD; }
  try {
    if (typeof a.agent === 'string') requireAllowed('agent', a.agent);
    if (cmd === 'setup') { const { runSetup } = await import('./setup.js'); return await runSetup({ pick: typeof a.use === 'string' ? a.use : null, deep: !!a.check }); }
    if (cmd === 'agents') { const { runAgents } = await import('./setup.js'); return await runAgents({ deep: !!a.check, json: !!a.json }); }
    if (cmd === 'signin') { const { runSignIn } = await import('./setup.js'); return await runSignIn(a._[1]); }
    if (cmd === 'local-api') { const { serveLocalApi } = await import('./local-api.js'); await serveLocalApi({ port: Number(a.port) || 4319 }); return 0; }
    if (cmd === 'ai') { const { statusLine } = await import('./setup.js'); process.stdout.write(statusLine() + '\n'); return 0; }
    if (cmd === 'review') {
      if (!a.noLlm && !a.cloud && !a.json) { const { offerAgent } = await import('./setup.js'); await offerAgent(); }
      const r = await runReview(a);
      writeOutputs(r, a);
      process.stdout.write(a.json || a.legacyJson ? JSON.stringify(a.legacyJson ? r : toReport(r), null, 2) + '\n' : toText(r) + '\n');
      const gate = SEV[a.failOn || loadConfig(r.repo).failOn || 'none'];
      return r.findings.some((f) => SEV[f.severity] >= gate) ? 1 : 0;
    }
    if (cmd === 'context') {
      const { contextOnly } = await import('../core/agent.js');
      const r = await contextOnly(a);
      process.stdout.write(a.json ? JSON.stringify(r, null, 2) + '\n' : r.prompt + '\n');
      return 0;
    }
    if (cmd === 'ask') {
      // ask --request <file.json>: explain | fix | ask | describe, answered with the change's review context.
      const { ask } = await import('../core/ask.js');
      const r = await ask({ ...a, request: JSON.parse(fs.readFileSync(a.request, 'utf8')) });
      process.stdout.write(JSON.stringify(r, null, a.json ? 2 : 0) + '\n');
      return r.error ? 2 : 0;
    }
    if (cmd === 'pr') { const { runPr } = await import('./pr.js'); return await runPr(a); }
    if (cmd === 'github') { const { runGithub } = await import('./github.js'); return await runGithub(a); }
    if (cmd === 'explain') { const { explain } = await import('../core/agent.js'); const r = await explain(a._[1], a._[2], a.question); process.stdout.write((a.json ? JSON.stringify(r, null, 2) : r.text) + '\n'); return 0; }
    if (cmd === 'apply') { const { applyFix } = await import('../core/agent.js'); const r = applyFix(a._[1], a._[2], a.repo); process.stdout.write((a.json ? JSON.stringify(r) : r.message) + '\n'); return r.ok ? 0 : 2; }
    if (cmd === 'mcp') { const { runMcp } = await import('./mcp.js'); await runMcp(); return 0; }
    process.stderr.write(`unknown command ${cmd}\n${HELP}\n`);
    return 2;
  } catch (e) {
    if (a.json) process.stdout.write(JSON.stringify({ schema: 'wrkr.report/v1', check: 'review', error: String(e.message || e) }) + '\n');
    process.stderr.write(`wrkr-review: ${e.message || e}\n`);
    return 2;
  } finally {
    if (cmd !== 'mcp') closeAgent();
  }
}

void revParse;
