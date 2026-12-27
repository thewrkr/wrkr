// Local memory for delta runs, in <project>/.wrkr/ (or --store):
//   registry.json  every fingerprint ever seen, its status and history
//   ledger.jsonl   one line per run, hash-chained (each line carries the hash
//                  of the previous one), so editing or dropping a past run
//                  breaks verification
//
// Delta, per fingerprint:
//   new         never seen before
//   persisting  open in the registry and seen again
//   regressed   marked fixed by an earlier run and seen again
//   fixed       open, not seen, and a page it was seen on was scanned again
//               without check errors (so its absence is a measurement)
//   unverified  open, not seen, but none of its pages was re-checked cleanly
//               (page not scanned this run, or a check errored there)
import { existsSync, appendFileSync } from 'node:fs';
import { readOwn, writeProject } from '../engine/project.js';
import { join } from 'node:path';
import { sha, FINGERPRINT_SCHEME } from './findings.js';

const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
    : JSON.stringify(v));
const GENESIS = '0'.repeat(64);

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.registryFile = join(dir, 'registry.json');
    this.ledgerFile = join(dir, 'ledger.jsonl');
  }

  // With `findings`, a registry written under an older fingerprint scheme is
  // re-keyed to the current one: each current finding takes over the entries
  // recorded under its legacy fingerprints (merged if several). Entries no
  // current finding claims keep their old key and are classified as before.
  registry(findings = null) {
    if (!existsSync(this.registryFile)) return { schema: 'wrkr-registry/1', fingerprints: FINGERPRINT_SCHEME, findings: {} };
    const reg = JSON.parse(readOwn(process.cwd(), this.registryFile));
    if (reg.fingerprints === FINGERPRINT_SCHEME || !findings) return reg;
    for (const f of findings) {
      for (const old of f.legacy ?? []) {
        const r = reg.findings[old];
        if (!r || old === f.fingerprint) continue;
        delete reg.findings[old];
        const m = reg.findings[f.fingerprint];
        if (!m) { reg.findings[f.fingerprint] = r; continue; }
        if (r.status === 'open') m.status = 'open';
        for (const p of r.pages) if (!m.pages.includes(p)) m.pages.push(p);
        m.history = [...r.history, ...m.history];
      }
    }
    reg.fingerprints = FINGERPRINT_SCHEME;
    return reg;
  }

  ledger() {
    if (!existsSync(this.ledgerFile)) return [];
    return readOwn(process.cwd(), this.ledgerFile).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  // Recompute every hash and link. Returns { ok, entries, problems }.
  verify() {
    const entries = this.ledger();
    const problems = [];
    let prev = GENESIS;
    entries.forEach((e, i) => {
      const { hash, ...body } = e;
      if (body.prev !== prev) problems.push(`entry ${i + 1} (${e.runId}): prev ${body.prev?.slice(0, 12)} does not match previous hash ${prev.slice(0, 12)}`);
      if (body.seq !== i + 1) problems.push(`entry ${i + 1} (${e.runId}): seq ${body.seq}, expected ${i + 1}`);
      const want = sha(canonical(body));
      if (hash !== want) problems.push(`entry ${i + 1} (${e.runId}): content hash mismatch (recorded ${hash?.slice(0, 12)}, computed ${want.slice(0, 12)})`);
      prev = hash;
    });
    return { ok: problems.length === 0, entries: entries.length, head: prev, problems };
  }

  // Classify this run's findings against the registry; returns the delta
  // without writing anything.
  delta(findings, cleanPages) {
    const reg = this.registry(findings);
    const current = new Set(findings.map((f) => f.fingerprint));
    const status = {};
    for (const f of findings) {
      const prev = reg.findings[f.fingerprint];
      status[f.fingerprint] = !prev ? 'new' : prev.status === 'fixed' ? 'regressed' : 'persisting';
    }
    const fixed = [], unverified = [];
    for (const [fp, r] of Object.entries(reg.findings)) {
      if (r.status !== 'open' || current.has(fp)) continue;
      const item = { fingerprint: fp, rule: r.rule, sc: r.sc, kind: r.kind, locator: r.locator, pages: r.pages };
      (r.pages.some((p) => cleanPages.has(p)) ? fixed : unverified).push(item);
    }
    return { status, fixed, unverified, previousRuns: this.ledger().length };
  }

  // Record the run: registry update and a ledger line.
  commit({ runId, date, tool, target, pages, findings, digest, delta, reportDigest }) {
    const reg = this.registry(findings);
    for (const f of findings) {
      const r = reg.findings[f.fingerprint] ?? { rule: f.rule, sc: f.sc, kind: f.kind, locator: f.locator, firstSeen: runId, pages: [], history: [] };
      const event = delta.status[f.fingerprint];
      if (event !== 'persisting') r.history.push({ run: runId, event });
      Object.assign(r, { status: 'open', kind: f.kind, lastSeen: runId });
      for (const o of f.occurrences) if (!r.pages.includes(o.page)) r.pages.push(o.page);
      reg.findings[f.fingerprint] = r;
    }
    for (const x of delta.fixed) {
      const r = reg.findings[x.fingerprint];
      r.status = 'fixed';
      r.history.push({ run: runId, event: 'fixed' });
    }
    writeProject(process.cwd(), this.registryFile, JSON.stringify(reg, null, 1));

    const entries = this.ledger();
    const body = {
      seq: entries.length + 1, runId, date, tool, target, pages,
      findings: { total: findings.length, fail: findings.filter((f) => f.kind === 'fail').length, review: findings.filter((f) => f.kind === 'review').length, digest },
      delta: { new: count(delta, 'new'), persisting: count(delta, 'persisting'), regressed: count(delta, 'regressed'), fixed: delta.fixed.length, unverified: delta.unverified.length },
      reportDigest,
      prev: entries.at(-1)?.hash ?? GENESIS,
    };
    const entry = { ...body, hash: sha(canonical(body)) };
    writeProject(process.cwd(), this.ledgerFile, `${JSON.stringify(entry)}\n`, appendFileSync);
    return entry;
  }
}

const count = (delta, s) => Object.values(delta.status).filter((v) => v === s).length;
