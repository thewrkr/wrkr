// Optional repo config: .wrkr.yml (or .wrkr.yaml / .wrkr.json) at the repo root.
// Every key is optional; zero config is the default.
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { FILES, settingsText } from '../../../config/index.js';

export const DEFAULTS = {
  minConfidence: 0.4,   // drop findings below this
  minSeverity: 'low',   // low | medium | high | critical
  maxFindings: 0,       // 0 = no cap
  ignore: [],           // globs never reviewed
  bloat: true,          // run bloat detection
  craft: true,          // craft suggestions (naming, duplication, over-abstraction, dead code, patterns, control flow, missing tests)
  craftMax: 5,          // at most this many craft suggestions per pull request
  craftMinConfidence: 0.7, // craft suggestions below this are dropped (precision first)
  skeptic: true,        // second-pass refutation of findings
  lens: false,          // extra review pass with a data-flow/error/concurrency/contract lens (+35% cost; no held-out gain)
  checker: 'fresh',     // independent fresh-context check ('fresh', default) or the skeptic in the same conversation ('turn')
  ensemble: 3,          // independent deep passes per unit (Opus, Opus reverse order, Sonnet); 2+ agree = kept, the rest go to the fresh checker; 1 = single pass
  hints: true,          // static hints (security engine, ruff, oxlint, when installed) for the model to confirm or drop
  learningsMode: 'retrieve', // dismissed-finding learnings: 'retrieve' per unit (default) or 'all' in the overview
  learningsFilter: true, // drop findings similar to ones the team dismissed
  effort: 'high',       // deep reviewer effort
  contextTokens: 24000, // context budget per unit
  unitTokens: 18000,    // diff size per unit
  failOn: 'none',       // CI gate: none | critical | high | medium | low
  rules: [],            // extra instructions for the reviewer, e.g. "All SQL goes through db/query.ts"
  verify: null,         // { command: "pytest -x {file}" } enables running repro tests with --verify
};

/** The repository's learnings (.wrkr/learnings.json): findings its team dismissed, as { check, pattern: { title, path }, reason }. */
export function loadLearnings(root) {
  try {
    const data = JSON.parse(settingsText(root, '.wrkr/learnings.json'));
    return (Array.isArray(data) ? data : data?.learnings || []).filter((x) => x && typeof x === 'object');
  } catch { return []; }
}

export function loadConfig(root, explicit) {
  const cfg = readConfig(root, explicit);
  const learned = [...(Array.isArray(cfg.learnings) ? cfg.learnings : []), ...(root ? loadLearnings(root) : [])];
  return { ...cfg, learnings: learned };
}

function readConfig(root, explicit) {
  for (const f of explicit ? [explicit] : FILES) {
    const p = explicit ?? path.join(root, f), raw = !explicit ? settingsText(root, f) : fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (raw === null) continue;
    const data = p.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw);
    const review = data && (data.review || data);
    return { ...DEFAULTS, ...camel(review || {}), _path: p };
  }
  return { ...DEFAULTS };
}

function camel(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k.replace(/[_-](\w)/g, (_, c) => c.toUpperCase())] = v;
  return out;
}

export function globToRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(p, globs) {
  return (globs || []).some((g) => globToRe(g).test(p) || globToRe(`**/${g}`).test(p));
}
