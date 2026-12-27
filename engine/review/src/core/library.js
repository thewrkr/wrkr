// The library entry: review a change from code, get a wrkr.report/v1 report.
//
//   import { review } from '@thewrkr/review';          // or require('@thewrkr/review')
//   const report = await review({ diff, ai: 'agent:claude' });
//   const report = await review({ diff, root: '/path/to/checkout', ai: { key: process.env.ANTHROPIC_API_KEY } });
//   const report = await review({ root: '.', base: 'origin/main' });   // the repo's own changes
//
// diff  a unified diff (git diff / a PR's .diff). With `root`, it must apply to root's HEAD
//       and the review sees the whole repository; without `root`, the review sees only what
//       the diff shows (a scratch repository is built from it and removed afterwards).
// ai    'auto' (default: whatever the environment sets up) | 'none' | 'agent:<name>' |
//       { agent: 'claude' } | { key: '<Anthropic key>', endpoint?: '<base URL>' } | 'endpoint:<URL>'.
//       Credits are a Cloud thing: POST /v1/reviews.
// The working tree of `root` is never changed.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { review as engine } from './review.js';
import { parseDiff } from '../source/diff.js';
import { closeAgent, resetClient } from '../model/llm.js';
import { applyAiPolicy, requireAllowed } from '../model/ai-policy.js';
import { toReport } from '../report/v1.js';
import { assertReport } from '../report.js';

const AI_ENV = ['WRKR_AGENT', 'WRKR_AGENT_CMD', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'WRKR_AI', 'WRKR_AI_URL', 'WRKR_AI_ALLOW', 'WRKR_AI_AGENTS'];
let queue = Promise.resolve();

/** Who runs the AI, as environment for the engine; null = leave the environment as it is. */
export function aiEnv(ai) {
  if (ai === undefined || ai === null || ai === 'auto') return null;
  if (ai === false || ai === 'none') return { noLlm: true, env: {} };
  if (typeof ai === 'string') {
    if (ai.startsWith('agent:')) return { env: { WRKR_AGENT: ai.slice(6) } };
    if (ai.startsWith('endpoint:')) return { env: { ANTHROPIC_BASE_URL: ai.slice(9), ANTHROPIC_API_KEY: process.env.WRKR_AI_KEY || 'none' } };
    if (ai === 'key') return null;
    if (ai === 'credits') throw new Error('ai: credits run in the wrkr Cloud (POST /v1/reviews); this library runs the review here');
    throw new Error(`ai: unknown value "${ai}" (use auto, none, agent:<name>, endpoint:<URL>, or { key })`);
  }
  if (ai.agent) return { env: { WRKR_AGENT: ai.agent } };
  if (ai.agentCmd) return { env: { WRKR_AGENT_CMD: ai.agentCmd } };
  if (ai.key || ai.endpoint) return { env: { ANTHROPIC_API_KEY: ai.key || process.env.WRKR_AI_KEY || 'none', ...(ai.endpoint ? { ANTHROPIC_BASE_URL: ai.endpoint } : {}) } };
  if (ai.source === 'none') return { noLlm: true, env: {} };
  throw new Error('ai: give agent, agentCmd, key or endpoint');
}

const git = (cwd, args, { input, env } = {}) =>
  execFileSync('git', args, { cwd, input, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim();
const ID = { GIT_AUTHOR_NAME: 'wrkr', GIT_AUTHOR_EMAIL: 'wrkr@localhost', GIT_COMMITTER_NAME: 'wrkr', GIT_COMMITTER_EMAIL: 'wrkr@localhost' };

/** Commit `diff` on top of root's HEAD without touching its working tree or index. */
function commitOnHead(root, diff, title) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-idx-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, 'index'), ...ID };
    const base = git(root, ['rev-parse', 'HEAD']);
    git(root, ['read-tree', base], { env });
    try {
      git(root, ['apply', '--cached', '--whitespace=nowarn', '-'], { input: diff.endsWith('\n') ? diff : diff + '\n', env });
    } catch (e) {
      throw new Error(`the diff does not apply to HEAD of ${root}: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
    }
    const tree = git(root, ['write-tree'], { env });
    const head = git(root, ['commit-tree', tree, '-p', base, '-m', title || 'change under review'], { env });
    return { base, head };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** A scratch repository holding what the diff shows: the old side at base, the new side at head. */
function scratchRepo(diff, title) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-diff-'));
  const files = parseDiff(diff.replace(/\r\n/g, '\n'));
  if (!files.length) throw new Error('diff: no file changes found (expected a unified diff with "diff --git" headers)');
  const write = (p, lines) => { const f = path.join(dir, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, lines.join('\n') + '\n'); };
  const pre = new Map();
  for (const f of files) {
    if (f.binary || f.status === 'added' || !f.oldPath) continue;
    const old = [];
    for (const h of f.hunks) for (const l of h.lines) if (l.type !== '+') old[l.oldLine - 1] = l.text;
    for (let i = 0; i < old.length; i++) if (old[i] === undefined) old[i] = '';
    pre.set(f.oldPath, old);
    write(f.oldPath, old);
  }
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'base'], { env: ID });
  for (const f of files) {
    if (f.binary) continue;
    if (f.oldPath && (f.status === 'deleted' || f.status === 'renamed')) fs.rmSync(path.join(dir, f.oldPath), { force: true });
    if (f.status === 'deleted') continue;
    const lines = [...(pre.get(f.oldPath) || [])];
    for (const h of [...f.hunks].reverse()) {
      const at = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
      lines.splice(Math.max(0, at), h.oldLines, ...h.lines.filter((l) => l.type !== '-').map((l) => l.text));
    }
    write(f.path, lines);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', title || 'change under review'], { env: ID });
  return { dir, base: 'HEAD~1', head: 'HEAD' };
}

/** The caller's environment for these names (the library swaps them per review). */
function keep(names, extra) {
  const o = { ...extra };
  for (const k of names) if (process.env[k] !== undefined) o[k] = process.env[k];
  return o;
}

/** The source an `ai` option asks for by name: [source, agent?] or null (auto / none). */
function requested(ai) {
  if (typeof ai === 'string') return ai === 'key' ? ['key'] : ai.startsWith('agent:') ? ['agent', ai.slice(6)] : ai.startsWith('endpoint:') ? ['endpoint'] : null;
  if (!ai || typeof ai !== 'object') return null;
  if (ai.agent) return ['agent', ai.agent];
  if (ai.agentCmd) return ['agent', 'custom'];
  if (ai.key || ai.endpoint) return [ai.endpoint ? 'endpoint' : 'key'];
  return null;
}

/** allow: ['agent', ...] / agents: ['claude', ...] (the AI policy), on top of the ai choice. */
function withPolicy(setup, { allow, agents } = {}) {
  if (!allow && !agents) return setup;
  // auto: the caller's AI settings, then only what the policy allows.
  const base = setup ?? { env: keep(AI_ENV, {}) };
  return { ...base, ai: setup?.ai, env: { ...base.env, ...(allow ? { WRKR_AI_ALLOW: allow.join(',') || 'none' } : {}), ...(agents ? { WRKR_AI_AGENTS: agents.join(',') } : {}) } };
}

async function withEnv(setup, fn) {
  if (!setup) return fn(false);
  const run = queue.then(async () => {
    const saved = Object.fromEntries(AI_ENV.map((k) => [k, process.env[k]]));
    for (const k of AI_ENV) delete process.env[k];
    Object.assign(process.env, setup.env);
    resetClient();
    try {
      if (!setup.noLlm) {
        const [source, agent] = requested(setup.ai) ?? [];
        if (source) requireAllowed(source, agent);
        applyAiPolicy(process.env);
      }
      return await fn(!!setup.noLlm);
    } finally {
      closeAgent();
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      resetClient();
    }
  });
  queue = run.catch(() => {});
  return run;
}

/**
 * Review a change. Returns a wrkr.report/v1 report (or the engine's own wrkr-review/1
 * object with `format: 'raw'`).
 */
export async function review(opts = {}) {
  const { diff, ai, format, root, allow, agents, ...rest } = opts;
  const setup = withPolicy(aiEnv(ai), { allow, agents });
  if (setup) setup.ai = ai;
  return withEnv(setup, async (noLlm) => {
    let scratch = null;
    let args;
    if (typeof diff === 'string') {
      if (root) {
        const top = git(root, ['rev-parse', '--show-toplevel']);
        const { base, head } = commitOnHead(top, diff, rest.title);
        args = { ...rest, root: top, base, head, exactBase: true };
      } else {
        scratch = scratchRepo(diff, rest.title);
        args = { ...rest, root: scratch.dir, base: scratch.base, head: scratch.head, exactBase: true };
      }
    } else if (root) {
      args = { ...rest, root: git(root, ['rev-parse', '--show-toplevel']), base: rest.base || defaultBaseOf(root) };
    } else {
      throw new Error('review: give diff (a unified diff), root (a git checkout), or both');
    }
    if (noLlm) args.noLlm = true;
    try {
      const r = await engine(args);
      if (scratch) { r.repo = null; r.target = { ...r.target, path: null }; }
      return format === 'raw' ? r : assertReport(toReport(r));
    } finally {
      if (scratch) {
        closeAgent(); // the agent process runs in the scratch folder; Windows will not remove a folder in use
        try { fs.rmSync(scratch.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch { /* a temp folder; the OS cleans it */ }
      }
    }
  });
}

function defaultBaseOf(root) {
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    try { git(root, ['rev-parse', '--verify', '--quiet', ref]); return ref; } catch { /* next */ }
  }
  return 'HEAD';
}
