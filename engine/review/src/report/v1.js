// A review result (the engine's wrkr-review/1 object) as a wrkr.report/v1 report.
// Findings keep the review's own fields (why, scenario, status, suggestion...) next
// to the envelope's, so `wrkr-review explain|apply` still work on the saved JSON.

import { bySeverity } from '../report.js';

const AI_SOURCE = { agent: 'agent', key: 'key', endpoint: 'endpoint', cloud: 'credits', none: 'none' };

export function toReport(r, { createdAt = new Date() } = {}) {
  if (r?.schema === 'wrkr.report/v1') return r;
  const findings = (r.findings || []).map((f) => {
    const out = {
      id: f.id, severity: f.severity, title: f.title, message: f.message || f.why || '',
      file: f.file, line: f.line, endLine: f.endLine ?? f.end_line ?? null,
      category: f.category, confidence: f.confidence, status: f.status, source: f.source,
      why: f.why, scenario: f.scenario, in_diff: f.in_diff, ref: f.ref, fingerprint: f.fingerprint,
    };
    if (f.evidence?.length) out.evidence = f.evidence;
    if (f.suggestion) out.suggestion = f.suggestion;
    if (f.fix) out.fix = f.fix;
    if (f.verification) out.verification = f.verification;
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    if (!(out.line >= 1)) delete out.line;
    return out;
  });
  const ai = r.ai || { mode: 'none' };
  const calls = r.cost?.calls?.length || 0;
  return {
    schema: 'wrkr.report/v1',
    check: 'review',
    tool: { name: r.tool?.name || 'wrkr-review', version: r.tool?.version || '0.0.0' },
    target: {
      path: r.target?.path ?? r.repo ?? null, repo: r.target?.repo ?? null,
      base: r.target?.base ?? r.base ?? null, head: r.target?.head ?? r.head ?? null,
      pr: r.target?.pr ?? null, url: r.target?.url ?? null,
    },
    created_at: createdAt.toISOString(),
    result: findings.length ? 'fail' : 'pass',
    summary: { headline: r.summary?.headline || `${findings.length} findings`, findings: findings.length, bySeverity: bySeverity(findings) },
    findings,
    ai: {
      source: AI_SOURCE[ai.mode] || 'none',
      agent: ai.mode === 'agent' ? ai.id ?? null : null,
      model: null,
      label: ai.text || ai.label || 'static checks only',
    },
    cost: { usd: r.cost?.total_usd ?? 0, calls, paid_by: ai.mode === 'agent' ? 'your plan' : ai.mode === 'key' ? 'your key' : ai.mode === 'cloud' ? 'the wrkr credits' : 'nobody (no AI)' },
    details: {
      repo: r.repo ?? null, mode: r.mode, pr_title: r.pr?.title ?? null,
      walkthrough: r.summary?.walkthrough || [], files: r.summary?.files || [], assessment: r.summary?.assessment ?? null, incremental: r.incremental ?? null, learnings_applied: r.summary?.learnings_applied ?? 0, files_reviewed: r.summary?.files_reviewed ?? 0, units: r.summary?.units || [],
      suggestions: r.suggestions || [], bloat: r.bloat || [], blast_radius: r.blast_radius || null, tokens: r.cost?.tokens || null,
      ...(r.verification ? { verification: r.verification } : {}), ...(r.new_files ? { new_files: r.new_files } : {}), stats: r.stats || {},
    },
  };
}
