// Learning from dismissals (the same rules as the wrkr Cloud's src/integration/pr-surface/learnings.ts).
// `wrkr dismiss <id> "<reason>"` teaches the repository a pattern: the check, the kind of finding (its
// title, or its rule id for security/accessibility) and the area of the code (the file's folder).
// Learnings live in .wrkr/learnings.json, committed with the code: the laptop, CI and the Cloud all
// read the same file, a teammate reviews a new learning in the PR that adds it, and no CI cache can
// evict it. The review engine reads the file as context; findings that still match arrive dismissed.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readProject, writeProject } from '../engine/project.js';

export const LEARNINGS_FILE = '.wrkr/learnings.json';
const STOP = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'be', 'been', 'may', 'can', 'could', 'might', 'will', 'would', 'not', 'no', 'when', 'with', 'this', 'that', 'it', 'its', 'as', 'at', 'by', 'from', 'if', 'but', 'into', 'than', 'then', 'there', 'here', 'via']);
const SIMILAR = 0.6;
const norm = (c) => (c === 'agent-readiness' ? 'agent_readiness' : c || 'review');

/** The meaningful words of a title: code in backticks counts as one placeholder word. */
export function titleWords(title) {
  const plain = String(title ?? '').toLowerCase().replace(/`[^`]*`/g, ' code ').replace(/[^a-z0-9]+/g, ' ');
  return new Set(plain.split(' ').filter((w) => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w)));
}

export function titleSimilarity(a, b) {
  const x = titleWords(a), y = titleWords(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared);
}

/** The area a dismissal covers: the file's folder (src/db/**), the file itself at the root, else anywhere. */
export function pathPattern(file) {
  if (!file) return '**';
  const clean = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  const slash = clean.lastIndexOf('/');
  return slash > 0 ? `${clean.slice(0, slash)}/**` : clean;
}

export function globMatch(glob, path) {
  if (!glob || glob === '**' || glob === '*') return true;
  let src = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; src += '(?:.*/)?'; } else src += '.*'; }
    else if (c === '*') src += '[^/]*';
    else if (c === '?') src += '[^/]';
    else src += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${src}$`).test(String(path ?? '').replace(/\\/g, '/'));
}

/** The learning a finding matches, if any. finding: { check, id, fingerprint?, title, file, rule? } */
export function matchLearning(f, learnings) {
  const check = norm(f.check);
  for (const l of learnings) {
    if (norm(l.check) !== check) continue;
    if (l.fingerprint && (l.fingerprint === f.id || l.fingerprint === f.fingerprint || l.fingerprint === f.tool_id)) return l;
    if (!globMatch(l.pattern?.path || '**', f.file ?? '')) continue;
    if (l.pattern?.rule && f.rule && check !== 'review' && l.pattern.rule === f.rule) return l;
    // Three meaningful words at least, so a vague title ("Bug on line 3") never swallows a whole folder.
    if (titleWords(l.pattern?.title).size >= 3 && titleSimilarity(l.pattern.title, f.title) >= SIMILAR) return l;
  }
  return null;
}

export const learningId = (check, fp, title, path) => createHash('sha1').update(`${check}\u0000${fp ?? ''}\u0000${title}\u0000${path}`).digest('hex').slice(0, 8);

/** A learning from a dismissed finding. */
export function learningFrom(f, reason, { by = null, at = new Date().toISOString() } = {}) {
  const check = norm(f.check), path = pathPattern(f.file);
  return {
    id: learningId(check, f.id, f.title, path), check,
    pattern: { title: f.title ?? '', path, ...(f.rule && check !== 'review' ? { rule: f.rule } : {}) },
    reason, by, at, fingerprint: f.id ?? null,
  };
}

/** The learnings in a repository (.wrkr/learnings.json: a list, or { version, learnings }). read: settingsText, where they decide what counts. */
export function readLearnings(root, read = readProject) {
  let data;
  try { data = JSON.parse(read(root, LEARNINGS_FILE)); } catch { return []; }
  const list = Array.isArray(data) ? data : Array.isArray(data?.learnings) ? data.learnings : [];
  return list.filter((l) => l && typeof l === 'object' && typeof l.reason === 'string' && l.reason && (l.pattern?.title || l.pattern?.rule || l.fingerprint))
    .map((l) => ({ ...l, check: norm(l.check), pattern: { path: '**', ...l.pattern } }));
}

function write(root, learnings) {
  // .wrkr/ is local state (runs, raw reports) except the learnings, which are committed.
  const ignore = join(root, '.wrkr', '.gitignore');
  if (!existsSync(ignore)) writeProject(root, ignore, '# local wrkr state; the learnings are shared with your team and CI\n*\n!.gitignore\n!learnings.json\n');
  writeProject(root, LEARNINGS_FILE, `${JSON.stringify({ version: 1, learnings }, null, 2)}\n`);
}

/** Adds (or replaces) the learning for a finding; returns it. */
export function addLearning(root, finding, reason, opts = {}) {
  const l = learningFrom(finding, reason, opts);
  write(root, [...readLearnings(root).filter((x) => x.id !== l.id), l]);
  return l;
}

/** Picks a learning by its number in the listing or by (a prefix of) its id. */
export function pickLearning(learnings, key) {
  const k = String(key ?? '').trim().replace(/^#/, '');
  if (/^\d{1,3}$/.test(k)) return learnings[Number(k) - 1] ?? null;
  if (k.length < 4) return null;
  const found = learnings.filter((l) => String(l.id).startsWith(k));
  return found.length === 1 ? found[0] : null;
}

export function deleteLearning(root, key) {
  const all = readLearnings(root);
  const l = pickLearning(all, key);
  if (!l) return null;
  write(root, all.filter((x) => x !== l));
  return l;
}

/**
 * Marks the findings of runs that match a learning: { dismissed: true, learned: { id, reason } }.
 * Returns how many matched.
 */
export function applyLearnings(findings, learnings) {
  let n = 0;
  if (!learnings.length) return n;
  for (const f of findings) {
    if (f.dismissed) continue;
    const l = matchLearning(f, learnings);
    if (l) { f.dismissed = true; f.learned = { id: l.id, reason: l.reason }; n++; }
  }
  return n;
}

const LABEL = { review: 'Code review', security: 'Security', accessibility: 'Accessibility', agent_readiness: 'Agent readiness', verify: 'Test & verify' };

/** `wrkr learnings`: the list, for people. */
export function learningsText(learnings) {
  if (!learnings.length) return `No learnings yet. \`wrkr dismiss <id> "<reason>"\` adds one to ${LEARNINGS_FILE}; commit it to share it with your team and CI.`;
  return [`${learnings.length} learning${learnings.length === 1 ? '' : 's'} in ${LEARNINGS_FILE} (findings that match are skipped):`,
    ...learnings.map((l, i) => `  ${i + 1}. ${LABEL[l.check] ?? l.check}: ${l.pattern.rule ? `rule ${l.pattern.rule}` : `"${l.pattern.title}"`} in ${l.pattern.path}: ${l.reason}${l.by ? ` (${l.by})` : ''}  [${l.id}]`),
    '', 'Delete one with: wrkr learnings delete <number>'].join('\n');
}

export const hasLearnings = (root) => existsSync(join(root, LEARNINGS_FILE));
