// backend/evaluation/shared/memory-campaign-graph.js
/** In-memory double of the Neo4j campaign graph (same contract) for offline evaluation and tests only (plan ATO-4 ruling
 *  17); the production import guard forbids it. Merges like the Cypher: first / last time seen per edge; an account node
 *  is re-tagged with the latest run on every merge and keeps every run in `runIds` (C-F-S4); deleteRun removes accounts
 *  tagged with the run or listing it, with their edges (infrastructure exists only through edges here). */
import { sharedInfraRows } from '../../services/ato/campaigns/detect.js';

export class MemoryCampaignGraph {
  constructor() { this.kind = 'memory'; this.edges = new Map(); this.accounts = new Map(); }
  async ready() { return true; }
  async ensureSchema() {}
  async upsertEdges(aggregated, { runOf = new Map() } = {}) {
    for (const a of aggregated) {
      const k = `${a.account}|${a.edge}|${a.infra}`;
      const p = this.edges.get(k);
      this.edges.set(k, p ? { ...p, firstTs: a.firstTs < p.firstTs ? a.firstTs : p.firstTs, lastTs: a.lastTs > p.lastTs ? a.lastTs : p.lastTs, net: a.net ?? p.net } : { ...a });
      const run = runOf.get(a.account) ?? { runId: null, simulated: false };
      const prev = this.accounts.get(a.account)?.runIds ?? [];
      const runIds = run.runId && !prev.includes(run.runId) ? [...prev, run.runId] : prev;
      this.accounts.set(a.account, { runId: run.runId ?? null, simulated: run.simulated === true, runIds });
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
