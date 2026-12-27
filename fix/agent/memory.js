// Fix memory: every proven model-written fix becomes a template, stored per
// repository, so the next occurrence is fixed deterministically, at no model
// cost. A template is applied only where its pattern matches exactly, and its
// fixes go through the same proof as any other.
//
// Two kinds:
//   attr     the fix only changed attributes of the element's opening tag.
//            Pattern: tag name + its static attributes + the markup inside it
//            (whitespace-normalised). Edit: attributes set (as source text) or
//            removed. Matches every copy of that element: the same icon
//            button in another file, the same component on the next run.
//   literal  anything else (CSS, several lines). Pattern: the exact lines
//            before. Edit: the exact lines after. Matches near the mapped line.
//
// Templates never hold file paths in their pattern, so anonymise() can strip
// literal strings and repository identity and feed a shared library later.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTag, lineOf } from '../source.js';
import { filesForAI, readOwn, writeProject } from '../../engine/project.js';

export const SCHEMA = 'wrkr-fix-memory/1';
// Keyed with the stable prefix too: new recipes, conventions or prompt rules ask again.
export const verdictKey = (task, system = '') => { const lines = task.m.text.split('\n'); return sha([system, task.rule, task.findings[0].evidence.excerpt, lines.slice(Math.max(0, task.line - 19), task.line + 18).join('\n')].join('\u0000')); };
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const norm = (s) => s.replace(/\s+/g, ' ').trim();

function innerOf(text, tag, max = 600) {
  if (tag.selfClosing) return '';
  const re = new RegExp(`<(/?)${tag.name.replace(/[.]/g, '\\.')}(?=[\\s>/])`, 'g');
  re.lastIndex = tag.end;
  let depth = 1;
  for (let m; (m = re.exec(text));) {
    if (m.index > tag.end + max) break;
    if (m[1]) { if (--depth === 0) return norm(text.slice(tag.end, m.index)); } else depth++;
  }
  return norm(text.slice(tag.end, tag.end + max));
}

const key = (a) => a.name ?? a.raw;
function signature(text, tag, except = new Set()) {
  const statics = tag.attrs.filter((a) => !except.has(key(a))).map((a) => norm(a.raw)).sort();
  return { tag: tag.name, attrs: statics, inner: innerOf(text, tag) };
}
const sameSig = (a, b) => a.tag === b.tag && a.inner === b.inner && a.attrs.length === b.attrs.length && a.attrs.every((x, i) => x === b.attrs[i]);

export class FixMemory {
  constructor(file) {
    this.file = file;
    this.data = file && existsSync(file) ? JSON.parse(readOwn(process.cwd(), file)) : { schema: SCHEMA, templates: [] };
    this.added = 0;
  }

  save() {
    if (!this.file) return;
    writeProject(process.cwd(), this.file, `${JSON.stringify(this.data, null, 1)}\n`);
  }

  get templates() { return this.data.templates.filter((t) => !t.disabled); }

  // Verdicts: a task the model judged needs-human, keyed by everything it was
  // judged on (rule, rendered element, the source around it). The same
  // unchanged task is not asked again.
  verdict(key) { return this.data.verdicts?.[key] ?? null; }
  remember(key, v) { (this.data.verdicts ??= {})[key] = { ...v, date: new Date().toISOString().slice(0, 10) }; }

  // A proven model fix -> a template. task.m: the mapped tag; edits: the minimal edits applied.
  learn(task, edits, origin) {
    const m = task.m;
    const tag = m.tag;
    let tpl;
    const inTag = edits.every((e) => e.rel === m.rel && e.start >= tag.start && e.end <= tag.end);
    if (inTag) {
      let after = m.text;
      for (const e of [...edits].sort((a, b) => b.start - a.start)) after = after.slice(0, e.start) + e.text + after.slice(e.end);
      const nt = readTag(after, tag.start);
      if (nt && nt.name === tag.name) {
        const before = new Map(tag.attrs.map((a) => [key(a), a]));
        const now = new Map(nt.attrs.map((a) => [key(a), a]));
        const ops = [];
        for (const [k, a] of now) if (!before.has(k) || before.get(k).raw !== a.raw) ops.push({ op: 'set', key: k, raw: a.raw });
        for (const k of before.keys()) if (!now.has(k)) ops.push({ op: 'remove', key: k });
        if (ops.length) tpl = { kind: 'attr', match: signature(m.text, tag, new Set(ops.map((o) => o.key))), ops };
      }
    }
    if (!tpl) {
      // Where each block goes: near the element in its own file, in any
      // stylesheet, or in another file by its path (a locale file).
      const isCss = (rel) => /\.(css|scss|less|sass)$/.test(rel);
      const blocks = edits.map((e) => ({ before: e.oldLines, after: e.newLines, css: isCss(e.rel), ...(e.rel !== m.rel && !isCss(e.rel) ? { rel: e.rel } : {}) }));
      if (blocks.some((b) => b.before == null)) return null;
      tpl = { kind: 'literal', blocks };
    }
    const id = sha(`${task.rule}\u0000${JSON.stringify(tpl)}`);
    const have = this.data.templates.find((t) => t.id === id);
    if (have) { have.proven++; return have; }
    const t = { id, rule: task.rule, family: task.family, ...tpl, origin, proven: 1, failed: 0, uses: 0, created: new Date().toISOString().slice(0, 10) };
    this.data.templates.push(t);
    this.added++;
    return t;
  }

  // Templates that apply to this task -> { template, edits } or null.
  // accept(edits): the current guardrails (a template learned under older ones may no longer pass).
  match(task, ctx, accept = () => true) {
    for (const t of this.templates) {
      if (t.rule !== task.rule) continue;
      const edits = t.kind === 'attr' ? applyAttr(t, task.m) : applyLiteral(t, task, ctx);
      if (edits && accept(edits, task)) return { template: t, edits };
    }
    return null;
  }

  outcome(id, ok) {
    const t = this.data.templates.find((x) => x.id === id);
    if (!t) return;
    if (ok) { t.uses++; t.lastProven = new Date().toISOString().slice(0, 10); } else if (++t.failed >= 2 && t.failed > t.proven) t.disabled = true;
  }
}

function applyAttr(t, m) {
  const tag = m.tag;
  if (!sameSig(signature(m.text, tag, new Set(t.ops.map((o) => o.key))), t.match)) return null;
  const edits = [];
  for (const o of t.ops) {
    const a = tag.attrs.find((x) => key(x) === o.key);
    if (o.op === 'set') edits.push(a ? { file: m.file, rel: m.rel, start: a.start, end: a.end, text: o.raw } : { file: m.file, rel: m.rel, start: tag.nameEnd, end: tag.nameEnd, text: ` ${o.raw}` });
    else if (a) { let s = a.start; while (s > 0 && /[ \t]/.test(m.text[s - 1])) s--; edits.push({ file: m.file, rel: m.rel, start: s, end: a.end, text: '' }); }
  }
  for (const e of edits) e.line = lineOf(m.text, e.start).line;
  return edits.length ? edits : null;
}

// Exact lines: in the mapped file within 40 lines of the mapped line, or (CSS)
// in any stylesheet the element's rules come from.
function applyLiteral(t, task, ctx) {
  const edits = [];
  for (const b of t.blocks) {
    const otherFile = b.rel && ctx.root ? join(ctx.root, b.rel) : null;
    if (b.rel && !(otherFile && filesForAI(ctx.root).file(b.rel))) return null;
    const candidates = b.css ? ctx.sheets.map((s) => ({ file: s.file, rel: s.rel, text: s.text }))
      : b.rel ? [{ file: otherFile, rel: b.rel, text: readFileSync(otherFile, 'utf8') }]
      : [{ file: task.m.file, rel: task.m.rel, text: task.m.text, near: task.m.tag.start }];
    let hit = null;
    for (const c of candidates) {
      let i = c.text.indexOf(b.before);
      while (i >= 0 && c.near != null && Math.abs(c.text.slice(Math.min(i, c.near), Math.max(i, c.near)).split('\n').length) > 40) i = c.text.indexOf(b.before, i + 1);
      if (i >= 0 && c.text.indexOf(b.before, i + 1) < 0) { hit = { ...c, i }; break; }
    }
    if (!hit) return null;
    edits.push({ file: hit.file, rel: hit.rel, start: hit.i, end: hit.i + b.before.length, text: b.after, line: lineOf(hit.text, hit.i).line });
  }
  return edits;
}

// For a shared library: no repository, no paths, no app strings. String
// literals become placeholders the receiving repo's model call fills in;
// only the structure of the pattern and of the edit is kept.
export function anonymise(t) {
  const strip = (s) => s.replace(/(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, (m, q) => `${q}…${q}`);
  return {
    schema: `${SCHEMA}-shared`, rule: t.rule, family: t.family, kind: t.kind,
    ...(t.kind === 'attr' ? { match: { tag: t.match.tag, attrs: t.match.attrs.map(strip), inner: strip(t.match.inner) }, ops: t.ops.map((o) => ({ ...o, raw: o.raw && strip(o.raw) })) } : { blocks: t.blocks.map((b) => ({ before: strip(b.before), after: strip(b.after), css: b.css, ...(b.rel ? { file: `*${/\.[\w]+$/.exec(b.rel)?.[0] ?? ''}` } : {}) })) }),
    evidence: { proven: t.proven, uses: t.uses, failed: t.failed },
  };
}
