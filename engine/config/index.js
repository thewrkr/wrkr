// @thewrkr/config: the one reader of .wrkr.yml (version 1), used by the CLI, review,
// security and the server.
//   loadConfig(root)      find and read .wrkr.yml / .wrkr.yaml / .wrkr.json / .github/wrkr.yml
//   parseConfig(text)     { config, effective, dialect, warnings, errors }
//   migrate(text)         the same settings written as version 1
//   validate(value)       problems against the JSON Schema (wrkr-v1.schema.json)
// A real YAML parser (indentation matters: `security:\n  fail_on: high` is security's
// fail_on, never a top-level one). Old formats are still read, with a deprecation warning:
//   flat     the accessibility CLI's `url: ...`, `fail_on: fail`, `mode: cloud`, `review_bin: ...`
//   review   the review tool's `review:` keys (minSeverity, skeptic, ignore, verify, ...)
//   security the security tool's `security:` keys (ignore paths, dependencies: false, ...)
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import YAML from 'yaml';
import { readProject } from '../project.js';

export const SCHEMA = JSON.parse(readFileSync(new URL('./wrkr-v1.schema.json', import.meta.url), 'utf8'));
export const SCHEMA_URL = SCHEMA.$id;
export const FILES = ['.wrkr.yml', '.wrkr.yaml', '.wrkr.json', '.github/wrkr.yml'];
export const CHECKS = ['review', 'security', 'accessibility', 'agent_readiness', 'verify'];

// ---- validation (the subset of JSON Schema the schema file uses) ----

function resolveRef(s) {
  if (!s?.$ref) return s;
  const name = s.$ref.replace('#/$defs/', '');
  return { ...SCHEMA.$defs[name], ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== '$ref')) };
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
function typeOk(t, v) {
  if (t === 'integer') return Number.isInteger(v);
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  return typeOf(v) === t;
}

/** Problems with a value against the schema: [{ path: ['review','fail_on'], message, level }]. */
export function validate(value, schema = SCHEMA, path = []) {
  const s = resolveRef(schema);
  const out = [];
  const at = path.length ? path.join('.') : 'the file';
  if (s.const !== undefined && value !== s.const) out.push({ path, level: 'error', message: `${at} must be ${JSON.stringify(s.const)}` });
  if (s.enum && !s.enum.includes(value)) out.push({ path, level: 'error', message: `${at} must be one of ${s.enum.join(', ')} (got ${JSON.stringify(value)})` });
  if (s.type && !typeOk(s.type, value)) { out.push({ path, level: 'error', message: `${at} must be ${s.type === 'array' ? 'a list' : s.type === 'object' ? 'a section of keys' : `a ${s.type}`} (got ${JSON.stringify(value)})` }); return out; }
  if (typeof value === 'number') {
    if (s.minimum !== undefined && value < s.minimum) out.push({ path, level: 'error', message: `${at} must be at least ${s.minimum}` });
    if (s.maximum !== undefined && value > s.maximum) out.push({ path, level: 'error', message: `${at} must be at most ${s.maximum}` });
  }
  if (typeof value === 'string') {
    if (s.pattern && !new RegExp(s.pattern).test(value)) out.push({ path, level: 'error', message: `${at} does not look right (${JSON.stringify(value)})` });
    if (s.format === 'uri') { try { new URL(value); } catch { out.push({ path, level: 'error', message: `${at} must be a full URL (got ${JSON.stringify(value)})` }); } }
  }
  if (Array.isArray(value) && s.items) value.forEach((v, i) => out.push(...validate(v, s.items, [...path, i])));
  if (typeOf(value) === 'object' && (s.properties || s.additionalProperties === false)) {
    for (const r of s.required ?? []) if (!(r in value)) out.push({ path, level: 'error', message: `${at} needs ${r}` });
    for (const [k, v] of Object.entries(value)) {
      if (s.properties?.[k]) out.push(...validate(v, s.properties[k], [...path, k]));
      else if (s.additionalProperties === false) out.push({ path: [...path, k], level: 'warning', message: `unknown key ${[...path, k].join('.')} (ignored)` });
    }
  }
  return out;
}

// ---- defaults ----

function defaultsOf(schema) {
  const s = resolveRef(schema);
  if (s.properties) {
    const o = {};
    for (const [k, p] of Object.entries(s.properties)) {
      const d = defaultsOf(p);
      if (d !== undefined) o[k] = d;
    }
    return Object.keys(o).length ? o : undefined;
  }
  return s.default === undefined ? undefined : structuredClone(s.default);
}
export const DEFAULTS = defaultsOf(SCHEMA);

/** The file's values over the defaults (sections merged key by key; lists replace). */
export function withDefaults(cfg = {}) {
  const out = structuredClone(DEFAULTS);
  for (const [k, v] of Object.entries(cfg)) {
    out[k] = typeOf(v) === 'object' && typeOf(out[k]) === 'object' ? { ...out[k], ...v } : v;
  }
  out.version = 1;
  return out;
}

// ---- old formats ----

const FLAT = ['url', 'app', 'pages', 'fail_on', 'mode', 'review_bin', 'security_bin'];
const camelToSnake = (k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replace(/-/g, '_');
const REVIEW_LEGACY = ['min_confidence', 'min_severity', 'max_findings', 'ignore', 'bloat', 'skeptic', 'lens', 'checker', 'effort', 'context_tokens', 'unit_tokens', 'fail_on', 'rules', 'verify'];
const SECURITY_LEGACY = ['ignore', 'disable_rules', 'min_severity', 'fail_on', 'include_tests', 'dependencies', 'secrets'];
const gate = (v) => (v === 'none' ? 'never' : v);

function reviewFromLegacy(src, unmapped, prefix) {
  const r = {};
  const v1 = SCHEMA.properties.review.properties;
  for (const [k0, v] of Object.entries(src)) {
    const k = camelToSnake(k0);
    if (k === 'ignore') r.ignore_paths = v;
    else if (k === 'fail_on') r.fail_on = gate(v);
    else if (k === 'verify') { if (v == null) continue; r.verify_command = typeof v === 'string' ? v : v.command; }
    else if (v1[k]) r[k] = v;
    else unmapped.push(`${prefix}${k0}`);
  }
  return r;
}

function securityFromLegacy(src, unmapped) {
  const s = {};
  const v1 = SCHEMA.properties.security.properties;
  const off = [];
  for (const [k, v] of Object.entries(src)) {
    if (k === 'ignore') {
      for (const x of [].concat(v ?? [])) {
        if (typeof x === 'string') (s.ignore_paths ??= []).push(x);
        else (s.ignore ??= []).push(x);
      }
    } else if (k === 'dependencies' || k === 'secrets') { if (v === false) off.push(k); }
    else if (k === 'fail_on') s.fail_on = gate(v);
    else if (v1[k]) s[k] = v;
    else unmapped.push(`security.${k}`);
  }
  if (off.length) s.scanners = (s.scanners ?? ['dependencies', 'secrets', 'code']).filter((x) => !off.includes(x));
  return s;
}

/** Which old formats a file without `version: 1` uses. */
export function detectDialect(data) {
  if (data?.version === 1) return 'v1';
  if (!data || typeOf(data) !== 'object') return 'empty';
  const found = [];
  if (FLAT.some((k) => k in data && typeOf(data[k]) !== 'object')) found.push('flat');
  const rv = typeOf(data.review) === 'object' ? data.review : null;
  const topReview = Object.keys(data).filter((k) => !FLAT.includes(k) && REVIEW_LEGACY.includes(camelToSnake(k)) && !(k in SCHEMA.properties));
  if ((rv && Object.keys(rv).some((k) => k !== camelToSnake(k) || ['ignore', 'verify', 'min_confidence', 'skeptic', 'bloat', 'checker', 'effort', 'context_tokens', 'unit_tokens', 'max_findings', 'min_severity', 'rules'].includes(k) || rv.fail_on === 'none')) || topReview.length) found.push('review');
  const sv = typeOf(data.security) === 'object' ? data.security : null;
  if (sv && Object.keys(sv).some((k) => ['dependencies', 'secrets', 'disable_rules', 'min_severity', 'include_tests'].includes(k) || (k === 'ignore' && [].concat(sv.ignore).some((x) => typeof x === 'string')) || (k === 'fail_on' && sv.fail_on === 'none'))) found.push('security');
  return found.length ? found.join('+') : 'unversioned';
}

/** A file without `version: 1`, as version 1. unmapped: keys with no home (should be none). */
export function fromLegacy(data) {
  const out = { version: 1 };
  const unmapped = [];
  if (!data || typeOf(data) !== 'object') return { config: out, unmapped };
  const put = (sec, obj) => { if (Object.keys(obj).length) out[sec] = { ...(out[sec] ?? {}), ...obj }; };
  for (const [k, v] of Object.entries(data)) {
    if (k === 'version') continue;
    if (FLAT.includes(k) && typeOf(v) !== 'object') {
      if (v === null || v === '') continue;
      if (k === 'url') { put('accessibility', { urls: [String(v)] }); put('agent_readiness', { url: String(v) }); }
      else if (k === 'app') put('accessibility', { app: String(v) });
      else if (k === 'pages') put('accessibility', { pages: Number(v) });
      else if (k === 'fail_on') put('accessibility', { fail_on: gate(v) });
      else if (k === 'mode') out.where = v;
      else if (k === 'review_bin') put('review', { bin: String(v) });
      else if (k === 'security_bin') put('security', { bin: String(v) });
    } else if (k === 'review' && typeOf(v) === 'object') put('review', reviewFromLegacy(v, unmapped, 'review.'));
    else if (k === 'security' && typeOf(v) === 'object') put('security', securityFromLegacy(v, unmapped));
    else if (k === 'verify' && typeOf(v) === 'object' && 'command' in v) put('review', { verify_command: v.command });
    else if (k in SCHEMA.properties) out[k] = typeOf(v) === 'object' && typeOf(out[k]) === 'object' ? { ...out[k], ...v } : v;
    else if (REVIEW_LEGACY.includes(camelToSnake(k))) put('review', reviewFromLegacy({ [k]: v }, unmapped, ''));
    else unmapped.push(k);
  }
  return { config: out, unmapped };
}

// ---- reading ----

function lineOf(doc, lc, path) {
  let node = doc.contents;
  let line = null;
  for (const seg of path) {
    if (YAML.isMap(node)) {
      const pair = node.items.find((p) => (YAML.isScalar(p.key) ? p.key.value : p.key) === seg);
      if (!pair) break;
      if (pair.key?.range) line = lc.linePos(pair.key.range[0]).line;
      node = pair.value;
    } else if (YAML.isSeq(node)) {
      node = node.items[seg];
      if (node?.range) line = lc.linePos(node.range[0]).line;
    } else break;
  }
  return line;
}

/**
 * Read the text of a config file.
 * config: the file as version 1 (old formats converted); effective: with the defaults;
 * warnings/errors: [{ line, message }] (line from 1, null when not known).
 */
export function parseConfig(text, { file = '.wrkr.yml' } = {}) {
  const warnings = [];
  const errors = [];
  let data;
  let doc = null;
  const lc = new YAML.LineCounter();
  if (/\.json$/i.test(file)) {
    try { data = JSON.parse(text); } catch (e) { errors.push({ line: null, message: `${file} is not valid JSON: ${e.message}` }); data = {}; }
  } else {
    doc = YAML.parseDocument(text, { lineCounter: lc, prettyErrors: false });
    for (const e of doc.errors) errors.push({ line: e.linePos?.[0]?.line ?? null, message: `${file} is not valid YAML: ${e.message.split('\n')[0]}` });
    for (const w of doc.warnings) warnings.push({ line: w.linePos?.[0]?.line ?? null, message: w.message.split('\n')[0] });
    data = doc.errors.length ? {} : doc.toJS() ?? {};
  }
  if (typeOf(data) !== 'object') { errors.push({ line: 1, message: `${file} must be a set of keys (got ${typeOf(data)})` }); data = {}; }
  const dialect = detectDialect(data);
  let config = data;
  if (dialect !== 'v1' && dialect !== 'empty') {
    const m = fromLegacy(data);
    config = m.config;
    for (const k of m.unmapped) warnings.push({ line: doc ? lineOf(doc, lc, k.split('.')) : null, message: `unknown key ${k} (ignored)` });
    if (dialect === 'unversioned') warnings.push({ line: 1, message: `${file} has no "version: 1" line; read as version 1. Add it, or run \`wrkr config migrate\`.` });
    else warnings.push({ line: 1, message: `${file} uses an old format (${dialect}); it still works for now. Run \`wrkr config migrate\` to rewrite it as version 1.` });
  }
  if (dialect === 'empty') config = {};
  for (const p of validate(dialect === 'empty' ? {} : config)) {
    // Lines point into the original file: for a converted file only v1 paths can be found.
    const entry = { line: doc && p.path.length ? lineOf(doc, lc, p.path) : null, message: p.message };
    (p.level === 'warning' ? warnings : errors).push(entry);
  }
  const conflicts = aiConflicts(config);
  for (const p of conflicts) errors.push({ line: doc ? lineOf(doc, lc, p.path) : null, message: p.message });
  if (errors.length) {
    // Bad values are left out, never half-applied: the rest of the file still counts.
    const before = config;
    config = dropPaths(config, [...validate(config).filter((p) => p.level === 'error').map((p) => p.path), ...conflicts.map((p) => p.path)]);
    // A broken ai.allow / ai.agents never falls back to "everything": it allows nothing until fixed.
    for (const k of ['allow', 'agents']) {
      if (before?.ai && k in before.ai && !Array.isArray(config.ai?.[k])) {
        config.ai = { ...(config.ai ?? {}), [k]: [] };
        errors.push({ line: doc ? lineOf(doc, lc, ['ai', k]) : null, message: `ai.${k} must be a list; until it is fixed no ${k === 'allow' ? 'AI source' : 'agent'} is allowed` });
      }
    }
  }
  return { file, dialect, config, effective: withDefaults(stripUnknown(config)), warnings, errors };
}

function dropPaths(cfg, paths) {
  const c = structuredClone(cfg);
  // Later list items first, so removing one never shifts the next.
  const ordered = [...paths].sort((a, b) => (typeof a.at(-1) === 'number' && typeof b.at(-1) === 'number' ? b.at(-1) - a.at(-1) : 0));
  for (const p of ordered) {
    if (!p.length) continue;
    let o = c;
    for (const seg of p.slice(0, -1)) o = o?.[seg];
    if (o && typeof o === 'object') { if (Array.isArray(o)) o.splice(p.at(-1), 1); else delete o[p.at(-1)]; }
  }
  return c;
}

function stripUnknown(cfg, schema = SCHEMA) {
  const s = resolveRef(schema);
  if (typeOf(cfg) !== 'object' || !s.properties) return cfg;
  const out = {};
  for (const [k, v] of Object.entries(cfg)) if (s.properties[k]) out[k] = stripUnknown(v, s.properties[k]);
  return out;
}

/** The repo's config file, or null. */
export function findConfigFile(root) {
  return FILES.map((f) => join(root, f)).find((f) => existsSync(f)) ?? null;
}

const NONE = () => ({ file: null, dialect: 'none', config: {}, effective: withDefaults({}), warnings: [], errors: [] });

/**
 * The text of one of the repo's settings files, null when there is none: the only way wrkr reads them.
 * ref (default WRKR_CONFIG_REF): the file as committed at that git ref instead of the working tree.
 * CI sets it to the pull request's base branch, so a pull request cannot loosen its own settings
 * (ai.allow above all). A ref that cannot be read throws: never a silent fallback.
 */
export function settingsText(root, file, ref = process.env.WRKR_CONFIG_REF || null) {
  if (!ref) return existsSync(join(root, file)) ? readProject(root, file) : null;
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  if (git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status !== 0) {
    throw new Error(`Cannot read ${file} from ${ref}: that git ref is not here (fetch it first).`);
  }
  const r = git(['show', `${ref}:./${file}`]);
  return r.status === 0 ? r.stdout : null;
}

/** Read the repo's config: parseConfig of the first file found (settingsText), or the defaults. */
export function loadConfig(root, { ref = process.env.WRKR_CONFIG_REF || null } = {}) {
  const at = ref ? { ref } : {};
  for (const f of FILES) {
    const text = settingsText(root, f, ref);
    if (text !== null) return { ...parseConfig(text, { file: ref ? f : join(root, f) }), ...at };
  }
  return { ...NONE(), ...at };
}

// ---- the AI policy a repository sets ----

export const AI_SOURCES = ['agent', 'key', 'endpoint', 'credits'];

/**
 * The file's AI rules: { sources, agents|null }. sources never lists 'none' (no AI is always
 * allowed); agents null means any agent.
 */
export function aiPolicy(effective) {
  const ai = effective?.ai ?? {};
  const sources = Array.isArray(ai.allow) ? AI_SOURCES.filter((s) => ai.allow.includes(s)) : [...AI_SOURCES];
  const agents = Array.isArray(ai.agents) ? [...new Set(ai.agents)] : null;
  return { sources, agents };
}

/** ai.source / ai.agent that ai.allow / ai.agents rule out: errors a person must fix. */
function aiConflicts(cfg) {
  const out = [];
  const ai = cfg?.ai;
  if (!ai || typeOf(ai) !== 'object') return out;
  const p = aiPolicy({ ai });
  if (ai.source && !['auto', 'none'].includes(ai.source) && !p.sources.includes(ai.source)) {
    out.push({ path: ['ai', 'source'], message: `ai.source is ${ai.source}, but ai.allow only allows ${p.sources.join(', ') || 'no AI'}` });
  }
  if (ai.agent && p.agents && !p.agents.includes(ai.agent)) {
    out.push({ path: ['ai', 'agent'], message: `ai.agent is ${ai.agent}, but ai.agents only allows ${p.agents.join(', ') || 'none'}` });
  }
  return out;
}

// ---- writing ----

const ORDER = ['version', 'ai', 'pr', 'paths', 'review', 'security', 'accessibility', 'agent_readiness', 'verify', 'where', 'sync'];

/** A version 1 config as YAML text, in the schema's key order. */
export function toYaml(cfg, { header = '' } = {}) {
  const sorted = {};
  for (const k of ORDER) if (k in cfg) sorted[k] = cfg[k];
  for (const k of Object.keys(cfg)) if (!(k in sorted)) sorted[k] = cfg[k];
  const body = YAML.stringify(sorted, { lineWidth: 0, flowCollectionPadding: false });
  return `# yaml-language-server: $schema=${SCHEMA_URL}\n${header}${body}`;
}

/**
 * The same settings as version 1. changed: false when the file already is version 1.
 * unmapped: keys that had no place (reported, never silently dropped).
 */
export function migrate(text, { file = '.wrkr.yml' } = {}) {
  const r = parseConfig(text, { file });
  if (r.dialect === 'v1' || r.dialect === 'empty') return { changed: false, dialect: r.dialect, text, unmapped: [], errors: r.errors };
  const data = /\.json$/i.test(file) ? JSON.parse(text) : YAML.parse(text);
  const m = fromLegacy(data);
  const header = `# Rewritten as version 1 by \`wrkr config migrate\` (it was the ${r.dialect} format).\n`;
  return { changed: true, dialect: r.dialect, text: toYaml(m.config, { header }), config: m.config, unmapped: m.unmapped, errors: r.errors };
}

/** The fail_on of a check from an effective config ('never' when the check is off). */
export function failOn(effective, check) {
  const c = effective?.[check];
  if (!c || c.enabled === false) return 'never';
  return c.fail_on ?? 'never';
}
