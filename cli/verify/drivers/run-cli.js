// CLI surface runner — integrates the CLI driver (cli.js) into verify: check out the
// base, drive every CLI surface the change touches on base and head, and return
// findings. Diff-guided (only CLI workspaces with a changed file are driven) so a
// web/api-only repo pays nothing — the existing verify paths are untouched when there
// is no touched CLI surface. Additive and best-effort: a failure here never blocks the
// web/api verdict.

import { join, relative, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { checkoutBase } from '../git.js';
import { driveCli, cliInvocations, cliDifferences } from './cli.js';
import { projectEnv } from '../../../engine/project.js';

const idOf = (...p) => createHash('sha1').update(p.join('\u0000')).digest('hex').slice(0, 12);
const relPosix = (root, dir) => { const r = relative(root, dir); return r && r !== '.' ? r.split(sep).join('/') : ''; };

/** CLI surfaces whose workspace holds a changed file (diff-guided). A root-level bin
 * (empty prefix) is always considered touched. */
export function touchedCliSurfaces(surfaces, changedFiles, root) {
  return surfaces.filter((s) => s.kind === 'cli').filter((s) => {
    const prefix = relPosix(root, s.dir);
    return !prefix || changedFiles.some((f) => f === prefix || f.startsWith(`${prefix}/`));
  });
}

function helpText(dir, launch, run) {
  const exec = run || ((d, l, a) => { const r = spawnSync(l.cmd, [...(l.baseArgs || []), ...a], { cwd: d, encoding: 'utf8', timeout: 30_000, shell: true, env: projectEnv(), windowsHide: true }); return { stdout: r.stdout, stderr: r.stderr }; });
  const o = exec(dir, launch, ['--help']) || {};
  return `${o.stdout || ''}\n${o.stderr || ''}`;
}

/** Drive every touched CLI surface on base and head. Returns { findings, notes }.
 * `checkout` and `run` are injectable for tests. */
export async function verifyCliSurfaces({ root, change, surfaces, log = () => {}, checkout = checkoutBase, run = null, install = null }) {
  const changed = change.files.map((f) => f.path);
  const touched = touchedCliSurfaces(surfaces, changed, root);
  if (!touched.length) return { findings: [], notes: [] };
  log(`cli surfaces: driving ${touched.length} bin${touched.length > 1 ? 's' : ''} (base vs head)`);
  const dir = join(tmpdir(), `wrkr-verify-cli-${change.mergeBase.slice(0, 8)}-${randomBytes(3).toString('hex')}`);
  let co;
  try { co = checkout(root, change.mergeBase, dir, { install, log }); }
  catch (e) { return { findings: [], notes: [`CLI surface check skipped: could not check out the base (${e.message})`] }; }
  const findings = [];
  try {
    for (const s of touched) {
      const headDir = s.dir;
      const baseDir = join(dir, relPosix(root, s.dir));
      const launch = s.run;
      if (!launch?.cmd || !existsSync(baseDir)) { log(`  skip ${s.workspace}: no run command, or not present on the base`); continue; }
      const invs = cliInvocations(helpText(headDir, launch, run));
      const baseObs = driveCli(baseDir, launch, invs, { run });
      const headObs = driveCli(headDir, launch, invs, { run });
      const fileHint = changed.find((f) => { const p = relPosix(root, s.dir); return p ? f.startsWith(`${p}/`) : true; }) || null;
      findings.push(...cliDifferences(baseObs, headObs, { workspace: s.workspace, bin: s.command, idOf, file: fileHint }));
    }
  } finally { try { co?.remove?.(); } catch { /* best effort */ } }
  const notes = [findings.length
    ? `CLI surface: ${findings.length} regression${findings.length > 1 ? 's' : ''} caught across ${touched.length} bin${touched.length > 1 ? 's' : ''}`
    : `CLI surface: ${touched.length} bin${touched.length > 1 ? 's' : ''} driven, none broken`];
  return { findings, notes };
}
