// Repo view for one review: reads files at base/head, parses symbols (cached),
// and answers graph questions lazily (who calls X, where is X defined).
// Lazy + content-addressed means it scales to repos the size of Sentry or Grafana
// without an upfront index, and a second run on the same repo is nearly free.
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { git, showFile, blobIds, grepWord, grepMany, revParse } from './git.js';
import { langOf, pathspecsFor, isGenerated } from './lang.js';
import { SymbolCache, enclosing } from './symbols.js';
import { filesForAI } from '../../../project.js';

export class Repo {
  constructor({ root, base, head, cacheDir }) {
    this.root = root;
    this.base = base; // commit sha
    this.head = head; // commit sha or 'WORKTREE'
    const headCommit = revParse(root, 'HEAD');
    // Read the new side from disk when it is the checked-out commit (fast, no object reads).
    const dirty = head === 'WORKTREE' ? true : false;
    this.headOnDisk = head === 'WORKTREE' || (headCommit === head && !dirty && isClean(root));
    this.cache = new SymbolCache(cacheDir || defaultCacheDir(root));
    this.forAI = filesForAI(root); // what is read here goes to the AI, and the AI may name the file
    this.files = new Map();
    this.grepCache = new Map();
    this.blobs = { base: new Map(), head: new Map() };
  }

  read(file, side = 'head') {
    const k = `${side}:${file}`;
    if (this.files.has(k)) return this.files.get(k);
    let src = null;
    if (side === 'head' && this.headOnDisk) {
      try { src = this.forAI.read(file); } catch { src = null; }
    } else {
      src = showFile(this.root, side === 'head' ? this.head : this.base, file);
    }
    if (src && src.length > 2_000_000) src = null; // generated/minified, skip
    if (src && src.includes('\r\n')) src = src.replace(/\r\n/g, '\n'); // CRLF checkouts (Windows autocrlf)
    this.files.set(k, src);
    return src;
  }

  /** What to say of a file the AI named that git does not have yet, or ''. */
  isNew(file) { return this.headOnDisk ? this.forAI.isNew(file) : ''; }

  blobId(file, side) {
    const m = this.blobs[side];
    if (!m.has(file)) {
      if (side === 'head' && this.head === 'WORKTREE') m.set(file, null);
      else {
        const ids = blobIds(this.root, side === 'head' ? this.head : this.base, [file]);
        m.set(file, ids.get(file) || null);
      }
    }
    return m.get(file);
  }

  async symbols(file, side = 'head') {
    const src = this.read(file, side);
    if (src == null) return { symbols: [], imports: [] };
    const lang = langOf(file);
    let key = this.blobId(file, side);
    if (!key || (side === 'head' && this.head === 'WORKTREE')) key = crypto.createHash('sha1').update(src).digest('hex');
    return this.cache.get(key, src, lang);
  }

  async enclosing(file, line, side = 'head', opts) {
    const { symbols } = await this.symbols(file, side);
    return enclosing(symbols, line, opts);
  }

  /** Word references across same-language files at head. */
  refs(word, lang, { maxHits = 300 } = {}) {
    const k = `${word}|${lang}`;
    if (this.grepCache.has(k)) return this.grepCache.get(k);
    const specs = pathspecsFor(lang);
    const ref = this.headOnDisk ? 'WORKTREE' : this.head;
    const hits = grepWord(this.root, ref, word, { pathspecs: specs, maxHits }).filter((h) => !isGenerated(h.file));
    this.grepCache.set(k, hits);
    return hits;
  }

  /**
   * Batch reference search: one git grep pass for many words (instead of one
   * pass per word). On repos the size of Sentry this is the difference between
   * seconds and minutes.
   */
  async prefetch(words, lang) {
    const want = [...new Set(words)].filter((w) => w && /^[A-Za-z_$][\w$]*$/.test(w) && w.length >= 3 && !this.grepCache.has(`${w}|${lang}`));
    if (!want.length) return;
    const ref = this.headOnDisk ? 'WORKTREE' : this.head;
    const specs = pathspecsFor(lang);
    for (let i = 0; i < want.length; i += 120) {
      const chunk = want.slice(i, i + 120);
      const lines = await grepMany(this.root, ref, chunk, specs);
      const per = new Map(chunk.map((w) => [w, []]));
      const re = new RegExp(`(?<![\\w$])(${chunk.map((w) => w.replace(/[$]/g, '\\$')).join('|')})(?![\\w$])`, 'g');
      for (const h of lines) {
        if (isGenerated(h.file)) continue;
        const seen = new Set();
        for (const m of h.text.matchAll(re)) {
          if (seen.has(m[1])) continue;
          seen.add(m[1]);
          const arr = per.get(m[1]);
          if (arr && arr.length <= 400) arr.push(h);
        }
      }
      for (const [w, arr] of per) this.grepCache.set(`${w}|${lang}`, arr);
    }
  }

  /** Definitions of `name` (symbols whose name matches) across the files that mention it. */
  async definitions(name, lang, { limit = 3, preferFiles = [] } = {}) {
    const hits = this.refs(name, lang);
    if (hits.length > 250) return []; // too common to be a useful anchor
    const files = [...new Set(hits.map((h) => h.file))];
    files.sort((a, b) => (preferFiles.includes(b) ? 1 : 0) - (preferFiles.includes(a) ? 1 : 0));
    const out = [];
    for (const f of files.slice(0, 40)) {
      const { symbols } = await this.symbols(f, 'head');
      for (const s of symbols) if (s.name === name) out.push({ file: f, ...s });
      if (out.length >= limit) break;
    }
    return out;
  }

  slice(file, start, end, side = 'head') {
    const src = this.read(file, side);
    if (src == null) return '';
    return src.split('\n').slice(Math.max(0, start - 1), end).join('\n');
  }
}

function isClean(root) {
  const out = git(root, ['status', '--porcelain', '--untracked-files=no'], { allowFail: true });
  return out !== null && out.trim() === '';
}

function defaultCacheDir(root) {
  // Keyed by blob id, so one cache serves every repo and branch on the machine.
  // Kept outside the checkout so it never shows up in `git status`.
  void root;
  if (process.env.WRKR_CACHE_DIR) return path.join(process.env.WRKR_CACHE_DIR, 'symbols');
  const base = process.env.XDG_CACHE_HOME || (process.platform === 'win32' ? process.env.LOCALAPPDATA : null) || path.join(os.homedir(), '.cache');
  return path.join(base || os.tmpdir(), 'wrkr', 'symbols');
}
