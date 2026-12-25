// backend/evaluation/payments/memory-pay-graph.js — in-memory double of the payments Neo4j graph (same contract) for offline
// evaluation and tests only; the production import guard forbids it. Merges like the Cypher (first / last time per edge; an
// account keeps every run in runIds); deleteRun removes the accounts that belong to the run alone with their edges and detaches
// the run from the others.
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
  // Like the Cypher (ruling 23): delete only a node that belongs to the run alone; detach the run from any other node.
  async deleteRun(runId) {
    const gone = new Set();
    for (const [k, r] of this.accounts) {
      if (r.runId !== runId && !r.runIds.includes(runId)) continue;
      if (r.runId === runId && r.runIds.every(x => x === runId)) { gone.add(k); continue; }
      const rest = r.runIds.filter(x => x !== runId);
      this.accounts.set(k, { ...r, runIds: rest, runId: r.runId === runId ? (rest.at(-1) ?? null) : r.runId });
    }
    for (const k of gone) this.accounts.delete(k);
    for (const [k, e] of this.edges) if (gone.has(e.account)) this.edges.delete(k);
    return gone.size;
  }
}
