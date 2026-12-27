// Graph tools the reviewing model can call while it reviews: the same six tools
// on every transport (API tool use, or an MCP server handed to the coding agent
// over ACP). They read the repository at the reviewed head only; nothing writes.
// A per-review budget caps the calls so time and cost stay bounded.
import path from 'node:path';
import { langOf, isTest, isGenerated } from '../source/lang.js';

const MAX_OUT = 7000; // characters per tool answer
const clip = (s) => (s.length > MAX_OUT ? s.slice(0, MAX_OUT) + '\n… (cut; ask for less)' : s);
const IDENT = /^[A-Za-z_$][\w$]{1,80}$/;
// Library and language calls that are never defined in the repo; looking them up only costs time.
const BUILTIN = new Set('map filter reduce forEach find findIndex some every includes indexOf push pop shift unshift slice splice concat join split trim replace match test then catch finally resolve reject keys values entries assign stringify parse toString toLowerCase toUpperCase startsWith endsWith log warn error info debug get set has add delete clear len str int print append extend format items isinstance super require import length apply call bind sort reverse flat flatMap from of now'.split(' '));

export const GRAPH_TOOLS = [
  { name: 'find_symbol', description: 'Where a function, method, class or type is defined, with its signature and the first lines of its body.', input_schema: { type: 'object', properties: { name: { type: 'string', description: 'bare name, e.g. updateBooking' } }, required: ['name'], additionalProperties: false } },
  { name: 'callers', description: 'Every place that calls or references a symbol, each with the enclosing function and the line of code. Use it to see what callers rely on.', input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'callees', description: 'What a function calls, with where each callee is defined.', input_schema: { type: 'object', properties: { name: { type: 'string' }, file: { type: 'string', description: 'optional: the file that defines it' } }, required: ['name'], additionalProperties: false } },
  { name: 'blast_radius', description: 'Callers, the callers of those callers, the files affected and the tests that reach a symbol.', input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'tests_for', description: 'Test files and lines that reference a symbol or a file name.', input_schema: { type: 'object', properties: { name: { type: 'string', description: 'symbol name or file stem' } }, required: ['name'], additionalProperties: false } },
  { name: 'read_file', description: 'Read lines of a file in the repository at the reviewed version (at most 200 lines per call).', input_schema: { type: 'object', properties: { path: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' } }, required: ['path'], additionalProperties: false } },
];

/**
 * Tools bound to one review. `langs` are the languages of the changed files
 * (names are searched in those). `budget` is the number of calls allowed.
 */
export function graphTools(repo, { langs = [], budget = 12 } = {}) {
  let used = 0;
  const langList = () => (langs.length ? langs : [null]);
  const refsAll = (name, maxHits) => langList().flatMap((l) => repo.refs(name, l, { maxHits }));
  const defs = async (name, limit = 3) => (await Promise.all(langList().map((l) => repo.definitions(name, l, { limit })))).flat().slice(0, limit);
  const isDef = (text, name) => new RegExp(`(def|function|class|interface|type|func|fn|struct|enum)\\s+${name}\\b|\\b${name}\\s*[:=]\\s*(async\\s*)?(function|\\()`).test(text);

  const impl = {
    async find_symbol({ name }) {
      const ds = await defs(name, 4);
      if (!ds.length) return `No definition of ${name} found.`;
      return ds.map((d) => `${d.file}:${d.start}-${d.end} ${d.kind}${d.parent ? ` in ${d.parent}` : ''}\n${numbered(repo.slice(d.file, d.start, Math.min(d.end, d.start + 40)), d.start)}`).join('\n\n');
    },
    async callers({ name }) {
      const hits = refsAll(name, 300).filter((h) => !isDef(h.text, name));
      if (!hits.length) return `Nothing references ${name}.`;
      if (hits.length > 250) return `${name} is referenced in more than 250 places: too common to list. Use find_symbol or read_file instead.`;
      const out = [];
      for (const h of hits.slice(0, 40)) {
        const enc = await repo.enclosing(h.file, h.line, 'head');
        out.push(`${h.file}:${h.line}${enc ? ` in ${enc.name}` : ''}${isTest(h.file) ? ' [test]' : ''}: ${h.text.trim().slice(0, 180)}`);
      }
      return `${hits.length} reference(s)${hits.length > 40 ? ', first 40' : ''}:\n` + out.join('\n');
    },
    async callees({ name, file }) {
      let d = null;
      if (file) { const { symbols } = await repo.symbols(file, 'head'); const s = symbols.find((x) => x.name === name); if (s) d = { file, ...s }; }
      if (!d) d = (await defs(name, 1))[0];
      if (!d) return `No definition of ${name} found.${file && repo.isNew(file) ? ` ${repo.isNew(file)}` : ''}`;
      const out = [];
      const names = [...new Set((d.calls || []).map((c) => c.split(/[.:]/).pop()).filter((b) => IDENT.test(b) && b.length >= 3 && !BUILTIN.has(b)))].slice(0, 20);
      // one batched search for every callee name instead of one per name
      await Promise.all(langList().filter(Boolean).map((l) => repo.prefetch(names, l)));
      for (const c of (d.calls || []).slice(0, 30)) {
        const bare = c.split(/[.:]/).pop();
        if (!names.includes(bare)) continue;
        const cd = (await defs(bare, 1))[0];
        out.push(`${c}${cd ? ` -> ${cd.file}:${cd.start} ${cd.signature ? cd.signature.replace(/\s+/g, ' ').slice(0, 140) : ''}` : ' (not defined in this repo)'}`);
      }
      return `${name} (${d.file}:${d.start}) calls:\n${out.join('\n') || '(nothing found)'}`;
    },
    async blast_radius({ name }) {
      const first = await impl.callers({ name });
      const hits = refsAll(name, 300).filter((h) => !isDef(h.text, name)).slice(0, 12);
      const hop = [];
      const enclosers = new Set();
      for (const h of hits) { const e = await repo.enclosing(h.file, h.line, 'head'); if (e && e.name !== name && IDENT.test(e.name)) enclosers.add(e.name); }
      for (const e of [...enclosers].slice(0, 6)) {
        const hh = refsAll(e, 120).filter((x) => !isDef(x.text, e)).slice(0, 4);
        for (const x of hh) hop.push(`${e} <- ${x.file}:${x.line}: ${x.text.trim().slice(0, 140)}`);
      }
      const files = [...new Set(hits.map((h) => h.file))];
      const tests = [...new Set(refsAll(name, 300).filter((h) => isTest(h.file)).map((h) => h.file))];
      return `${first}\n\nSecond hop (who calls the callers):\n${hop.join('\n') || '(none)'}\n\nFiles affected: ${files.length}\nTests that reach it: ${tests.slice(0, 15).join(', ') || 'none'}`;
    },
    async tests_for({ name }) {
      const hits = refsAll(name, 300).filter((h) => isTest(h.file)).slice(0, 30);
      return hits.length ? hits.map((h) => `${h.file}:${h.line}: ${h.text.trim().slice(0, 160)}`).join('\n') : `No test references ${name}.`;
    },
    async read_file({ path: p, start = 1, end }) {
      const rel = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
      if (!rel || rel.split('/').includes('..') || path.isAbsolute(rel)) return 'Only paths inside the repository can be read.';
      // (Only saves reading. What may be read at all, repo.read decides.)
      if (isGenerated(rel)) return 'That file is generated; read its source instead.';
      const src = repo.read(rel, 'head');
      if (src == null) return repo.isNew(rel) || `No file ${rel} at the reviewed version.`;
      const lines = src.split('\n');
      const s = Math.max(1, Number(start) || 1);
      const e = Math.min(lines.length, Number(end) || s + 199, s + 199);
      return `${rel} lines ${s}-${e} of ${lines.length}\n${numbered(lines.slice(s - 1, e).join('\n'), s)}`;
    },
  };

  return {
    tools: GRAPH_TOOLS,
    get used() { return used; },
    budget,
    async call(name, args = {}) {
      if (!impl[name]) return { text: `Unknown tool ${name}.`, error: true };
      if (used >= budget) return { text: `Tool budget used up (${budget} calls). Give your answer now from what you have.`, error: true };
      if ('name' in args && !IDENT.test(String(args.name))) return { text: 'name must be a bare identifier.', error: true };
      used++;
      try { return { text: clip(await impl[name](args)) }; } catch (e) { return { text: `Tool failed: ${String(e.message || e).slice(0, 200)}`, error: true }; }
    },
  };
}

/** The languages a set of changed files is written in (for name searches). */
export function langsOf(files) { return [...new Set(files.map((f) => langOf(f.path)).filter(Boolean))]; }

function numbered(text, start) { return text.split('\n').map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join('\n'); }
