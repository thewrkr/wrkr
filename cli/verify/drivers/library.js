// Library surface driver — multi-surface phase 2c (MULTI-SURFACE-DESIGN).
//
// On Bruno, 11 of 20 regressions (55%) live in library workspaces (bruno-js request/
// scripting runtime, bruno-lang) — the single biggest chunk, and structurally
// unreachable by the web/api/cli drivers. A library has no process to launch; the
// honest, framework-agnostic way to exercise it is to run ITS OWN test suite on base
// and head and diff the outcome: a test (or the whole suite) that passed on base and
// fails on head is a behavioural regression in that library.
//
// Signal, conservative to keep false alarms at 0:
//   - the test command's EXIT CODE (0 = pass) — every runner (jest/vitest/mocha/
//     node:test/tap) exits non-zero on failure, so base 0 -> head non-0 is a hard
//     regression with no framework-specific parsing;
//   - the set of FAILING test names parsed from common TAP / runner output, for detail
//     and to catch a NEW failure even when the suite was already red on base.
// A suite that is red on base and no redder on head is NOT flagged (0 false alarms).

import { spawnSync } from 'node:child_process';
import { projectEnv } from '../../../engine/project.js';

const NOT_OK = /^(?:not ok(?:\s+\d+)?|FAIL|✗|×|✕)\s*[-)]?\s*(.+)$/;       // TAP / common fail lines
const FAIL_COUNT = /(?:#\s*fail\s+(\d+)|(\d+)\s+failing|Tests:\s+(\d+)\s+failed)/i;

/** Pull failing-test identifiers and a failed-count from test output (best-effort, multi-runner). */
export function parseFailures(out) {
  const names = new Set();
  for (const line of String(out ?? '').split('\n')) {
    const m = NOT_OK.exec(line.trim());
    if (m && m[1]) names.add(m[1].replace(/\s+#.*$/, '').replace(/\s+\d+\s?ms$/, '').trim());
  }
  const c = FAIL_COUNT.exec(String(out ?? ''));
  const count = c ? Number(c[1] ?? c[2] ?? c[3]) : null;
  return { names: [...names], count: count ?? (names.size || null) };
}

// Run a package's test command in `dir`, capture the observation. `run` is injectable for tests.
function runTests(dir, testCmd, run) {
  const exec = run || ((d, cmd) => {
    const r = spawnSync(cmd, { cwd: d, shell: true, env: projectEnv(), encoding: 'utf8', timeout: 10 * 60_000, windowsHide: true });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, timedOut: r.error?.code === 'ETIMEDOUT' };
  });
  const o = exec(dir, testCmd) || {};
  const fails = parseFailures(`${o.stdout || ''}\n${o.stderr || ''}`);
  return { exitCode: o.exitCode ?? null, timedOut: !!o.timedOut, failures: fails.names, failCount: fails.count };
}

/** Run the library's tests on base and head. Returns { base, head } observations. */
export function driveLibrary(baseDir, headDir, testCmd, { run } = {}) {
  return { base: runTests(baseDir, testCmd, run), head: runTests(headDir, testCmd, run) };
}

/** A regression: head's suite breaks where base's passed, or head fails a test base passed. */
export function libraryDifferences({ base, head }, { workspace = '', idOf = null, file = null } = {}) {
  const basePass = (base.exitCode ?? 1) === 0 && !base.timedOut;
  const headFail = (head.exitCode ?? 0) !== 0 || head.timedOut;
  const newFails = head.failures.filter((n) => !base.failures.includes(n));

  let how = null;
  if (basePass && head.timedOut) how = 'its tests hang (time out) where the base passed';
  else if (basePass && headFail) how = `its tests fail (exit ${head.exitCode}) where the base passed${newFails.length ? ` — e.g. "${newFails[0]}"` : ''}`;
  else if (!basePass && newFails.length) how = `fails a test the base passed: "${newFails[0]}"${newFails.length > 1 ? ` (+${newFails.length - 1} more)` : ''}`;

  if (!how) return [];
  return [{
    id: idOf ? idOf('library', workspace, newFails[0] || 'suite') : `library:${workspace}`,
    severity: 'high',
    surface: `library:${workspace || '.'}`,
    title: `Broken: ${workspace || 'library'} tests`,
    message: `The library ${workspace ? `\`${workspace}\`` : ''} ${how}. Run its tests on base and head to see it.`.replace(/\s+/g, ' ').trim(),
    file,
  }];
}
