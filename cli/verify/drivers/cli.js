// CLI surface driver — multi-surface phase 2 (MULTI-SURFACE-DESIGN).
//
// Run a repo's CLI (package.json#bin) on BASE and HEAD with the same invocations and
// report where head breaks what base did. This is the surface Bruno's r01/r02
// regressions live on — structurally unreachable while verify drives only web/api,
// which is why the Bruno bench caught 3/17 (17.6%). The driver is conservative: it
// flags only HARD regressions (head exits non-zero where base exited 0, prints an
// error base did not, or hangs), never cosmetic output changes — preserving the
// bench's 0-false-alarm property (a `--help`/`--version` edit must not cry wolf).
//
// Invocations are side-effect-free by construction: `--version`, `--help`, and each
// discovered subcommand with `--help`. That exercises every command's argument parser
// and help path (where load-time crashes and broken arg handling surface) without
// running a real job. Deeper fixture runs are a later increment.

import { spawnSync } from 'node:child_process';
import { projectEnv } from '../../../engine/project.js';

// Volatile output (timings, timestamps, hex, stack positions, tmp paths) is masked so a
// base↔head diff reflects behaviour, not noise.
export function normalize(s) {
  return String(s ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\b\d+(?:\.\d+)?\s?m?s\b/g, '<t>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\b/g, '<ts>')
    .replace(/0x[0-9a-f]+/gi, '<hex>')
    .replace(/:\d+:\d+(?=\)|\s|$)/g, ':<pos>')
    .replace(/\/tmp\/\S+|[A-Za-z]:\\[^\s"']+|\/var\/folders\/\S+/g, '<path>')
    .trim();
}

// One invocation → one observation. `launch` is the ecosystem's run command
// ({ cmd, baseArgs }) — e.g. node {cmd:'node',baseArgs:['bin/x.js']}, rust {cmd:'cargo',
// baseArgs:['run','--bin','x','--']}, go {cmd:'go',baseArgs:['run','./cmd/x']}. `run` is
// injectable for tests; the default spawns `cmd baseArgs… argv…` in `dir`.
function runOne(dir, launch, argv, run) {
  const exec = run || ((d, l, a) => {
    const r = spawnSync(l.cmd, [...(l.baseArgs || []), ...a], { cwd: d, encoding: 'utf8', timeout: 60_000, shell: true, env: projectEnv(), windowsHide: true });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, timedOut: r.error?.code === 'ETIMEDOUT' };
  });
  const o = exec(dir, launch, argv) || {};
  return { argv, exitCode: o.exitCode ?? null, stdout: normalize(o.stdout), stderr: normalize(o.stderr), timedOut: !!o.timedOut };
}

/** Run every invocation with `launch` ({cmd,baseArgs}) in `dir`; returns observations keyed by argv. */
export function driveCli(dir, launch, invocations, { run } = {}) {
  return invocations.map((argv) => runOne(dir, launch, argv, run));
}

// Subcommands named under a help "Commands:" section (commander/yargs/oclif style).
export function subcommandsFromHelp(help) {
  const out = new Set();
  let inCommands = false;
  for (const raw of String(help || '').split('\n')) {
    if (/^\s*(commands|subcommands|available commands)\s*:?\s*$/i.test(raw)) { inCommands = true; continue; }
    if (!inCommands) continue;
    if (/^\s*$/.test(raw)) { inCommands = false; continue; }          // blank line ends the block
    if (!/^\s+/.test(raw)) { inCommands = false; continue; }          // dedent ends the block
    const m = /^\s+([a-z][\w-]*)/i.exec(raw);
    if (m && !['help', 'options', 'flags', 'arguments'].includes(m[1].toLowerCase())) out.add(m[1]);
  }
  return [...out];
}

/** What to run: version, help, and each subcommand's help (side-effect-free). */
export function cliInvocations(helpText) {
  return [['--version'], ['--help'], ...subcommandsFromHelp(helpText).map((s) => [s, '--help'])];
}

const ERR = /(error|exception|unhandled|cannot find|is not a|is not defined|failed|throw|traceback|panic)/i;

/** Findings where HEAD breaks what BASE did on the same invocation. High severity only. */
export function cliDifferences(baseObs, headObs, { workspace = '', bin = '', idOf = null, file = null } = {}) {
  const key = (o) => o.argv.join(' ');
  const base = new Map(baseObs.map((o) => [key(o), o]));
  const findings = [];
  for (const h of headObs) {
    const b = base.get(key(h));
    if (!b) continue; // an invocation only head has is not a regression
    const inv = `${bin} ${key(h)}`.trim();
    let how = null;
    if (h.timedOut && !b.timedOut) how = 'hangs (timed out) where the base returned';
    else if ((h.exitCode ?? 0) !== 0 && (b.exitCode ?? 0) === 0) how = `exits ${h.exitCode} where the base exited 0`;
    else if (ERR.test(h.stderr) && !ERR.test(b.stderr)) how = 'prints an error the base did not';
    if (!how) continue;
    findings.push({
      id: idOf ? idOf('cli', workspace, key(h)) : `cli:${workspace}:${key(h)}`,
      severity: 'high',
      surface: `cli:${workspace || '.'}`,
      title: `Broken: ${inv}`,
      message: `The CLI ${workspace ? `\`${workspace}\`` : ''} ${how}. Rerun \`${inv}\` on base and head to see it.`.replace(/\s+/g, ' ').trim(),
      file,
    });
  }
  return findings;
}
