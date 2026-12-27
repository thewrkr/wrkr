// The review pipeline.
//   1. diff + graph (free): changed symbols, blast radius, checked facts, bloat
//   2. triage (cheap model, only for big PRs): which files need the deep reviewer
//   3. deep review per unit (strong model) with a surgically packed context
//   4. skeptic turn on the same cached context: drop what does not hold up
//   5. anchor, dedupe, rank; label each finding verified / checked / suspected
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseDiff, visibleLines, addedLines } from '../source/diff.js';
import { diffText, mergeBase, revParse, commitSubjects } from '../source/git.js';
import { Repo } from '../source/repo.js';
import { analyzeChange } from '../graph/analyze.js';
import { detectBloat } from '../check/bloat.js';
import { buildPack, planUnits, tok } from '../graph/context.js';
import { callJSON, Ledger, DEFAULT_MODELS, hasAI, agentMode, agentJSON, aiSource, setAgentCwd, getClient, costOf } from '../model/llm.js';
import { REVIEWER_SYSTEM, SKEPTIC_TURN, SKEPTIC_TURN_ALL, LENS_TURN, FRESH_CHECK, LIGHT_SYSTEM, TRIAGE_SYSTEM, TRIAGE_SCHEMA, REPRO_ADDENDUM, ARCHITECT_ADDENDUM, SKEPTIC_TOOLS_NOTE, FRESH_TOOLS_NOTE, CRAFT_TURN, CRAFT_SCHEMA, findingsSchema } from '../model/prompts.js';
import { graphTools, langsOf } from '../graph/graphtools.js';
import { collectHints, hintsText } from '../check/hints.js';
import { relevantLearnings, learningsUnitText, dismissedBy } from '../check/learnings.js';

const GRAPH_MCP = fileURLToPath(new URL('../graph/graph-mcp.js', import.meta.url));
/** The graph tools as a stdio MCP server for the coding agent (ACP session/new mcpServers). */
function graphMcpServer(root, base, head, langs, budget) {
  return { name: 'wrkr-graph', command: process.execPath, args: [GRAPH_MCP, '--root', root, '--base', base, '--head', head, '--langs', langs.join(','), '--budget', String(budget)], env: [] };
}
import { verifyFindings } from '../check/verify.js';
import { isGenerated, isCode, isTest } from '../source/lang.js';
import { matchesAny } from '../config/config.js';
import { trusted } from '../../../project.js';

export const SCHEMA_VERSION = 'wrkr-review/1';
export const VERSION = '0.1.0';
const SEV = { critical: 4, high: 3, medium: 2, low: 1 };

export async function review(opts) {
  const t0 = Date.now();
  const timing = {}; let tl = t0;
  const lap = (k) => { const n = Date.now(); timing[k] = (timing[k] || 0) + n - tl; tl = n; };
  const cfg = opts.config || {};
  const models = { ...DEFAULT_MODELS, ...(opts.models || {}) };
  const ledger = new Ledger();
  const root = opts.root;
  const headSha = opts.head === 'WORKTREE' ? 'WORKTREE' : revParse(root, opts.head || 'HEAD');
  if (!headSha) throw new Error(`cannot resolve head ${opts.head}`);
  const baseRef = revParse(root, opts.base);
  if (!baseRef) throw new Error(`cannot resolve base ${opts.base}`);
  const base = opts.exactBase ? baseRef : (mergeBase(root, baseRef, headSha === 'WORKTREE' ? 'HEAD' : headSha) || baseRef);

  const repo = new Repo({ root, base, head: headSha, cacheDir: opts.cacheDir });
  let files = parseDiff(diffText(root, base, headSha));
  const ignored = cfg.ignore || [];
  files = files.filter((f) => !f.binary && !isGenerated(f.path) && !matchesAny(f.path, ignored));
  if (opts.onlyLines) files = restrictTo(files, opts.onlyLines); // incremental re-review

  lap('diff');
  const analysis = await analyzeChange(repo, files);
  lap('analyze');
  const bloat = cfg.bloat === false ? [] : await detectBloat(repo, files, analysis, cfg);
  lap('bloat');

  // ---- verified facts become findings with no model involved
  const findings = analysis.facts.map((x) => ({
    file: x.file, line: x.line, end_line: null, severity: 'high', category: x.kind === 'missing-import' ? 'bug' : 'api',
    title: x.kind === 'missing-import' ? `Import of \`${x.symbol}\` will fail` : `\`${x.symbol}\` is removed but still used`,
    why: x.detail, scenario: x.kind === 'missing-import' ? 'The module raises ImportError / the build fails as soon as this file is loaded.' : 'The remaining call sites fail at runtime or compile time.',
    confidence: 0.97, fix: null, evidence: [`${x.file}:${x.line}`], status: 'verified', source: 'graph',
  }));

  const pr = { title: opts.title || '', body: (opts.body || '').slice(0, 4000), commits: commitSubjects(root, base, headSha) };
  const units = [];
  const llm = opts.noLlm ? false : hasAI();
  if (llm && agentMode()) setAgentCwd(root);
  // .wrkr.yml may ask to run repro tests: that builds and runs the project (in a container), so it takes the user's yes.
  const runRepros = !!(opts.verify || (cfg.verify && trusted(root)));
  let packs = [];
  let hintStats = null;
  let learnedOut = 0;
  let overview = '';
  if (files.length) {
    // ---- triage
    const tiers = new Map(files.map((f) => [f.path, defaultTier(f)]));
    const diffTokens = files.reduce((s, f) => s + tok(f.hunks.map((h) => h.lines.map((l) => l.text).join('\n')).join('\n')), 0);
    if (llm && diffTokens > (cfg.triageAbove || 12000) && files.length > 3) {
      const listing = files.map((f) => `## ${f.path} (${f.status}, +${f.added}/-${f.removed})\n` + f.hunks.flatMap((h) => h.lines.filter((l) => l.type !== ' ').map((l) => l.type + l.text)).slice(0, 60).join('\n')).join('\n\n');
      const { json } = await callJSON({ ledger, stage: 'triage', model: models.triage, system: [TRIAGE_SYSTEM], user: listing, schema: TRIAGE_SCHEMA, effort: 'low', maxTokens: 8000 });
      for (const x of json?.files || []) if (tiers.has(x.path) && tiers.get(x.path) !== 'skip') tiers.set(x.path, x.tier === 'skip' && isCode(x.path) ? 'light' : x.tier);
    }
    const deepFiles = files.filter((f) => tiers.get(f.path) === 'deep');
    const lightFiles = files.filter((f) => tiers.get(f.path) === 'light');
    for (const u of planUnits(deepFiles, { maxTokens: cfg.unitTokens || 18000 })) units.push({ ...u, tier: 'deep' });
    for (const u of planUnits(lightFiles, { maxTokens: 30000 })) units.push({ ...u, tier: 'light' });

    const prFiles = files.map((f) => f.path);
    overview = prOverview(pr, files, tiers) + rulesText(cfg) + (cfg.learningsMode === 'retrieve' ? '' : learningsText(cfg));
    packs = await Promise.all(units.map(async (u) => u.tier === 'deep'
      ? buildPack(repo, u.files, analysis, { budget: cfg.contextTokens || 24000, prFiles })
      : { text: u.files.map((f) => `### FILE ${f.path}\n` + f.hunks.map((h) => h.lines.map((l) => `${l.newLine ? String(l.newLine).padStart(5) : '     '}${l.type}${l.text}`).join('\n')).join('\n')).join('\n\n'), tokens: 0, sections: [] }));

    lap('pack');
    // static hints (our security engine, the linters) for the model to confirm or drop;
    // the tools read the files from disk, so only when the working tree is the reviewed head
    let hints = [];
    if (llm && cfg.hints === true && (headSha === 'WORKTREE' || revParse(root, 'HEAD') === headSha)) {
      const h = collectHints({ root, files: files.filter((f) => tiers.get(f.path) === 'deep'), cfg });
      hints = h.hints;
      hintStats = { sources: h.sources, raw: h.raw, kept: h.hints.length, ms: h.ms };
      lap('hints');
    }
    const doVerify = runRepros;
    const schema = findingsSchema(doVerify);
    if (llm) {
      const results = await pool(units.map((u, i) => async () => {
        // The architect flow: deep units get the graph tools (same tools on both transports).
        const useGraph = u.tier === 'deep' && cfg.graph !== false;
        const budget = cfg.toolBudget ?? 10;
        const langs = langsOf(u.files);
        const graph = useGraph && !agentMode() ? graphTools(repo, { langs, budget }) : null;
        // Over ACP: one session per unit (deep pass, then the skeptic in the same conversation).
        const session = agentMode() ? { mcp: useGraph ? graphMcpServer(root, base, headSha, langs, budget) : null } : null;
        const system = u.tier === 'deep' ? [REVIEWER_SYSTEM + (doVerify ? REPRO_ADDENDUM : '') + (useGraph ? ARCHITECT_ADDENDUM(budget) : ''), overview] : [LIGHT_SYSTEM, overview];
        const hintNote = (u.tier === 'deep' ? hintsText(hints, u.files) : '') + (cfg.learningsMode === 'retrieve' ? learningsUnitText(relevantLearnings(cfg, u.files)) : '');
        const user = `${packs[i].text}\n\nReview the changed regions of: ${u.files.map((f) => f.path).join(', ')}.${hintNote}`;
        const model = u.tier === 'deep' ? models.deep : models.triage;
        // ensemble: independent extra deep passes (another file order, another model), started together with the first
        const nPasses = u.tier === 'deep' ? Math.min(Number(cfg.ensemble) || 1, 4) : 1;
        const extraP = nPasses > 1 ? extraPasses({ n: nPasses - 1, ledger, cfg, system, schema, useGraph, repo, root, base, headSha, langs, budget, user }) : null;
        try {
        const first = await callJSONTurns({ ledger, stage: `${u.tier}-review`, model, system, turns: [user], effort: u.tier === 'deep' ? (cfg.effort || 'high') : 'low', schema, graph, session });
        let out = first.json?.findings || [];
        u.summary = first.json?.summary || '';
        u.assessment = first.json?.assessment || null;
        u.changes = (first.json?.files || []).filter((x) => x && typeof x.path === 'string' && typeof x.change === 'string' && x.change.trim());
        const brief = (xs) => xs.map((x) => ({ file: x.file, line: x.line, severity: x.severity, confidence: x.confidence, verdict: x.verdict, title: x.title }));
        u.trace = { first: brief(out) };
        const turns = [user, first.assistant];
        let validated = false;
        if (extraP) {
          // keep what 2+ passes agree on; send the rest to the fresh validator, keep what it confirms
          const extra = await extraP;
          u.trace.passes = extra.map((p) => ({ model: p.model, findings: brief(p.findings) }));
          const { agreed, single } = vote([out, ...extra.map((p) => p.findings)]);
          const checked = cfg.skeptic === false ? single : (await freshCheck({ ledger, stage: 'ensemble-check', model: models.check, system, user, candidates: single, effort: cfg.skepticEffort || 'medium', schema, useGraph, repo, root, base, headSha, langs, budget }) ?? []);
          out = agreed.concat(checked);
          u.trace.vote = { agreed: brief(agreed), checked: brief(checked), dropped: single.length - checked.length };
          validated = true;
        }
        // second pass with a different lens on the same cached context: only new findings
        if (u.tier === 'deep' && first.json && cfg.lens === true) {
          const lens = await callJSONTurns({ ledger, stage: 'lens-review', model, system, turns: [...turns, LENS_TURN], effort: cfg.effort || 'high', schema, graph, session });
          if (lens.json) {
            const extra = lens.json.findings || [];
            u.trace.lens = brief(extra);
            out = out.concat(extra);
            turns.push(LENS_TURN, lens.assistant);
          }
        }
        if (validated) {
          // the ensemble already voted and validated
        } else if (u.tier === 'deep' && out.length && cfg.skeptic !== false && cfg.checker === 'fresh') {
          // an independent maintainer, in a fresh conversation over the same cached context
          // (its own session / its own tool budget: it has not seen the reviewer's reasoning, only the candidates)
          out = await freshCheck({ ledger, model: models.check, system, user, candidates: out, effort: cfg.skepticEffort || 'medium', schema, useGraph, repo, root, base, headSha, langs, budget }) ?? out;
          u.trace.fresh = brief(out);
        } else if (u.tier === 'deep' && out.length && cfg.skeptic !== false) {
          const skTurn = (turns.length > 2 ? SKEPTIC_TURN_ALL : SKEPTIC_TURN) + (useGraph ? SKEPTIC_TOOLS_NOTE : '');
          const second = await callJSONTurns({ ledger, stage: 'skeptic', model: models.check, system, turns: [...turns, skTurn], effort: cfg.skepticEffort || 'medium', schema, graph, session });
          if (second.json) { out = second.json.findings || []; turns.push(skTurn, second.assistant); }
          u.trace.skeptic = brief(out);
        }
        // craft: a separate, last turn in the same conversation; never mixed into findings
        if (u.tier === 'deep' && first.json && cfg.craft !== false) {
          const cr = await callJSONTurns({ ledger, stage: 'craft', model, system, turns: [...turns, CRAFT_TURN(cfg.craftMax ?? 5, useGraph)], effort: cfg.craftEffort || 'medium', schema: CRAFT_SCHEMA, graph, session });
          u.craft = (cr.json?.suggestions || []).map((x) => ({ ...x, unit: i }));
          u.trace.craft = u.craft.map((x) => ({ kind: x.kind, file: x.file, line: x.line, confidence: x.confidence, title: x.title }));
        }
        if (graph) u.trace.tool_calls = graph.used;
        return out.map((x) => ({ ...x, status: x.verdict === 'confirmed' ? 'checked' : 'suspected', source: u.tier === 'deep' ? 'deep' : 'light', unit: i }));
        } finally { if (session?.id) session.agent.endSession(session.id); }
      }), cfg.concurrency || 4);
      for (const r of results) findings.push(...r);
      lap('ai');
    }
  }

  // ---- optional: verify by running repro tests
  let verification = cfg.verify && !runRepros ? { ran: 0, note: '`verify` in .wrkr.yml runs this project in a container; it does after the user\'s yes to this project, `wrkr trust`' } : null;
  if (runRepros && findings.some((x) => x.repro)) {
    verification = await verifyFindings(root, findings, cfg, { base, head: headSha, log: opts.log || (() => {}) });
    for (let i = findings.length - 1; i >= 0; i--) if (findings[i].drop) findings.splice(i, 1);
  }

  // ---- anchor, filter, dedupe, rank
  const byPath = new Map(files.map((f) => [f.path, f]));
  const minConf = cfg.minConfidence ?? 0.5;
  let final = [];
  for (const x of findings) {
    const f = byPath.get(x.file) || [...byPath.values()].find((ff) => ff.path.endsWith(x.file) || x.file.endsWith(ff.path));
    if (!f) continue;
    x.file = f.path;
    if (x.status !== 'verified' && (x.confidence ?? 0) < minConf) continue;
    if (cfg.learningsFilter && x.source !== 'graph' && dismissedBy(x, cfg, cfg.learningsSimilarity ?? 0.6)) { learnedOut++; continue; }
    if (SEV[x.severity] < SEV[cfg.minSeverity || 'low']) continue;
    anchor(x, f);
    final.push(x);
  }
  final = dedupe(final);
  final.sort((a, b) => (SEV[b.severity] - SEV[a.severity]) || (statusRank(b) - statusRank(a)) || (b.confidence - a.confidence));
  if (cfg.maxFindings) final = final.slice(0, cfg.maxFindings);
  const usedIds = new Set();
  final = final.map((x, i) => {
    const fp = fingerprint(x, repo);
    let id = `review:${fp.slice(0, 8)}`;
    for (let k = 2; usedIds.has(id); k++) id = `review:${fp.slice(0, 8)}-${k}`;
    usedIds.add(id);
    const suggestion = suggestionOf(x, repo);
    const endLine = x.end_line && x.end_line > x.line ? x.end_line : null;
    return {
    id, ref: `F${i + 1}`, file: x.file, line: x.line, end_line: endLine, endLine,
    message: [x.why, x.scenario && `Scenario: ${x.scenario}`].filter(Boolean).join('\n'),
    in_diff: x.in_diff, severity: x.severity, category: x.category, title: x.title, why: x.why, scenario: x.scenario,
    confidence: Math.round((x.confidence ?? 0) * 100) / 100, status: x.status, source: x.source,
    evidence: x.evidence || [], suggestion, fingerprint: fp,
    ...(suggestion ? { fix: { description: x.title, patch: patchOf(x.file, suggestion, repo) } } : {}),
    ...(x.verification ? { verification: x.verification } : {}),
  };
  });

  const suggestions = craftSuggestions(units.flatMap((u) => u.craft || []), byPath, final, cfg);
  const blast = blastRadius(analysis, files);
  lap('finish');
  return {
    schema: SCHEMA_VERSION,
    tool: { name: 'wrkr-review', version: VERSION },
    repo: root, base, head: headSha,
    target: { path: root, base, head: headSha, pr: opts.prNumber ?? null },
    pr: { title: pr.title || null },
    mode: llm ? 'llm' : 'static',
    ai: llm ? aiSource() : { mode: 'none', text: 'static checks only' },
    summary: {
      headline: headline(final, bloat, blast),
      findings: final.length,
      bySeverity: final.reduce((m, f) => ({ ...m, [f.severity]: (m[f.severity] || 0) + 1 }), {}),
      walkthrough: units.filter((u) => u.summary).map((u) => ({ files: u.files.map((f) => f.path), summary: u.summary, changes: (u.changes || []).map((x) => ({ path: x.path, change: x.change.trim().slice(0, 300) })) })),
      files: files.map((f) => ({ path: f.path, status: f.status, added: f.added, removed: f.removed, tier: tiersOf(units, f.path) })),
      learnings_applied: (cfg.learnings || []).length, learnings_filtered: learnedOut,
      assessment: assess(units),
      files_reviewed: files.length,
      units: units.map((u, i) => ({ tier: u.tier, files: u.files.map((f) => f.path), context_tokens: packs[i]?.tokens || 0, sections: packs[i]?.sections || [], ...(u.trace ? { trace: u.trace } : {}) })),
    },
    findings: final,
    suggestions,
    bloat,
    blast_radius: blast,
    cost: ledger.summary(),
    ...(verification ? { verification } : {}),
    stats: { ms: Date.now() - t0, timing, symbol_cache: { hits: repo.cache.hits, misses: repo.cache.misses }, ...(hintStats ? { hints: hintStats } : {}) },
    ...(opts.includePacks ? { _packs: units.map((u, i) => ({ tier: u.tier, files: u.files.map((f) => f.path), context: packs[i].text })), _overview: overview } : {}),
  };
}

/**
 * The fresh-context validator: a new conversation (a new ACP session, or a new API call)
 * that sees the code and the candidate findings but not the reviewer's reasoning, with its
 * own graph-tool budget to check them. Returns the findings it would post, or null on failure.
 */
async function freshCheck({ ledger, model, system, user, candidates, effort, schema, useGraph, repo, root, base, headSha, langs, budget, stage = 'fresh-check' }) {
  if (!candidates.length) return [];
  const list = JSON.stringify(candidates.map((x, k) => ({ n: k + 1, ...x })), null, 1);
  const graph = useGraph && !agentMode() ? graphTools(repo, { langs, budget }) : null;
  const session = agentMode() ? { mcp: useGraph ? graphMcpServer(root, base, headSha, langs, budget) : null } : null;
  try {
    const chk = await callJSONRaw({ ledger, stage, model, system, messages: [{ role: 'user', content: [user, FRESH_CHECK + (useGraph ? FRESH_TOOLS_NOTE : '') + list] }], effort, schema, graph, session });
    return chk.json ? (chk.json.findings || []) : null;
  } finally { if (session?.id) session.agent.endSession(session.id); }
}

const SONNET = { api: 'claude-sonnet-5-5', agent: 'sonnet' };

/**
 * Independent deep passes for the ensemble, each in its own conversation with its own
 * tool budget. They run on cfg.ensembleModel (Sonnet 5.5 by default; the first pass and the
 * validator stay on the deep model) and send the first pass's exact context as their first,
 * cached block; only the instruction after it differs (pass 2 works from the last changed
 * region up). Pass 2 waits until pass 3's prompt is processed, so it reads that cache instead
 * of writing its own. Returns [{ model, findings }].
 */
async function extraPasses({ n, ledger, cfg, system, schema, useGraph, repo, root, base, headSha, langs, budget, user }) {
  const model = cfg.ensembleModel || SONNET;
  const notes = [
    'Work through the files in the order given, and within each file start from the last changed region and move up.',
    'Review the change once more, independently.',
    'For each changed function, follow its callers and its error and edge-case paths (null, empty, concurrent, failure) and check the contract each side relies on still holds.',
  ].slice(0, n);
  let primed;
  const ready = new Promise((r) => { primed = r; });
  const one = async (note, k, onStart) => {
    if (!onStart) await ready;
    const apiModel = typeof model === 'string' ? model : model.api;
    const agentModel = typeof model === 'string' ? undefined : model.agent;
    const graph = useGraph && !agentMode() ? graphTools(repo, { langs, budget }) : null;
    const session = agentMode() ? { mcp: useGraph ? graphMcpServer(root, base, headSha, langs, budget) : null, model: agentModel } : null;
    try {
      const r = await callJSONRaw({ ledger, stage: `ensemble-${k + 2}`, model: apiModel, system, messages: [{ role: 'user', content: [user, note] }], effort: cfg.effort || 'high', schema, graph, session, onStart });
      return { model: agentModel || apiModel, findings: r.json?.findings || [] };
    } catch { return { model: agentModel || apiModel, findings: [] }; }
    finally { onStart?.(); if (session?.id) session.agent.endSession(session.id); }
  };
  // the last pass starts first and primes the cache; the others start once its prompt is processed
  return Promise.all(notes.map((note, k) => one(note, k, k === notes.length - 1 ? primed : null)));
}

const wordSet = (s) => new Set(String(s || '').toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) || []);
function sameIssue(a, b) {
  if (a.file !== b.file && !a.file?.endsWith(b.file) && !b.file?.endsWith(a.file)) return false;
  const d = Math.abs((a.line || 0) - (b.line || 0));
  if (d <= 3) return true;
  if (d > 15) return false;
  const wa = wordSet(a.title + ' ' + a.why), wb = wordSet(b.title + ' ' + b.why);
  const inter = [...wa].filter((w) => wb.has(w)).length;
  return inter / Math.max(1, Math.min(wa.size, wb.size)) >= 0.35;
}

/** Vote across passes: a finding two or more passes raised is agreed (the most confident copy is kept). */
export function vote(passes) {
  const groups = [];
  passes.forEach((list, p) => {
    for (const x of list || []) {
      const g = groups.find((g) => g.items.some((y) => sameIssue(x, y)));
      if (g) { g.items.push(x); g.passes.add(p); } else groups.push({ items: [x], passes: new Set([p]) });
    }
  });
  const best = (g) => g.items.reduce((a, b) => ((b.confidence ?? 0) > (a.confidence ?? 0) ? b : a));
  const agreed = groups.filter((g) => g.passes.size >= 2).map((g) => ({ ...best(g), votes: g.passes.size, verdict: best(g).verdict === 'uncertain' ? 'confirmed' : best(g).verdict }));
  const single = groups.filter((g) => g.passes.size < 2).map(best);
  return { agreed, single };
}

/** Multi-turn structured call. turns alternate user / assistant(content blocks) / user. */
async function callJSONTurns({ ledger, stage, model, system, turns, effort, schema, graph, session }) {
  // Reuse callJSON for the single-turn case; for follow-ups, send the full history so the cached prefix is reused
  // (over ACP the kept session already holds it, and only the new turn is sent).
  if (turns.length === 1) {
    const r = await callJSONRaw({ ledger, stage, model, system, messages: [{ role: 'user', content: turns[0] }], effort, schema, graph, session });
    return r;
  }
  const messages = turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
  return callJSONRaw({ ledger, stage, model, system, messages, effort, schema, graph, session });
}

async function callJSONRaw({ ledger, stage, model, system, messages, effort, schema, graph, session, onStart }) {
  if (agentMode()) { onStart?.(); return agentJSON({ ledger, stage, system, messages, schema, session }); }
  if (graph) return callWithTools({ ledger, stage, model, system, messages, effort, schema, graph, onStart });
  const c = getClient();
  const sys = system.map((text, i) => ({ type: 'text', text, ...(i === system.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }));
  // cache the first user turn too, so the skeptic turn reads it from cache
  const msgs = messages.map((m, i) => (i !== 0 ? m : Array.isArray(m.content)
    ? { role: m.role, content: m.content.map((t, k) => ({ type: 'text', text: t, ...(k === 0 ? { cache_control: { type: 'ephemeral' } } : {}) })) }
    : { role: m.role, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] }));
  const params = { model, max_tokens: 32000, system: sys, messages: msgs, output_config: { effort, format: { type: 'json_schema', schema } } };
  const useFallback = /^claude-(opus|sonnet)-5-5/.test(model) && process.env.WRKR_NO_FALLBACK !== '1';
  const t0 = Date.now();
  let msg;
  try {
    msg = await streamed(c, params, useFallback, onStart);
  } catch (e) {
    ledger.add({ stage, model, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
    return { json: null, assistant: [] };
  }
  const u = msg.usage || {};
  const servedBy = msg.model || model;
  ledger.add({ stage, model: servedBy, input: u.input_tokens || 0, output: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, usd: costOf(servedBy, u), ms: Date.now() - t0, stop: msg.stop_reason });
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { json, assistant: msg.content };
}

/**
 * The API transport for the graph tools: the model may call them (same tools,
 * same budget as the MCP server the coding agent gets over ACP) and then gives
 * its JSON answer. Each round is one ledger line, so the cost stays visible.
 */
/** Stream a request; onStart fires once the first event arrives (the prompt is processed and its cache written). */
async function streamed(c, params, useFallback, onStart) {
  const st = useFallback ? c.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }) : c.messages.stream(params);
  if (onStart) { let fired = false; st.on('streamEvent', () => { if (!fired) { fired = true; onStart(); } }); }
  try { return await st.finalMessage(); } finally { onStart?.(); }
}

async function callWithTools({ ledger, stage, model, system, messages, effort, schema, graph, onStart }) {
  const c = getClient();
  const sys = system.map((text, i) => ({ type: 'text', text, ...(i === system.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }));
  // The first block of the first turn (the unit's context) is a cache breakpoint of its own, so
  // passes and the validator that add a different instruction after it still read it from cache.
  const msgs = messages.map((m, i) => (i !== 0 ? m : { role: m.role, content: (typeof m.content === 'string' ? [m.content] : m.content).map((t, k) => ({ type: 'text', text: t.text ?? t, ...(k === 0 ? { cache_control: { type: 'ephemeral' } } : {}) })) }));
  const tools = graph.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  const maxRounds = graph.budget + 3;
  for (let round = 0; round < maxRounds; round++) {
    // later rounds: also a moving breakpoint on the latest tool results, so each round reads the whole history from cache
    const sent = round ? msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, content: m.content.map((b, k) => (k === m.content.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b)) } : m)) : msgs;
    const params = { model, max_tokens: 32000, system: sys, messages: sent, tools, output_config: { effort, format: { type: 'json_schema', schema } } };
    const useFallback = /^claude-(opus|sonnet)-5-5/.test(model) && process.env.WRKR_NO_FALLBACK !== '1';
    const t0 = Date.now();
    let msg;
    try {
      msg = await streamed(c, params, useFallback, round ? null : onStart);
    } catch (e) {
      ledger.add({ stage, model, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
      return { json: null, assistant: [] };
    }
    const u = msg.usage || {};
    const servedBy = msg.model || model;
    const uses = msg.content.filter((b) => b.type === 'tool_use');
    ledger.add({ stage: round ? `${stage}+tools` : stage, model: servedBy, input: u.input_tokens || 0, output: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, usd: costOf(servedBy, u), ms: Date.now() - t0, stop: msg.stop_reason, ...(uses.length ? { tool_calls: uses.length } : {}) });
    if (msg.stop_reason === 'tool_use' && uses.length) {
      msgs.push({ role: 'assistant', content: msg.content });
      const results = [];
      for (const b of uses) { const r = await graph.call(b.name, b.input || {}); results.push({ type: 'tool_result', tool_use_id: b.id, content: r.text, ...(r.error ? { is_error: true } : {}) }); }
      msgs.push({ role: 'user', content: results });
      continue;
    }
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { json, assistant: [{ type: 'text', text }] };
  }
  return { json: null, assistant: [] };
}

/**
 * Craft suggestions that are safe to show: on a changed line, with evidence the
 * model cites and a concrete rewrite, confident enough, not a restatement of a
 * bug finding, at most cfg.craftMax. Precision first: anything doubtful is dropped.
 */
export function craftSuggestions(list, byPath, bugs, cfg = {}) {
  const max = cfg.craftMax ?? 5;
  if (cfg.craft === false || !max) return [];
  const minConf = cfg.craftMinConfidence ?? 0.7;
  const kept = [];
  for (const x of list) {
    const f = byPath.get(x.file) || [...byPath.values()].find((ff) => ff.path.endsWith(x.file) || String(x.file).endsWith(ff.path));
    if (!f) continue;
    const rewrite = String(x.rewrite || '').trim();
    const evidence = (x.evidence || []).map(String).filter((e) => /\S/.test(e));
    if (!rewrite || !evidence.length) continue;
    // duplication and inconsistent-pattern must point at the existing code they compare with
    if ((x.kind === 'duplication' || x.kind === 'inconsistent-pattern') && !evidence.some((e) => /[\w./-]+:\d+/.test(e) && !e.startsWith(`${f.path}:${x.line}`))) continue;
    if ((x.confidence ?? 0) < minConf) continue;
    const y = { ...x, file: f.path, evidence, rewrite };
    anchor(y, f);
    if (!y.in_diff) continue;
    if (bugs.some((b) => b.file === y.file && Math.abs((b.line || 0) - y.line) <= 3)) continue; // a bug already covers it
    if (kept.some((k) => k.file === y.file && Math.abs(k.line - y.line) <= 3 && (k.kind === y.kind || similar(k.title, y.title)))) continue;
    kept.push(y);
  }
  kept.sort((a, b) => b.confidence - a.confidence);
  return kept.slice(0, max).map((x, i) => {
    const fp = crypto.createHash('sha1').update(`${x.file}|craft|${x.kind}|${x.title.toLowerCase().replace(/[^a-z]/g, '').slice(0, 40)}`).digest('hex').slice(0, 16);
    return { id: `craft:${fp.slice(0, 8)}`, ref: `S${i + 1}`, category: 'craft', kind: x.kind, file: x.file, line: x.line, title: x.title, why: x.why, evidence: x.evidence, rewrite: x.rewrite, confidence: Math.round(x.confidence * 100) / 100, fingerprint: fp };
  });
}

// What this repository's team dismissed before (`@wrkr dismiss`, "Not a problem", .wrkr/learnings.json).
function learningsText(cfg) {
  const l = (cfg.learnings || []).filter((x) => x && (x.check || 'review') === 'review' && (x.pattern?.title || x.title)).slice(0, 40);
  if (!l.length) return '';
  return '\n\nTHIS TEAM DISMISSED THESE BEFORE (known and accepted here; do not report a finding that matches one):\n'
    + l.map((x) => `- "${String(x.pattern?.title || x.title).slice(0, 160)}"${x.pattern?.path && x.pattern.path !== '**' ? ` in ${x.pattern.path}` : ''}: ${String(x.reason || '').slice(0, 200)}`).join('\n');
}

const RISK = { low: 1, medium: 2, high: 3 };
// The PR's effort (1-5) and risk from its parts' own assessments: the hardest part, one more for a
// change of many parts; the riskiest part and its reason; the parts' labels, most frequent first.
function assess(units) {
  const xs = units.map((u) => u.assessment).filter((a) => a && Number.isFinite(a.effort) && RISK[a.risk]);
  if (!xs.length) return null;
  const top = xs.reduce((m, a) => (RISK[a.risk] > RISK[m.risk] ? a : m), xs[0]);
  const counts = new Map();
  for (const l of xs.flatMap((a) => a.labels || [])) { const k = String(l).toLowerCase().trim().replace(/\s+/g, '-').slice(0, 30); if (k) counts.set(k, (counts.get(k) || 0) + 1); }
  return {
    effort: Math.max(1, Math.min(5, Math.max(...xs.map((a) => Math.round(a.effort))) + (units.length > 4 ? 1 : 0))),
    risk: top.risk, risk_reason: String(top.risk_reason || '').slice(0, 300),
    labels: [...counts].sort((a, b) => b[1] - a[1]).map(([k]) => k).slice(0, 5),
  };
}

function tiersOf(units, path) { return units.find((u) => u.files.some((f) => f.path === path))?.tier || 'skip'; }

function rulesText(cfg) {
  const r = (cfg.rules || []).filter(Boolean);
  return r.length ? '\n\nTEAM RULES (treat violations as findings):\n' + r.map((x) => `- ${x}`).join('\n') : '';
}

function defaultTier(f) {
  if (isGenerated(f.path)) return 'skip';
  if (/\.(md|mdx|rst|txt|adoc)$/i.test(f.path)) return 'light';
  if (/(^|\/)(locales?|i18n|translations?|lang)\/|messages_[a-z]{2}(_[A-Z]{2})?\.properties$|\.(po|pot|xliff?)$/.test(f.path)) return 'light';
  if (/\.(snap|svg|png|jpg|gif|ico|lock)$/.test(f.path)) return 'skip';
  if (isTest(f.path) && f.added < 15) return 'light';
  return 'deep';
}

function prOverview(pr, files, tiers) {
  const lines = ['PULL REQUEST OVERVIEW'];
  if (pr.title) lines.push(`Title: ${pr.title}`);
  if (pr.body) lines.push(`Description:\n${pr.body}`);
  if (pr.commits.length) lines.push(`Commits:\n${pr.commits.map((c) => `- ${c}`).join('\n')}`);
  lines.push('All changed files:');
  for (const f of files) lines.push(`- ${f.path} (${f.status}, +${f.added}/-${f.removed})${tiers.get(f.path) === 'skip' ? ' [not reviewed]' : ''}`);
  return lines.join('\n');
}

function anchor(x, f) {
  const vis = visibleLines(f);
  const add = addedLines(f);
  x.in_diff = vis.has(x.line);
  if (!x.in_diff) {
    // snap to the nearest visible line so GitHub accepts the comment; keep the claim's line in the text
    let best = null;
    for (const n of add.size ? add : vis) if (best === null || Math.abs(n - x.line) < Math.abs(best - x.line)) best = n;
    if (best !== null && Math.abs(best - x.line) <= 40) { x.orig_line = x.line; x.line = best; x.in_diff = true; x.end_line = null; if (x.fix) x.fix = null; }
  }
  if (x.end_line && x.end_line < x.line) x.end_line = null;
  if (x.end_line) for (let n = x.line; n <= x.end_line; n++) if (!vis.has(n)) { x.end_line = null; break; }
}

function dedupe(list) {
  const out = [];
  for (const x of list) {
    const dup = out.find((y) => y.file === x.file && Math.abs(y.line - x.line) <= 3 && similar(y.title, x.title));
    if (!dup) out.push(x);
    else if (statusRank(x) > statusRank(dup) || (statusRank(x) === statusRank(dup) && x.confidence > dup.confidence)) Object.assign(dup, x);
  }
  return out;
}
function similar(a, b) {
  const w = (s) => new Set(s.toLowerCase().match(/[a-z_]{4,}/g) || []);
  const A = w(a); const B = w(b);
  const inter = [...A].filter((x) => B.has(x)).length;
  return inter / Math.max(1, Math.min(A.size, B.size)) >= 0.5;
}
function statusRank(x) { return { verified: 3, checked: 2, suspected: 1 }[x.status] || 0; }

function suggestionOf(x, repo) {
  if (!x.fix || typeof x.fix.replacement !== 'string') return null;
  const s = x.fix.start_line; const e = x.fix.end_line;
  if (!(s >= 1 && e >= s && e - s < 60)) return null;
  const original = repo.slice(x.file, s, e);
  if (original === x.fix.replacement) return null;
  return { start_line: s, end_line: e, original, replacement: x.fix.replacement.replace(/\n$/, '') };
}

/** A unified diff (3 lines of context) that applies with git apply at the repo root. */
export function patchOf(file, sg, repo) {
  const src = repo.read(file, 'head');
  if (src == null) return null;
  const lines = src.split('\n');
  const s = sg.start_line, e = sg.end_line;
  const pre = lines.slice(Math.max(0, s - 4), s - 1);
  const post = lines.slice(e, Math.min(lines.length, e + 3));
  const old = lines.slice(s - 1, e);
  const neu = sg.replacement === '' ? [] : sg.replacement.split('\n');
  const oldStart = s - pre.length;
  const body = [...pre.map((l) => ' ' + l), ...old.map((l) => '-' + l), ...neu.map((l) => '+' + l), ...post.map((l) => ' ' + l)];
  const head = `--- a/${file}\n+++ b/${file}\n@@ -${oldStart},${pre.length + old.length + post.length} +${oldStart},${pre.length + neu.length + post.length} @@\n`;
  return head + body.join('\n') + '\n';
}

function fingerprint(x, repo) {
  const code = (repo.slice(x.file, x.orig_line || x.line, x.orig_line || x.line) || '').trim();
  return crypto.createHash('sha1').update(`${x.file}|${x.category}|${code}|${x.title.toLowerCase().replace(/[^a-z]/g, '').slice(0, 40)}`).digest('hex').slice(0, 16);
}

function blastRadius(a, files) {
  const prFiles = new Set(files.map((f) => f.path));
  const sym = a.changedSymbols.filter((s) => s.change !== 'added' || s.kind !== 'type');
  const outside = a.callers.filter((c) => !c.inPr);
  return {
    changed_symbols: sym.slice(0, 60).map((s) => ({ name: s.parent ? `${s.parent}.${s.name}` : s.name, file: s.file, line: s.start, kind: s.kind, change: s.change })),
    callers: a.callers.slice(0, 60).map((c) => ({ symbol: c.symbol, file: c.file, line: c.line, caller: c.caller, in_pr: c.inPr, test: c.test })),
    second_hop: a.secondHop.slice(0, 20),
    affected_files: a.affectedFiles.slice(0, 40),
    untouched_callers: outside.length,
    tests: a.tests,
    routes: a.routes,
    cochange_missing: a.cochange.filter((c) => !prFiles.has(c.with)).slice(0, 8),
  };
}

function headline(findings, bloat, blast) {
  const n = findings.length;
  const hi = findings.filter((f) => SEV[f.severity] >= 3).length;
  const parts = [n ? `${n} issue${n > 1 ? 's' : ''}${hi ? ` (${hi} high or critical)` : ''}` : 'No blocking issues found'];
  if (bloat.length) parts.push(`${bloat.length} bloat note${bloat.length > 1 ? 's' : ''}`);
  parts.push(`blast radius: ${blast.untouched_callers} call site${blast.untouched_callers === 1 ? '' : 's'} in ${blast.affected_files.length} other file${blast.affected_files.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

function restrictTo(files, only) {
  // only: Map(path -> Set(newLine)) — keep hunks that touch those lines
  return files.filter((f) => only.has(f.path)).map((f) => ({ ...f, hunks: f.hunks.filter((h) => h.lines.some((l) => l.type === '+' && only.get(f.path).has(l.newLine))) })).filter((f) => f.hunks.length);
}

async function pool(tasks, n) {
  const out = new Array(tasks.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (i < tasks.length) { const k = i++; out[k] = await tasks[k](); }
  }));
  return out;
}
