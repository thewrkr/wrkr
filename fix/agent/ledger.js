// Every model call of a run, with the tokens the provider reported and what
// they cost. A spend cap stops the run before a call that could pass it.
// `file`: the summary is written there after every call, so a run stopped
// part-way still says what it spent.
import { writeProject } from '../../engine/project.js';
import { costOf, billing, usd } from './pricing.js';

export class CapReached extends Error {}

export class Ledger {
  // byokBatch: whether the customer's own run would have used batch (they asked for it).
  // The hosted run may batch anyway; the BYOK comparison does not get that discount.
  constructor({ cap = null, byok = false, byokBatch = false, file = null } = {}) { this.cap = cap; this.byok = byok; this.byokBatch = byokBatch; this.file = file; this.calls = []; this.credits = []; }

  get spent() { return this.calls.reduce((n, c) => n + (c.cost ?? 0), 0); }

  // What the same work costs on the customer's own key: each call at list price, plus the
  // calls a shared-library fix saved (a BYOK run has only its own repo's memory).
  get byokCost() { return this.calls.reduce((n, c) => n + (c.byokCost ?? c.cost ?? 0), 0) + this.credits.reduce((n, c) => n + c.byokCost, 0); }

  // A task fixed from the shared library: no call for us; the call it replaced, for BYOK.
  credit({ task, byokCost }) { if (byokCost > 0) this.credits.push({ task, byokCost }); }

  // Before a call: its worst case (all input uncached, max output) must fit under the cap.
  reserve(worst) {
    if (this.cap != null && this.spent + worst > this.cap) throw new CapReached(`spend cap ${usd(this.cap)} reached (${usd(this.spent)} spent, next call up to ${usd(worst)})`);
  }

  record({ task, step, result }) {
    const usage = result.usage;
    const cost = costOf(result.model, usage, { batch: result.batch });
    const byokCost = costOf(result.model, usage, { batch: this.byokBatch });
    this.calls.push({ task, step, provider: result.provider, model: result.model, batch: !!result.batch, ...(result.fellBack ? { fellBack: result.fellBack } : {}), ...(result.simulated ? { simulated: true } : {}), usage, cost, byokCost });
    if (this.file) writeProject(process.cwd(), this.file, JSON.stringify({ ...this.summary(), at: new Date().toISOString() }, null, 1));
    return cost;
  }

  byTask() {
    const m = new Map();
    for (const c of this.calls) {
      const t = m.get(c.task) ?? { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0 };
      t.calls++; for (const k of ['input', 'cacheWrite', 'cacheRead', 'output']) t[k] += c.usage[k] ?? 0; t.cost += c.cost ?? 0;
      m.set(c.task, t);
    }
    return m;
  }

  summary() {
    const tok = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    const byModel = {};
    for (const c of this.calls) {
      for (const k of Object.keys(tok)) tok[k] += c.usage[k] ?? 0;
      const b = (byModel[`${c.provider}/${c.model}${c.batch ? ' (batch)' : ''}`] ??= { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0 });
      b.calls++; for (const k of Object.keys(tok)) b[k] += c.usage[k] ?? 0; b.cost += c.cost ?? 0;
    }
    const cost = this.spent;
    return { calls: this.calls.length, tokens: tok, byModel, fellBack: this.calls.filter((c) => c.fellBack).length, simulated: this.calls.some((c) => c.simulated), unpriced: this.calls.filter((c) => c.cost == null).length, cap: this.cap, sharedFixes: this.credits.length, ...billing(cost, { byok: this.byok, byokCost: this.byokCost }) };
  }
}
