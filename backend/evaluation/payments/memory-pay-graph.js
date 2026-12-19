// backend/evaluation/payments/memory-pay-graph.js — in-memory double of the payments Neo4j graph (same contract) for offline
// evaluation and tests only; the production import guard forbids it. Merges like the Cypher (first / last time per edge; an
// account keeps every run in runIds); deleteRun removes the run's accounts with their edges.
import { sharedInfraRows } from '../../agents/core/payment-risk/campaign-detect.js';

export class MemoryPayGraph {
  constructor() { this.kind = 'memory'; this.edges = new Map(); this.accounts = new Map(); }
  async ready() { return true; }
  async ensureSchema() {}
  async upsertEdges(aggregated, { runOf = new Map() } = {}) {
    for (const a of aggregated) {
      const k = `${a.account}|${a.infra}`;
      const p = this.edges.get(k);
      this.edges.set(k, p ? { ...p, firstTs: a.firstTs < p.firstTs ? a.firstTs : p.firstTs, lastTs: a.lastTs > p.lastTs ? a.lastTs : p.lastTs } : { ...a });
      const run = runOf.get(a.account) ?? { runId: null, simulated: false };
      const prev = this.accounts.get(a.account)?.runIds ?? [];
      this.accounts.set(a.account, { runId: run.runId ?? null, simulated: run.simulated === true, runIds: run.runId && !prev.includes(run.runId) ? [...prev, run.runId] : prev });
    }
  }
  async sharedInfra({ sinceIso, maxShare, limit = Infinity }) { return sharedInfraRows([...this.edges.values()], { sinceIso, maxShare }).slice(0, limit); }
  async deleteRun(runId) {
    const gone = new Set([...this.accounts].filter(([, r]) => r.runId === runId || r.runIds.includes(runId)).map(([k]) => k));
    for (const k of gone) this.accounts.delete(k);
    for (const [k, e] of this.edges) if (gone.has(e.account)) this.edges.delete(k);
    return gone.size;
  }
}
