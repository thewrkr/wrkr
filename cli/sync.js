// `wrkr sync`: upload the runs in .wrkr/runs/ to your org's history (POST /v1/uploads), each with
// its run id as the Idempotency-Key, so syncing twice never makes two records. Uploaded ids are
// kept in .wrkr/synced.json. After every run, when logged in and `sync` is on in .wrkr.yml (or
// the org requires it), the new run is uploaded on its own (auto-sync).
// What goes up: the envelope (findings, snippets of at most 5 lines, the AI that ran it, cost).
// Never whole files, never the raw tool output (.wrkr/raw stays here).
import { existsSync } from 'node:fs';
import { readOwn, writeProject } from '../engine/project.js';
import { join } from 'node:path';
import { listRuns } from './runs.js';

const syncedFile = (root) => join(root, '.wrkr', 'synced.json');
export function readSynced(root) { try { return JSON.parse(readOwn(root, syncedFile(root))); } catch { return {}; } }
function markSynced(root, id, rec) {
  const all = readSynced(root);
  all[id] = rec;
  writeProject(root, syncedFile(root), JSON.stringify(all, null, 1));
}

export async function uploadRun(cloud, run) {
  const body = { ...run };
  delete body.raw;
  body.findings = body.findings.map((f) => { const g = { ...f }; if (g.fix?.patch && g.fix.patch.length > 20000) g.fix = { ...g.fix, patch: null }; return g; });
  return cloud.post('/v1/uploads', body, { 'idempotency-key': run.id });
}

/** Upload every run not uploaded yet (or all, with force). { uploaded, already, failed: [{id, message}] } */
export async function syncRuns(root, cloud, { force = false, ids = null, log = () => {} } = {}) {
  const done = readSynced(root);
  const out = { uploaded: 0, already: 0, failed: [] };
  for (const run of listRuns(root)) {
    if (ids && !ids.includes(run.id)) continue;
    if (done[run.id] && !force) { out.already++; continue; }
    try {
      const r = await uploadRun(cloud, run);
      markSynced(root, run.id, { at: new Date().toISOString(), remote: r?.id ?? null, url: r?.url ?? null });
      out.uploaded++;
      log(`synced ${run.id}${r?.url ? ` -> ${r.url}` : ''}`);
    } catch (e) {
      out.failed.push({ id: run.id, message: e.message ?? String(e) });
      if (e.status === 401 || e.status === 403 || e.status === 0) break; // the rest would fail the same way
    }
  }
  return out;
}

/** After a run: upload it when logged in and sync is on (or required by the org). */
export async function autoSync(root, cloud, run, { config, policy, upload = false, log = () => {} }) {
  if (!cloud) return { skipped: 'not logged in' };
  const required = !!policy?.sync?.required;
  if (!upload && !required && config?.sync === false) return { skipped: 'sync: false in .wrkr.yml' };
  const r = await syncRuns(root, cloud, { ids: [run.id], log });
  if (r.failed.length) log(`Not synced to your org's history: ${r.failed[0].message} (\`wrkr sync\` tries again).`);
  return r;
}

export const hasRuns = (root) => existsSync(join(root, '.wrkr', 'runs'));
