// Agent-facing helpers: the context pack for a caller that brings its own
// model, explaining one finding, and applying a finding's suggested fix.
import fs from 'node:fs';
import { runReview } from '../surface/cli.js';
import { REVIEWER_SYSTEM, FINDINGS_SCHEMA, EXPLAIN_SYSTEM } from '../model/prompts.js';
import { getClient, costOf, hasKey, hasAI, agentMode, agentJSON, setAgentCwd, Ledger, DEFAULT_MODELS } from '../model/llm.js';
import { repoRoot } from '../source/git.js';
import { filesForAI, projectFile } from '../../../project.js';

/** Everything a model needs to do the review itself; no AI key needed. */
export async function contextOnly(args) {
  const r = await runReview({ ...args, noLlm: true, includePacks: true }, { log: () => {} });
  const units = r._packs || [];
  const prompt = [
    REVIEWER_SYSTEM, '', r._overview || '', '',
    ...units.map((u) => `=== REVIEW UNIT (${u.tier}): ${u.files.join(', ')}\n${u.context}`),
    '', 'Answer with JSON matching this schema:', JSON.stringify(FINDINGS_SCHEMA),
  ].join('\n');
  delete r._packs; delete r._overview;
  return { schema: 'wrkr.context/v1', instructions: REVIEWER_SYSTEM, output_schema: FINDINGS_SCHEMA, prompt, units, static: { findings: r.findings, bloat: r.bloat, blast_radius: r.blast_radius }, base: r.base, head: r.head, ...(r.new_files ? { new_files: r.new_files } : {}) };
}

function loadResult(file) {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (r.schema === 'wrkr.report/v1' && r.check === 'review') r.repo = r.repo ?? r.details?.repo ?? r.target?.path;
  else if (!['wrkr-review/1', 'wrkr.review/v1'].includes(r.schema)) throw new Error(`${file} is not a wrkr review result`);
  return r;
}

export async function explain(resultFile, id, question) {
  const r = typeof resultFile === 'string' ? loadResult(resultFile) : resultFile;
  const f = r.findings.find((x) => x.id === id || x.fingerprint === id || x.ref === id);
  if (!f) throw new Error(`finding ${id} not found`);
  const code = readSlice(r.repo, f.file, Math.max(1, f.line - 25), f.line + 25);
  if (!hasAI()) {
    return { text: `${f.title}\n\n${f.why}\n\nFails when: ${f.scenario}\n\n(No AI set up: showing the stored explanation. Run \`wrkr-review setup\` to use your coding agent or a key.)`, finding: f };
  }
  const ask = `Finding:\n${JSON.stringify(f, null, 2)}\n\nCode around ${f.file}:${f.line}:\n${code}\n\n${question ? `Developer says: ${question}` : 'Explain this finding.'}`;
  if (agentMode()) {
    setAgentCwd(r.repo);
    const { json } = await agentJSON({ ledger: new Ledger(), stage: 'explain', system: [EXPLAIN_SYSTEM], messages: [{ role: 'user', content: ask }], schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } });
    return { text: json?.text || `${f.title}\n\n${f.why}`, finding: f, usd: 0 };
  }
  const c = getClient();
  const model = DEFAULT_MODELS.check;
  const msg = await c.messages.create({
    model, max_tokens: 4000, system: EXPLAIN_SYSTEM, output_config: { effort: 'low' },
    messages: [{ role: 'user', content: `Finding:\n${JSON.stringify(f, null, 2)}\n\nCode around ${f.file}:${f.line}:\n${code}\n\n${question ? `Developer says: ${question}` : 'Explain this finding.'}` }],
  });
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return { text, finding: f, usd: costOf(model, msg.usage) };
}

export function applyFix(resultFile, id, repoArg) {
  const r = typeof resultFile === 'string' ? loadResult(resultFile) : resultFile;
  const f = r.findings.find((x) => x.id === id || x.fingerprint === id || x.ref === id);
  if (!f) return { ok: false, message: `finding ${id} not found` };
  if (!f.suggestion) return { ok: false, message: `finding ${id} has no suggested fix` };
  const root = repoArg ? repoRoot(repoArg) : r.repo;
  const p = projectFile(root, f.file);
  if (!p) return { ok: false, message: `${f.file} is not there, or leads out of the project` };
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  const { start_line: s, end_line: e, original, replacement } = f.suggestion;
  const current = lines.slice(s - 1, e).join('\n');
  if (current !== original) return { ok: false, message: `lines ${s}-${e} of ${f.file} changed since the review; not applying` };
  lines.splice(s - 1, e - s + 1, ...replacement.split('\n'));
  fs.writeFileSync(p, lines.join('\n'));
  return { ok: true, message: `applied ${id} to ${f.file}:${s}-${e}`, file: f.file };
}

function readSlice(root, file, s, e) {
  try {
    return filesForAI(root).read(file).split('\n').slice(s - 1, e).map((l, i) => `${String(s + i).padStart(5)} ${l}`).join('\n');
  } catch { return '(file not readable)'; }
}
