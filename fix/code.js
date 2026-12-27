// `wrkr fix` for code review and security findings (the accessibility fixer is fix/index.js).
//
// One path for the command line and the MCP tool `fix`:
//   1. the finding (an id from the latest reports, or every finding of a report.json);
//   2. a patch from the user's own AI: their coding agent over ACP first (--agent claude), else
//      their key or endpoint. The model gets the finding and the files and answers with exact
//      edits plus, when it can, a small test that shows the problem;
//   3. proof, on a copy of the repository (the working tree is never touched here):
//        - the repro test fails before the edits and passes after them,
//        - security: the finding fires on a scan of the copy before, and not after,
//        - the build and the typecheck (when the project has them) are green after, as before;
//      a failed proof goes back to the model once, with what failed;
//   4. one of three labels: proven, generated but not proven (with why), or suggestion (no
//      patch: the advice only);
//   5. the diff; the caller applies it to the working tree only after a yes (or --yes in CI,
//      which applies proven fixes only).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownPlace, projectEnv, projectFile } from '../engine/project.js';

export const LABEL = { proven: 'proven', unproven: 'generated but not proven', suggestion: 'suggestion' };
const CODE_AREAS = ['review', 'security', 'verify'];

// ---------------------------------------------------------------- findings

/** Findings of a wrkr.check/v1, a wrkr.report/v1, a tool's own JSON or a .wrkr/latest/<area>.json, each with its area. */
export function findingsOf(report) {
  if (!report || typeof report !== 'object') return [];
  if (Array.isArray(report)) return report.flatMap(findingsOf);
  if (Array.isArray(report.reports)) return report.reports.flatMap(findingsOf);
  if (Array.isArray(report.runs)) return report.runs.flatMap(findingsOf); // wrkr.check/v1 (wrkr check|review|security --json)
  // A run keeps the tool's own report in `result` (dependency details, unreachable ones): prefer it.
  const body = report.result && Array.isArray(report.result.findings) ? report.result : report;
  const area = report.check ?? report.area ?? body.check ?? guessArea(body);
  const list = [...(body.findings ?? []), ...(body.details?.unreachable ?? [])];
  return list.filter((f) => f && typeof f === 'object').map((f) => ({ area: f.check ?? area, finding: withDependency(f) }));
}

const ECOSYSTEM = { 'package.json': 'npm', 'package-lock.json': 'npm', 'yarn.lock': 'npm', 'pnpm-lock.yaml': 'npm', 'requirements.txt': 'PyPI', 'pyproject.toml': 'PyPI', 'poetry.lock': 'PyPI', 'go.mod': 'Go', 'Cargo.toml': 'crates.io', 'Cargo.lock': 'crates.io', 'pom.xml': 'Maven', 'build.gradle': 'Maven', 'Gemfile.lock': 'RubyGems', 'composer.json': 'Packagist', 'composer.lock': 'Packagist' };
/** wrkr.report/v1 findings keep only title and fix text: rebuild the dependency ("lodash@4.17.15: GHSA-…", "Upgrade lodash to 4.17.21 or later."). */
function withDependency(f) {
  if (f.dependency || f.rule !== 'vulnerable-dependency') return f;
  const m = /^(.+)@([^:\s]+):\s*(\S+)/.exec(f.title ?? '');
  if (!m) return f;
  const fixed = /\bto\s+v?([0-9][^\s,;]*?)\.?\s+or later/i.exec(f.fix?.description ?? '')?.[1] ?? null;
  const manifest = f.file ?? 'package.json';
  return { ...f, dependency: { package: m[1], version: m[2], advisory: m[3], fixed_in: fixed, manifest, ecosystem: ECOSYSTEM[manifest.split('/').pop()] ?? 'unknown' } };
}

function guessArea(body) {
  const id = body.findings?.[0]?.id ?? '';
  return /^security[:]/.test(id) ? 'security' : /^review[:]/.test(id) ? 'review' : 'review';
}

export function isCodeArea(area) { return CODE_AREAS.includes(area); }

const verParts = (v) => String(v ?? '').split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
export function newerVersion(a, b) {
  if (!a) return b; if (!b) return a;
  const x = verParts(a), y = verParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    if (x[i] === undefined) return b; if (y[i] === undefined) return a;
    return (typeof x[i] === 'number' && typeof y[i] === 'number' ? x[i] > y[i] : String(x[i]) > String(y[i])) ? a : b;
  }
  return a;
}

/**
 * Advisories of one vulnerable package are one fix (one upgrade fixes them all): they become one
 * finding with `group` (every advisory) and the highest fixed-in version.
 */
export function groupDependencies(items) {
  const out = [], byPkg = new Map();
  for (const it of items) {
    const d = it.finding.dependency;
    if (!d?.package) { out.push(it); continue; }
    const key = `${it.area}|${d.manifest}|${d.ecosystem}|${d.package}|${d.version}`;
    let g = byPkg.get(key);
    if (!g) { g = { area: it.area, finding: { ...it.finding, dependency: { ...d }, group: [] } }; byPkg.set(key, g); out.push(g); }
    g.finding.group.push(it.finding);
    g.finding.dependency.fixed_in = newerVersion(g.finding.dependency.fixed_in, d.fixed_in);
  }
  for (const g of byPkg.values()) {
    const f = g.finding, d = f.dependency;
    if (f.group.length > 1) {
      f.title = `${d.package}@${d.version}: ${f.group.length} advisories (${f.group.map((x) => x.dependency.advisory).join(', ')})`;
      f.fix = { description: `Upgrade ${d.package} to ${d.fixed_in} or later (fixes all ${f.group.length}).` };
    }
  }
  return out;
}

/** Does any part of the finding (every advisory of a grouped dependency) still fire? */
export function firing(finding, findings) { return (finding.group ?? [finding]).some((f) => stillThere(f, findings)); }

// ---------------------------------------------------------------- running things

function run(cmd, args, { cwd, timeoutMs = 10 * 60_000, env } = {}) {
  const shell = process.platform === 'win32' && /^(npm|npx|pnpm|yarn)$/.test(cmd);
  const t0 = Date.now();
  // A test runner's own context (NODE_TEST_CONTEXT) would make a child `node --test` report to it and exit 0.
  const e = projectEnv({ CI: '1', FORCE_COLOR: '0', ...env });
  delete e.NODE_TEST_CONTEXT;
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: timeoutMs, shell, windowsHide: true, env: e, maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`;
  return { code: r.status ?? (r.error ? 127 : 1), out: out.slice(-6000), ms: Date.now() - t0 };
}

const show = (cmd, args) => [cmd, ...args].join(' ');

/** The project's own build and typecheck, if it has them. */
export function projectChecks(dir) {
  const checks = [];
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { /* not node */ }
  const s = pkg?.scripts ?? {};
  if (s.build) checks.push({ name: 'build', cmd: 'npm', args: ['run', 'build', '--silent'] });
  if (s.typecheck) checks.push({ name: 'typecheck', cmd: 'npm', args: ['run', 'typecheck', '--silent'] });
  else if (fs.existsSync(path.join(dir, 'tsconfig.json'))) {
    const tsc = path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
    if (fs.existsSync(tsc)) checks.push({ name: 'typecheck', cmd: process.execPath, args: [tsc, '--noEmit', '-p', '.'] });
  }
  if (!checks.some((c) => c.name === 'build') && !pkg) {
    const py = fs.readdirSync(dir).filter((f) => f.endsWith('.py'));
    if (py.length) checks.push({ name: 'build', cmd: pythonBin(), args: ['-m', 'py_compile', ...py] });
  }
  return checks;
}

let pyCache;
function pythonBin() {
  if (pyCache) return pyCache;
  for (const c of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    if (spawnSync(c, ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0) return (pyCache = c);
  }
  return (pyCache = 'python3');
}

/** How a repro test file is run: chosen by its extension, never a command from the model. */
export function testCommand(file, dir) {
  if (/\.(mjs|cjs|js)$/.test(file)) return { cmd: process.execPath, args: ['--test', file] };
  if (/\.py$/.test(file)) {
    const py = pythonBin();
    const hasPytest = spawnSync(py, ['-c', 'import pytest'], { cwd: dir, windowsHide: true }).status === 0;
    return hasPytest ? { cmd: py, args: ['-m', 'pytest', '-q', file] } : { cmd: py, args: [file] };
  }
  return null;
}

// ---------------------------------------------------------------- the test suite

/** The project's whole test suite, if it has one: npm test, or pytest. */
export function suiteCommand(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) return { cmd: 'npm', args: ['test', '--silent'], kind: 'npm' };
  } catch { /* not node */ }
  const has = (f) => fs.existsSync(path.join(dir, f));
  const pyTests = has('pytest.ini') || has('tests') || has('test') && fs.readdirSync(path.join(dir, 'test')).some((f) => f.endsWith('.py'))
    || fs.readdirSync(dir).some((f) => /^test_.*\.py$|_test\.py$/.test(f)) || (has('pyproject.toml') && /\[tool\.pytest/.test(fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8')));
  if (pyTests) return { cmd: pythonBin(), args: ['-m', 'pytest', '-q', '-rf', '-p', 'no:cacheprovider'], kind: 'pytest' };
  return null;
}

/** Counts and the names of failing tests, from node:test (TAP or spec), pytest, jest/vitest or mocha output. */
export function suiteCounts(out) {
  const n = (re) => { let v = null; for (const m of out.matchAll(re)) v = Number(m[1]); return v; };
  const failing = new Set();
  for (const m of out.matchAll(/^not ok \d+ - (.+)$/gm)) failing.add(m[1].trim());
  for (const m of out.matchAll(/^FAILED (\S+)/gm)) failing.add(m[1].trim());
  for (const m of out.matchAll(/^\s*✖ (.+?)(?: \(\d|$)/gm)) failing.add(m[1].trim());
  for (const m of out.matchAll(/^\s*(?:✕|×) (.+?)(?: \(\d|$)/gm)) failing.add(m[1].trim());
  const passed = n(/^# pass (\d+)/gm) ?? n(/ℹ pass (\d+)/gm) ?? n(/(\d+) passed/g) ?? n(/(\d+) passing/g);
  const failed = n(/^# fail (\d+)/gm) ?? n(/ℹ fail (\d+)/gm) ?? n(/(\d+) failed/g) ?? n(/(\d+) failing/g) ?? (passed != null ? failing.size : null);
  return { passed, failed, failing };
}

export function runSuite(dir) {
  const c = suiteCommand(dir);
  if (!c) return null;
  const r = run(c.cmd, c.args, { cwd: dir, timeoutMs: 20 * 60_000 });
  return { ...suiteCounts(r.out), code: r.code, cmd: show(path.basename(c.cmd).replace(/\.exe$/i, ''), c.args), out: r.out };
}

/** Tests unchanged or better: nothing that passed before fails now, and no fewer pass. */
export function suiteWorse(before, after) {
  if (!before || !after) return null;
  const newFail = [...after.failing].filter((t) => !before.failing.has(t));
  if (newFail.length) return `${newFail.length} test(s) fail now that passed before: ${newFail.slice(0, 5).join('; ')}`;
  if (before.passed != null && after.passed != null && after.passed < before.passed) return `${before.passed - after.passed} fewer test(s) pass (${before.passed} → ${after.passed})`;
  if (before.failed != null && after.failed != null && after.failed > before.failed) return `${after.failed - before.failed} more test(s) fail (${before.failed} → ${after.failed})`;
  if (before.code === 0 && after.code !== 0 && after.passed == null) return 'the test suite passed before and fails now';
  return null;
}

// ---------------------------------------------------------------- the copy

const SKIP_DIRS = new Set(['.git', 'node_modules', '.wrkr', 'dist', 'build', '.next', '.nuxt', 'coverage', '__pycache__', '.venv', 'venv']);

function listFiles(root) {
  const g = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  if (g.status === 0) return g.stdout.split('\0').filter((f) => f && !f.split('/').some((p) => SKIP_DIRS.has(p)) && fs.existsSync(path.join(root, f)));
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(r); } else if (e.isFile()) out.push(r);
    }
  };
  walk('');
  return out;
}

/** A copy of the repository's files (node_modules linked, not copied). */
export function copyRepo(root, dest = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-fix-'))) {
  const files = listFiles(root).filter((f) => projectFile(root, f));
  for (const f of files) {
    const to = path.join(dest, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, f), to);
  }
  const nm = path.join(root, 'node_modules');
  if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dest, 'node_modules'), 'junction');
  return { dir: dest, files };
}

/** Remove a copy: the node_modules link first, so nothing is deleted through it. */
export function removeCopy(dir) {
  const nm = path.join(dir, 'node_modules');
  try { if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm); } catch { /* none */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- the model

// Strict JSON schema (the API's structured output needs every object closed and every field required).
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'explanation', 'edits', 'test'],
  properties: {
    kind: { type: 'string', enum: ['patch', 'suggestion'] },
    explanation: { type: 'string' },
    edits: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['file', 'find', 'replace'], properties: { file: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } } },
    },
    test: {
      anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['file', 'content'], properties: { file: { type: 'string' }, content: { type: 'string' } } }],
    },
  },
};

const MAX_FILE = 60_000;

function readSome(dir, rel) {
  try { const s = fs.readFileSync(path.join(dir, rel), 'utf8'); return s.length > MAX_FILE ? `${s.slice(0, MAX_FILE)}\n… (cut at ${MAX_FILE} characters)` : s; } catch { return null; }
}

function findingText(area, f) {
  const dep = f.dependency ? `Dependency: ${f.dependency.package}@${f.dependency.version} in ${f.dependency.manifest} (${f.dependency.ecosystem}), advisor${f.group?.length > 1 ? `ies ${f.group.map((x) => x.dependency?.advisory).join(', ')}` : `y ${f.dependency.advisory}`}; upgrade to ${f.dependency.fixed_in ?? 'a fixed version'} or later` : null;
  return [
    `Check: ${area === 'review' ? 'code review' : area}`,
    `Finding ${f.id}: [${f.severity ?? 'info'}] ${f.title ?? f.rule ?? 'finding'}`,
    f.rule ? `Rule: ${f.rule}${f.cwe ? ` (${f.cwe})` : ''}` : null,
    f.file ? `Where: ${f.file}${f.line ? `:${f.line}${f.endLine && f.endLine !== f.line ? `-${f.endLine}` : ''}` : ''}` : null,
    f.message ? `What: ${f.message}` : null,
    f.evidence ? `Evidence: ${typeof f.evidence === 'string' ? f.evidence : JSON.stringify(f.evidence)}` : null,
    f.attack ? `Attack: ${f.attack}` : null,
    dep,
    f.fix?.description ? `Suggested fix: ${f.fix.description}` : null,
    f.fix?.patch ? `The checking tool proposed this patch (use it if it is right):\n${f.fix.patch}` : null,
    // Several findings in one place are one fix: every one must be gone.
    !f.dependency && f.group?.length > 1 ? `All ${f.group.length} findings to fix here (each must be gone after your change):\n${f.group.map((g) => `- ${g.rule ?? g.title} at ${g.file}${g.line ? `:${g.line}` : ''}: ${g.message ?? g.title ?? ''}`).join('\n')}` : null,
  ].filter(Boolean).join('\n');
}

export function buildPrompt({ area, finding, dir, files, feedback }) {
  const f = finding;
  const shown = new Set();
  const parts = [];
  const add = (rel) => {
    if (!files.includes(rel) || shown.has(rel)) return; // a finding names it: only what the copy was made of
    const s = readSome(dir, rel);
    if (s == null) return;
    shown.add(rel);
    parts.push(`=== ${rel} ===\n${s}`);
  };
  add(f.file);
  if (f.dependency?.manifest) add(f.dependency.manifest);
  add('package.json');
  for (const p of ['pyproject.toml', 'requirements.txt']) if (files.includes(p)) add(p);
  // One existing test file shows the project's test style.
  const testFile = files.find((x) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]s$|(^|\/)test_[^/]+\.py$/.test(x));
  if (testFile) add(testFile);
  const kind = area === 'security' && f.dependency ? 'dependency' : area;
  const testAsk = kind === 'dependency'
    ? 'No test is needed for a dependency upgrade: set "test" to null. Edit the manifest (and its lockfile only if one is shown) to the fixed version.'
    : area === 'security'
      ? 'If the problem can be shown by a small test that needs no network, database or server (for example with a fake db object that records the query and its parameters), write one in "test"; otherwise set "test" to null. The security scan is run again on the changed copy either way.'
      : 'Write a small test in "test" that shows the problem: it must FAIL on the current code and PASS after your edits. Use the language of the file and only the standard library (Node: node:test and node:assert; Python: plain assert or pytest). Put it in a new file (for example test/wrkr-fix-<name>.test.mjs or tests/test_wrkr_fix_<name>.py), importing the code by a relative path.';
  return [
    'You are the fix agent of thewrkr. Fix exactly one finding with the smallest correct change. Do not edit files or run commands yourself: answer with the edits; they are applied and proven on a copy.',
    '',
    findingText(area, f),
    '',
    'Repository files (first 300):',
    files.slice(0, 300).join('\n'),
    '',
    ...parts,
    '',
    'Answer:',
    '- "kind": "patch" with "edits", or "suggestion" with no edits when a safe code change is not possible here (say why in "explanation").',
    '- Each edit: "file" (path from the repository top), "find" (text copied exactly from that file, occurring exactly once, a few lines long), "replace" (what it becomes). For a new file: "find" is "" and "replace" is the whole file.',
    '- Keep the code style; change nothing unrelated.',
    `- ${testAsk}`,
    '- "explanation": one or two plain sentences: what was wrong and what the change does.',
    ...(feedback ? ['', `Your previous answer did not pass the proof: ${feedback}`, 'Answer again with corrected edits (and test).'] : []),
  ].join('\n');
}

/**
 * The model: { label, ask(prompt) -> JSON, close() }, from the resolved AI source
 * (cli/ai: { source: 'agent'|'key'|'endpoint', agent, endpoint }).
 */
export async function modelFor(ai, { cwd, log = () => {} } = {}) {
  // The review engine's ACP client and agent list, named literally so the package check can see them.
  const { extractJSON, schemaErrors } = await import('#review/src/model/acp.js');
  if (ai?.source === 'agent') {
    const [{ AcpAgent }, { agentChoice }] = await Promise.all([import('#review/src/model/acp.js'), import('#review/src/model/agents.js')]);
    const choice = agentChoice(ai.agent && ai.agent !== 'custom' ? ai.agent : undefined) ?? agentChoice('claude');
    const a = new AcpAgent(choice, { cwd, timeoutMs: Number(process.env.WRKR_AGENT_TIMEOUT_MS) || 15 * 60_000 });
    return {
      label: `${choice.label} over ACP (your plan pays)`, cost: () => 0, calls: 0,
      async ask(prompt) {
        const tail = `\n\nAnswer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:\n${JSON.stringify(SCHEMA)}`;
        let p = prompt + tail;
        for (let i = 0; i < 2; i++) {
          const r = await a.prompt(p);
          this.calls++;
          const j = extractJSON(r.text);
          const errs = j ? schemaErrors(j, SCHEMA) : ['the answer was not JSON'];
          if (!errs.length) return j;
          log(`  the agent's answer could not be used (${errs.slice(0, 2).join('; ')}); asking again`);
          p = `${prompt}\n\nYour previous answer could not be used: ${errs.slice(0, 5).join('; ')}.${tail}`;
        }
        throw new Error('the agent gave no usable answer after a retry');
      },
      close() { try { a.close(); } catch { /* gone */ } },
    };
  }
  if (ai?.source === 'key' || ai?.source === 'endpoint') {
    const llm = await import('#review/src/model/llm.js');
    if (ai.source === 'endpoint') llm.useEndpoint(ai.endpoint); else llm.resetClient();
    const ledger = new llm.Ledger();
    const model = process.env.WRKR_FIX_MODEL || 'claude-opus-5-5';
    return {
      label: ai.source === 'key' ? `your Anthropic key (${model})` : `your endpoint ${ai.endpoint} (${model})`,
      cost: () => ledger.total, calls: 0,
      async ask(prompt) {
        this.calls++;
        const r = await llm.callJSON({ ledger, stage: 'fix', model, system: ['You are the fix agent of thewrkr.'], user: prompt, schema: SCHEMA, maxTokens: 16000 });
        if (!r.json) throw new Error(r.refused ? 'the model declined' : 'the model answered with no JSON');
        const errs = schemaErrors(r.json, SCHEMA);
        if (errs.length) throw new Error(`the model's answer did not match: ${errs.slice(0, 3).join('; ')}`);
        return r.json;
      },
      close() {},
    };
  }
  return null;
}

// ---------------------------------------------------------------- edits and diff

const inside = (dir, rel) => { const p = path.resolve(dir, rel); return p.startsWith(path.resolve(dir) + path.sep) ? p : null; };

/** Apply find/replace edits to the copy; returns { changed: {rel: [before|null, after]}, error }. */
export function applyEdits(dir, edits) {
  const changed = {};
  for (const e of edits) {
    const rel = String(e.file).replace(/\\/g, '/').replace(/^\.\//, '');
    const p = inside(dir, rel);
    if (!p || rel.split('/').some((x) => x === '.git' || x === 'node_modules')) return { error: `the edit names a file outside the repository: ${e.file}` };
    const before = changed[rel] ? changed[rel][1] : fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    let after;
    if (e.find === '') {
      if (before != null && before !== '') return { error: `${rel} already exists; an edit with an empty "find" only creates new files` };
      after = e.replace;
    } else {
      if (before == null) return { error: `${rel} does not exist` };
      // Match line endings: the model sees and answers in \n; the file may be CRLF.
      const crlf = before.includes('\r\n');
      const find = crlf ? e.find.replace(/\r?\n/g, '\r\n') : e.find;
      const repl = crlf ? e.replace.replace(/\r?\n/g, '\r\n') : e.replace;
      const n = before.split(find).length - 1;
      if (n !== 1) return { error: `in ${rel}, the text to replace occurs ${n} times (it must occur exactly once): ${JSON.stringify(e.find.slice(0, 120))}` };
      after = before.replace(find, () => repl);
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, after);
    changed[rel] = [changed[rel] ? changed[rel][0] : before, after];
  }
  return { changed };
}

/** A unified diff (git apply format) of changed files: { rel: [before|null, after] }. */
export function unifiedDiff(changed) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-diff-'));
  let out = '';
  try {
    for (const [rel, [before, after]] of Object.entries(changed)) {
      const a = path.join(tmp, 'a', rel), b = path.join(tmp, 'b', rel);
      fs.mkdirSync(path.dirname(a), { recursive: true }); fs.mkdirSync(path.dirname(b), { recursive: true });
      if (before != null) fs.writeFileSync(a, before);
      fs.writeFileSync(b, after);
      const r = spawnSync('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', '--no-prefix', '--', before != null ? `a/${rel}` : '/dev/null', `b/${rel}`], { cwd: tmp, encoding: 'utf8', windowsHide: true });
      out += r.stdout ?? '';
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return out;
}

// ---------------------------------------------------------------- proof

/** Is the finding still reported? Same id, or the same problem in the same place. */
export function stillThere(f0, findings) {
  return findings.some((f) => {
    if (f.id && f.id === f0.id) return true;
    if (f0.dependency && f.dependency) return f.dependency.package === f0.dependency.package && f.dependency.advisory === f0.dependency.advisory;
    if (f.rule !== f0.rule || f.file !== f0.file) return false;
    return f0.line == null || f.line == null || Math.abs(f.line - f0.line) <= 5;
  });
}

function runTest(dir, file) {
  const c = testCommand(file, dir);
  if (!c) return { code: null, out: `no runner for ${file}` };
  return { ...run(c.cmd, c.args, { cwd: dir, timeoutMs: 5 * 60_000 }), cmd: show(path.basename(c.cmd).replace(/\.exe$/i, ''), c.args) };
}

/**
 * Prove one model answer on the copy. Returns { ok, steps: [{name, result, detail}], why, changed }.
 * The copy is restored to its first state when this returns.
 */
async function prove({ dir, area, finding, answer, baseline, scan, scanBefore = null, suiteBefore = null }) {
  const steps = [];
  const changedAll = {};
  const restore = () => {
    for (const [rel, [before]] of Object.entries(changedAll)) {
      const p = path.join(dir, rel);
      if (before == null) fs.rmSync(p, { force: true }); else fs.writeFileSync(p, before);
    }
  };
  const fail = (why) => { restore(); return { ok: false, steps, why, changed: changedAll }; };
  try {
    // The repro test, on the code as it is: it must fail.
    let test = answer.test && answer.test.file && answer.test.content ? answer.test : null;
    if (test) {
      const tr = applyEdits(dir, [{ file: test.file, find: '', replace: test.content }]);
      if (tr.error) return fail(`the test could not be written: ${tr.error}`);
      Object.assign(changedAll, tr.changed);
      const before = runTest(dir, Object.keys(tr.changed)[0]);
      if (before.code === 0) {
        steps.push({ name: 'repro before', result: 'passed (it should fail)', detail: before.cmd });
        if (area !== 'security') return fail(`the test passed on the code as it is, so it does not show the problem (${before.cmd})`);
        test = null; // security: the re-scan proves it; a test that does not show the problem is dropped
        restore(); for (const k of Object.keys(changedAll)) delete changedAll[k];
      } else if (before.code == null) {
        if (area !== 'security') return fail(before.out);
        test = null; restore(); for (const k of Object.keys(changedAll)) delete changedAll[k];
      } else steps.push({ name: 'repro before', result: 'failed, as it should', detail: before.cmd });
    } else if (area !== 'security') {
      steps.push({ name: 'repro', result: 'none', detail: 'the model wrote no test' });
    }
    // The fix.
    const er = applyEdits(dir, answer.edits);
    if (er.error) return fail(er.error);
    for (const [rel, v] of Object.entries(er.changed)) changedAll[rel] = changedAll[rel] ? [changedAll[rel][0], v[1]] : v;
    let reproOk = false;
    if (test) {
      const after = runTest(dir, test.file.replace(/\\/g, '/').replace(/^\.\//, ''));
      steps.push({ name: 'repro after', result: after.code === 0 ? 'passed' : 'failed', detail: after.code === 0 ? after.cmd : `${after.cmd}\n${after.out.slice(-1500)}` });
      if (after.code !== 0) return fail(`the test still fails after the edits:\n${after.out.slice(-1500)}`);
      reproOk = true;
    }
    // Security: the finding must not fire on a scan of the changed copy.
    let scanOk = false;
    if (area === 'security') {
      if (!scan) steps.push({ name: 're-scan', result: 'not run', detail: 'the security tool is not installed here' });
      else {
        const r = await scan(dir);
        if (r.error) steps.push({ name: 're-scan', result: 'could not run', detail: r.error });
        else if (firing(finding, r.findings)) return fail(`the security scan still reports it after the edits (${finding.rule ?? finding.title})`);
        else {
          // No new findings: everything the scan reports now was there before the change.
          const fresh = scanBefore ? r.findings.filter((f) => !stillThere(f, scanBefore)) : [];
          if (fresh.length) return fail(`the change brings ${fresh.length} new finding(s): ${fresh.slice(0, 3).map((f) => `${f.rule ?? f.title} in ${f.file}${f.line ? `:${f.line}` : ''}`).join('; ')}`);
          scanOk = true;
          steps.push({ name: 're-scan', result: 'gone', detail: `${r.findings.length} other finding(s) remain${scanBefore ? ', none new' : ''}` });
        }
      }
    }
    // Build and typecheck: green after, as before.
    let checksOk = true;
    for (const c of baseline) {
      const r = run(c.cmd, c.args, { cwd: dir });
      const now = r.code === 0;
      steps.push({ name: c.name, result: now ? 'green' : 'red', detail: `${show(c.name === 'typecheck' && c.cmd === process.execPath ? 'tsc' : c.cmd, c.cmd === process.execPath ? c.args.slice(1) : c.args)}${c.before ? '' : ' (was red before the change too)'}${now ? '' : `\n${r.out.slice(-1500)}`}` });
      if (!now && c.before) return fail(`the ${c.name} fails after the edits:\n${r.out.slice(-1500)}`);
      if (!now || !c.before) checksOk = false;
    }
    // The whole test suite: unchanged or better.
    if (suiteBefore) {
      const after = runSuite(dir);
      const worse = suiteWorse(suiteBefore, after);
      steps.push({ name: 'tests', result: worse ? 'worse' : 'unchanged or better', detail: `${after.cmd}: ${after.passed ?? '?'} passed, ${after.failed ?? '?'} failed (before ${suiteBefore.passed ?? '?'} / ${suiteBefore.failed ?? '?'})` });
      if (worse) return fail(`the tests got worse: ${worse}`);
    }
    const shown = reproOk || scanOk;
    const why = !shown ? (area === 'security' ? 'the re-scan could not run' : 'no test showed the problem before and its fix after')
      : !checksOk ? 'the build or typecheck was not green before the change' : null;
    restore();
    return { ok: true, proven: shown && checksOk, why, steps, changed: changedAll };
  } catch (e) { return fail(e.message); }
}

// ---------------------------------------------------------------- one finding

/**
 * Fix one finding. Returns
 *   { id, area, title, label, why, explanation, diff, changed: {rel: [before, after]}, steps, attempts, model }
 * Nothing is written to `root`; see applyFix.
 */
export async function fixOne({ root, area, finding, model, scan, log = () => {}, attempts: maxAttempts = 2, extraChecks = null, suite = true }) {
  const base = { id: finding.id, area, title: finding.title ?? finding.rule ?? 'finding', file: finding.file ?? null, line: finding.line ?? null };
  const advice = finding.fix?.description ?? finding.message ?? '';
  if (!isCodeArea(area)) return { ...base, label: LABEL.suggestion, why: `${area} findings are fixed by their own fixer`, explanation: advice, diff: '', steps: [] };
  if (!model) return { ...base, label: LABEL.suggestion, why: 'no AI is set up to write the patch (use --agent claude, or set a key or endpoint: wrkr ai)', explanation: advice, diff: '', steps: [] };
  const copy = copyRepo(root);
  try {
    // Baseline on the untouched copy: build and typecheck, and (security) that the finding fires.
    const baseline = [...projectChecks(copy.dir), ...(extraChecks ? extraChecks(copy.dir) : [])].map((c) => ({ ...c, before: run(c.cmd, c.args, { cwd: copy.dir }).code === 0 }));
    for (const c of baseline) log(`  ${c.name} before the change: ${c.before ? 'green' : 'red'}`);
    const suiteBefore = suite ? runSuite(copy.dir) : null;
    if (suiteBefore) log(`  tests before the change: ${suiteBefore.passed ?? '?'} passed, ${suiteBefore.failed ?? '?'} failed`);
    let preSteps = [], scanBefore = null;
    if (area === 'security' && scan) {
      const r = await scan(copy.dir);
      if (r.error) preSteps.push({ name: 'scan before', result: 'could not run', detail: r.error });
      else if (!firing(finding, r.findings)) return { ...base, label: LABEL.suggestion, why: 'the security scan does not report this finding on the current code (already fixed, or found on another version)', explanation: advice, diff: '', steps: [{ name: 'scan before', result: 'not reported' }] };
      else { scanBefore = r.findings; preSteps.push({ name: 'scan before', result: 'reported, as expected', detail: `${r.findings.length} finding(s) in all` }); }
    }
    let feedback = null, last = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      log(`  asking ${model.label} for a patch${attempt > 1 ? ' again (the first did not pass)' : ''}…`);
      const answer = await model.ask(buildPrompt({ area, finding, dir: copy.dir, files: copy.files, feedback }));
      if (answer.kind === 'suggestion' || !answer.edits?.length) {
        return { ...base, label: LABEL.suggestion, why: 'the model proposed no code change', explanation: answer.explanation || advice, diff: '', steps: preSteps, attempts: attempt };
      }
      const p = await prove({ dir: copy.dir, area, finding, answer, baseline, scan, scanBefore, suiteBefore });
      last = { answer, p };
      for (const s of p.steps) log(`  ${s.name}: ${s.result}`);
      if (p.ok && p.proven) return done(base, answer, p, preSteps, attempt, LABEL.proven, null);
      if (p.ok && attempt === maxAttempts) return done(base, answer, p, preSteps, attempt, LABEL.unproven, p.why);
      feedback = p.why;
      log(`  not proven: ${String(p.why).split('\n')[0]}`);
    }
    // Every attempt failed its proof: keep the last patch as not proven, with why.
    const { answer, p } = last;
    if (!Object.keys(p.changed).length) return { ...base, label: LABEL.suggestion, why: p.why, explanation: answer.explanation || advice, diff: '', steps: [...preSteps, ...p.steps], attempts: maxAttempts };
    return done(base, answer, p, preSteps, maxAttempts, LABEL.unproven, p.why);
  } finally { removeCopy(copy.dir); }

  function done(b, answer, p, preSteps, attempt, label, why) {
    return { ...b, label, why, explanation: answer.explanation, diff: unifiedDiff(p.changed), changed: p.changed, test: answer.test?.file ?? null, steps: [...preSteps, ...p.steps], attempts: attempt };
  }
}

/** Write a fix's changed files into the working tree, refusing if any changed since the copy. */
// A fresh checkout (a fix branch) may have other line endings than the working tree the fix was
// made in (core.autocrlf): with eol, the files must match apart from line endings, and the result
// keeps the target file's line endings.
const lf = (x) => (x == null ? x : x.replace(/\r\n/g, '\n'));
export function applyFix(root, fix, { eol = false } = {}) {
  if (!fix.changed || !Object.keys(fix.changed).length) return { ok: false, why: 'nothing to apply' };
  const crlf = {};
  for (const [rel, [before]] of Object.entries(fix.changed)) {
    const p = path.join(root, rel);
    const now = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (now !== before && !(eol && lf(now) === lf(before))) return { ok: false, why: `${rel} changed since the fix was made; run wrkr fix again` };
    if (now === null) ownPlace(root, rel); // a new file, through no link
    crlf[rel] = eol && now != null && now.includes('\r\n') && !(before ?? '').includes('\r\n');
  }
  for (const [rel, [, after]] of Object.entries(fix.changed)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, crlf[rel] ? lf(after).replace(/\n/g, '\r\n') : after);
  }
  return { ok: true, files: Object.keys(fix.changed) };
}

/** Text for people: one block per fix. */
export function fixText(fx, { diff = true } = {}) {
  const L = [`${fx.label.toUpperCase()}: ${fx.title}${fx.file ? ` (${fx.file}${fx.line ? `:${fx.line}` : ''})` : ''}  id: ${fx.id}`];
  if (fx.explanation) L.push(fx.explanation);
  for (const s of fx.steps ?? []) L.push(`  - ${s.name}: ${s.result}${s.detail && !/\n/.test(s.detail) ? ` (${s.detail})` : ''}`);
  if (fx.why && fx.label !== LABEL.proven) L.push(`  why not proven: ${String(fx.why).split('\n')[0]}`);
  if (diff && fx.diff) L.push('', fx.diff.trimEnd());
  return L.join('\n');
}

// ---------------------------------------------------------------- the security scan

/** A scan(dir) function over the security tool, or null when it is not installed. */
export function securityScanner(runTool) {
  if (!runTool) return null;
  return async (dir) => {
    const r = await runTool(dir);
    if (r.missing) return { error: 'the security tool is not installed' };
    if (r.error) return { error: r.error };
    return { findings: findingsOf({ check: 'security', ...r.data }).map((x) => x.finding) };
  };
}
