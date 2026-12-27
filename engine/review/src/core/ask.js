// Questions about a change, answered with the review's own context (the change, the code around it,
// its callers and definitions from the code graph, the blast radius):
//   explain   one finding, optionally with the developer's reply
//   fix       the smallest fix for one finding, as whole replacement lines (a committable suggestion)
//   ask       a free-form question about the pull request, or about the finding whose thread it is in
//   describe  the PR's title, description, labels, review effort (1-5) and merge risk
// request: { kind, question?, finding?: { file, line, title, why|message, ... } }
// Prints { schema: 'wrkr.ask/v1', kind, answer, fix?, title?, description?, labels?, effort?, risk?, risk_reason?, cost }.
import { runReview } from '../surface/cli.js';
import { callJSON, Ledger, DEFAULT_MODELS, hasAI, setAgentCwd } from '../model/llm.js';
import { git } from '../source/git.js';
import { filesForAI } from '../../../project.js';

const MAX_CONTEXT = 90000; // characters of context sent with one question

export const ASK_SYSTEM = `You are the wrkr, the code reviewer on this pull request, answering a developer in the PR thread.
Use the change and the code shown: the diff, the code around it, its callers and definitions, and the blast radius. Be concrete and short (at most 200 words): name files and lines, say what happens and when. If the code shown does not answer it, say what you would need to look at; never guess an API. If the developer shows a finding is wrong, say so plainly. Markdown, no headings.`;

export const FIX_SYSTEM = `You fix one code review finding on this pull request with the smallest correct change.
Give "fix" as whole lines of the file as it is at the head of the pull request: start_line and end_line (inclusive) are the lines replaced, "replacement" is the new text for exactly those lines, with the file's indentation. Change only what the fix needs. If it cannot be fixed safely in one place (it needs a design decision, or edits in several files), set "fix" to null and say what to change instead. "answer": one to three sentences on what the fix does.`;

export const DESCRIBE_SYSTEM = `You write the title and description of a pull request from its change, for the people who will review and merge it.
Title: what the change does, imperative mood, at most 72 characters, no trailing period, no ticket prefix unless the branch or commits carry one.
Description (markdown): "## Summary" with two to four plain sentences on what changes and why; "## Changes" with one bullet per area of the code; "## Risk and testing" with what could break and how it was or should be tested. Do not invent tickets, numbers or test results that are not in the change.
Labels: one to four lowercase labels from: feature, bug, refactor, docs, tests, chore, security, performance, dependencies, breaking-change, ci.
Effort: 1 (minutes, trivial) to 5 (hours, intricate) for a careful human review. Risk: low, medium or high to merge as is, with a one-sentence reason.`;

const ANSWER = { type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string' } } };
const FIX = {
  type: 'object', additionalProperties: false, required: ['answer', 'fix'],
  properties: {
    answer: { type: 'string' },
    fix: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['start_line', 'end_line', 'replacement'], properties: { start_line: { type: 'integer' }, end_line: { type: 'integer' }, replacement: { type: 'string' } } }] },
  },
};
const DESCRIBE = {
  type: 'object', additionalProperties: false, required: ['title', 'description', 'labels', 'effort', 'risk', 'risk_reason'],
  properties: {
    title: { type: 'string' }, description: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } },
    effort: { type: 'integer' }, risk: { type: 'string', enum: ['low', 'medium', 'high'] }, risk_reason: { type: 'string' },
  },
};

function slice(root, file, from, to) {
  try {
    const lines = filesForAI(root).read(file).split('\n');
    return { text: lines.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(5)} ${l}`).join('\n'), lines };
  } catch { return { text: '(file not readable at the head of the pull request)', lines: null }; }
}

function findingText(f) {
  return [`${f.severity ? `[${f.severity}] ` : ''}${f.title}`, `at ${f.file}${f.line ? `:${f.line}` : ''}`, f.why || f.message || f.body || '', f.scenario ? `Fails when: ${f.scenario}` : ''].filter(Boolean).join('\n');
}

/** The review context for a question: overview, the parts' context packs (the finding's file first), blast radius. */
function contextOf(r, finding) {
  const packs = (r._packs || []).slice().sort((a, b) => Number(b.files.includes(finding?.file)) - Number(a.files.includes(finding?.file)));
  const blast = r.blast_radius ? JSON.stringify({ changed_symbols: r.blast_radius.changed_symbols?.slice(0, 20), callers: r.blast_radius.callers?.slice(0, 30), routes: r.blast_radius.routes, tests: r.blast_radius.tests?.slice(0, 20) }) : '';
  let text = `${r._overview || ''}\n\nBLAST RADIUS (callers outside the change, routes, tests):\n${blast}\n`;
  for (const p of packs) {
    const add = `\n=== CONTEXT (${p.tier}): ${p.files.join(', ')}\n${p.context}\n`;
    if (text.length + add.length > MAX_CONTEXT) { text += `\n(${p.files.join(', ')}: left out to fit)\n`; continue; }
    text += add;
  }
  return text;
}

export async function ask(args) {
  const request = args.request || {};
  const kind = ['explain', 'fix', 'ask', 'describe'].includes(request.kind) ? request.kind : 'ask';
  const ledger = new Ledger();
  if (!hasAI()) return { schema: 'wrkr.ask/v1', kind, error: 'no AI is set up (an agent, a key or the wrkr credits)' };
  const r = await runReview({ ...args, noLlm: true, includePacks: true }, { log: () => {} });
  const root = r.repo;
  setAgentCwd(root);
  const f = request.finding || null;
  const question = String(request.question || '').slice(0, 4000);
  const model = DEFAULT_MODELS.check;
  const out = { schema: 'wrkr.ask/v1', kind };

  if (kind === 'describe') {
    const diff = (git(root, ['diff', '--no-color', '--stat', `${r.base}...${r.head}`], { allowFail: true }) || '') + '\n' + (git(root, ['diff', '--no-color', `${r.base}...${r.head}`], { allowFail: true }) || '');
    const commits = git(root, ['log', '--format=- %s', `${r.base}..${r.head}`], { allowFail: true }) || '';
    const user = `${r._overview || ''}\n\nCOMMITS:\n${commits.slice(0, 4000)}\n\nDIFF:\n${diff.slice(0, MAX_CONTEXT)}${diff.length > MAX_CONTEXT ? '\n(diff cut to fit)' : ''}\n\n${question ? `The author asks: ${question}\n\n` : ''}Write the title, description, labels, effort and risk.`;
    const { json } = await callJSON({ ledger, stage: 'describe', model, system: [DESCRIBE_SYSTEM], user, schema: DESCRIBE, effort: 'low', maxTokens: 6000 });
    if (!json) return { ...out, error: 'the model gave no description', cost: ledger.summary() };
    return { ...out, title: json.title.trim().slice(0, 120), description: json.description.trim(), labels: (json.labels || []).map((l) => String(l).toLowerCase().trim()).filter(Boolean).slice(0, 4), effort: Math.max(1, Math.min(5, Math.round(json.effort))), risk: json.risk, risk_reason: json.risk_reason, cost: ledger.summary() };
  }

  let user = contextOf(r, f);
  let code = null;
  if (f?.file && f.line) {
    code = slice(root, f.file, Math.max(1, f.line - 30), f.line + 30);
    user += `\n\nTHE FINDING:\n${findingText(f)}\n\nCODE AT THE HEAD OF THE PR, ${f.file}:\n${code.text}\n`;
  }
  if (kind === 'fix') {
    if (!f?.file || !f.line) return { ...out, error: 'fix needs a finding with a file and line' };
    const { json } = await callJSON({ ledger, stage: 'fix', model, system: [FIX_SYSTEM], user: `${user}\n\nFix this finding.`, schema: FIX, effort: 'medium', maxTokens: 8000 });
    if (!json) return { ...out, error: 'the model gave no fix', cost: ledger.summary() };
    let fix = json.fix;
    // A fix must replace real lines of the head file.
    if (fix && (!code?.lines || fix.start_line < 1 || fix.end_line < fix.start_line || fix.end_line > code.lines.length)) fix = null;
    if (fix) fix = { file: f.file, start_line: fix.start_line, end_line: fix.end_line, original: code.lines.slice(fix.start_line - 1, fix.end_line).join('\n'), replacement: fix.replacement.replace(/\n$/, '') };
    if (fix && fix.original === fix.replacement) fix = null;
    return { ...out, answer: json.answer, fix, cost: ledger.summary() };
  }
  const ask = kind === 'explain' && !question ? 'Explain this finding: what goes wrong, the exact input that triggers it, and how to fix it.' : `The developer writes: ${question || 'Explain this.'}`;
  const { json } = await callJSON({ ledger, stage: kind, model, system: [ASK_SYSTEM], user: `${user}\n\n${ask}`, schema: ANSWER, effort: 'low', maxTokens: 4000 });
  if (!json) return { ...out, error: 'the model gave no answer', cost: ledger.summary() };
  return { ...out, answer: json.answer, cost: ledger.summary() };
}
