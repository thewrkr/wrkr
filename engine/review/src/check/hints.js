// Static hints for the review: our security engine and the repo's linters, run on the
// changed files only and kept to the lines the change adds. They are leads, not findings:
// the model confirms each one in the code (and writes it up) or drops it.
//
// Tools are found on PATH or through env: WRKR_SECURITY_BIN (the wrkr security engine),
// WRKR_RUFF (ruff), WRKR_OXLINT (oxlint). A missing tool is skipped, never an error.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { addedLines } from '../source/diff.js';
import { ofProject, projectFile, startArgs, which } from '../../../project.js';

const PY = /\.pyi?$/;
const JS = /\.(m?[jt]sx?|cjs|cts|mts)$/;
const NEAR = 2; // a hint may sit up to this many lines from an added line (multi-line statements)

function exe(envName, name, root) {
  if (process.env[envName]) return fs.existsSync(process.env[envName]) ? process.env[envName] : null;
  return which(name, process.env, (p) => !ofProject(path.dirname(p), path.basename(p), root));
}

function runJSON(bin, args, root, timeoutMs) {
  const r = spawnSync(...startArgs(bin, args, { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 28 }));
  if (r.error || !r.stdout) return { json: null, ms: 0, error: r.error ? String(r.error.message || r.error) : (r.stderr || '').slice(0, 200) };
  try { return { json: JSON.parse(r.stdout) }; } catch { return { json: null, error: 'not JSON' }; }
}

const asFile = (f) => `./${f}`; // (a file may be called --config=x.js)
const rel = (root, f) => path.relative(root, path.resolve(root, f)).split(path.sep).join('/');

/** Security engine findings on the changed files (no dependency lookup, no network). */
function security(root, paths, timeoutMs) {
  const bin = exe('WRKR_SECURITY_BIN', 'wrkr-security', root);
  if (!bin || !paths.length) return [];
  const { json } = runJSON(bin, ['--json', '--offline', '--no-deps', '--no-secrets', '--path', '.', '--files', paths.join(',')], root, timeoutMs);
  return (json?.findings || []).map((f) => ({
    source: 'wrkr-security', rule: f.cwe || f.rule || f.check || 'security', file: rel(root, f.file || ''), line: f.line || f.startLine || 0,
    message: [f.title || f.message, f.attack && `Attack: ${f.attack}`].filter(Boolean).join(' ').slice(0, 400),
  }));
}

/** ruff with correctness rules only (pyflakes, bugbear, syntax and pylint errors); the repo's style config is ignored. */
function ruff(root, paths, timeoutMs) {
  const bin = exe('WRKR_RUFF', 'ruff', root);
  const py = paths.filter((p) => PY.test(p));
  if (!bin || !py.length) return [];
  const { json } = runJSON(bin, ['check', '--isolated', '--no-cache', '--exit-zero', '--output-format', 'json', '--select', 'F,B,E9,PLE', ...py.map(asFile)], root, timeoutMs);
  return (json || []).map((x) => ({ source: 'ruff', rule: x.code || 'ruff', file: rel(root, x.filename), line: x.location?.row || 0, message: x.message }));
}

/** oxlint's correctness category (its default) on changed JS/TS files, with our empty config: the repo's own can name plugins, which are programs. */
const OWN_CONFIG = fileURLToPath(new URL('./oxlint.json', import.meta.url));
function oxlint(root, paths, timeoutMs) {
  const bin = exe('WRKR_OXLINT', 'oxlint', root);
  const js = paths.filter((p) => JS.test(p));
  if (!bin || !js.length) return [];
  const { json } = runJSON(bin, ['--config', OWN_CONFIG, '--format', 'json', ...js.map(asFile)], root, timeoutMs);
  const list = Array.isArray(json) ? json : json?.diagnostics || [];
  return list.map((d) => ({
    source: 'oxlint', rule: d.code || 'oxlint', file: rel(root, d.filename || ''),
    line: d.labels?.[0]?.span?.line || d.line || 0, message: d.message,
  }));
}

/**
 * Hints for the changed files, kept to added lines (± NEAR). Needs the working tree at
 * the reviewed head (the tools read files from disk). Returns { hints, sources, ms }.
 */
export function collectHints({ root, files, cfg = {} }) {
  const t0 = Date.now();
  const timeoutMs = cfg.hintTimeoutMs || 90000;
  const paths = files.filter((f) => f.status !== 'deleted').map((f) => f.path).filter((p) => projectFile(root, p));
  const off = new Set([].concat(cfg.hintsOff || []));
  const raw = [
    ...(off.has('security') ? [] : security(root, paths, timeoutMs)),
    ...(off.has('ruff') ? [] : ruff(root, paths, timeoutMs)),
    ...(off.has('oxlint') ? [] : oxlint(root, paths, timeoutMs)),
  ];
  const added = new Map(files.map((f) => [f.path, addedLines(f)]));
  const seen = new Set();
  const hints = [];
  for (const h of raw) {
    const lines = added.get(h.file);
    if (!lines || !h.line) continue;
    let ok = false;
    for (let d = -NEAR; d <= NEAR && !ok; d++) ok = lines.has(h.line + d);
    if (!ok) continue;
    const k = `${h.file}:${h.line}:${h.rule}`;
    if (seen.has(k)) continue;
    seen.add(k);
    hints.push(h);
  }
  return { hints: hints.slice(0, cfg.maxHints || 40), sources: [...new Set(raw.map((h) => h.source))], raw: raw.length, ms: Date.now() - t0 };
}

/** The hints for one review unit, as text for the prompt ('' when there are none). */
export function hintsText(hints, unitFiles) {
  const mine = new Set(unitFiles.map((f) => f.path));
  const xs = hints.filter((h) => mine.has(h.file)).slice(0, 15);
  if (!xs.length) return '';
  return `\n\nSTATIC HINTS (from our security engine and linters, on lines this change adds; they are often wrong):\n${xs.map((h) => `- ${h.file}:${h.line} [${h.source} ${h.rule}] ${h.message}`).join('\n')}\nTreat each hint as a lead, not a finding. Report it only if you confirm in the code that it is a real defect this change introduces, written up like any other finding with its scenario. Drop style, unused-import and naming hints unless they break something.`;
}
