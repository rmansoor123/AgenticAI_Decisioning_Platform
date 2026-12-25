import { describe, it, expect, vi } from 'vitest';
import { Neo4jPaymentsGraph, PAY_GRAPH_LABELS } from '../campaigns/neo4j-graph.js';

const key = (p, c) => `${p}_${c.repeat(24)}`;
function fakeDriver(records = []) {
  const queries = [];
  const tx = { run: vi.fn(async (q, p) => { queries.push({ q, p }); return { records }; }) };
  const session = { executeWrite: async (fn) => fn(tx), executeRead: async (fn) => fn(tx), close: vi.fn(async () => {}) };
  return { driver: { session: () => session }, queries, session };
}

describe('Neo4jPaymentsGraph (ruling 13)', () => {
  it('MERGE only, payments labels only, keys only, bounded batches', async () => {
    const f = fakeDriver();
    const g = new Neo4jPaymentsGraph({ getDriver: () => f.driver });
    const agg = Array.from({ length: 1201 }, (_, i) => ({ account: key('pia', 'abcdefghijklmnop'[i % 16]), kind: 'shipping', infra: key('pis', 'a'), firstTs: '2026-12-10T10:00:00.000Z', lastTs: '2026-12-10T11:00:00.000Z' }));
    await g.upsertEdges(agg, { runOf: new Map([[key('pia', 'a'), { runId: 'PSIM-R', simulated: true }]]), batch: 500 });
    expect(f.queries).toHaveLength(3);
    for (const { q, p } of f.queries) {
      expect(q).not.toMatch(/(?<!ON )\bCREATE\b/);
      expect(q).toMatch(/PayAccount/); expect(q).not.toMatch(/AtoAccount|AtoInfra|ATO_USED/);
      expect(p.rows.length).toBeLessThanOrEqual(500);
      expect(JSON.stringify(p)).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_/);
    }
    expect(PAY_GRAPH_LABELS).toEqual({ account: 'PayAccount', infra: 'PayInfra', rel: 'PAY_USED' });
  });
  it('refuses a row that is not a keyed infra key, an account kind on the infra side, or a bad run id', async () => {
    const g = new Neo4jPaymentsGraph({ getDriver: () => fakeDriver().driver });
    const ok = { account: key('pia', 'a'), kind: 'device', infra: key('pid', 'a'), firstTs: '2026-12-10T10:00:00.000Z', lastTs: '2026-12-10T11:00:00.000Z' };
    await expect(g.upsertEdges([{ ...ok, account: 'BYR-ABCDEFGHIJ' }])).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(g.upsertEdges([{ ...ok, infra: 'dvk_' + 'a'.repeat(32) }])).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(g.upsertEdges([{ ...ok, kind: 'shipping' }])).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(g.upsertEdges([ok], { runOf: new Map([[ok.account, { runId: 'bad run', simulated: true }]]) })).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
  it('a driver error becomes a code; a hung transaction is cut at the timeout; deleteRun drains in bounded rounds', async () => {
    const boom = { session: () => ({ executeRead: async () => { throw Object.assign(new Error('auth secret'), { code: 'Neo.ClientError.Security.Unauthorized' }); }, executeWrite: async () => { throw new Error('x'); }, close: async () => {} }) };
    await expect(new Neo4jPaymentsGraph({ getDriver: () => boom }).sharedInfra({ sinceIso: '2026-12-01T00:00:00.000Z', maxShare: 50 })).rejects.toMatchObject({ code: 'Neo.ClientError.Security.Unauthorized' });
    const hung = { session: () => ({ executeRead: () => new Promise(() => {}), close: async () => {} }) };
    await expect(new Neo4jPaymentsGraph({ getDriver: () => hung, timeoutMs: 20 }).ready()).resolves.toBe(false);
    const f = fakeDriver([{ get: () => 3 }]);
    expect(await new Neo4jPaymentsGraph({ getDriver: () => f.driver }).deleteRun('PSIM-R')).toBe(3);   // run-only nodes deleted (3); detached (spanning) nodes and orphans are not counted (review M2)
    expect(f.queries.every(({ q }) => /PayAccount|PayInfra/.test(q) && /LIMIT/.test(q))).toBe(true);
    // ruling 23: only a node whose every run is the cleaned run (and whose latest edge is that run's) is deleted; a node that
    // also lists another run, or whose latest edge is live, only loses the run id
    const [del, det] = f.queries.map(x => x.q);
    expect(del).toMatch(/DETACH DELETE/);
    expect(del).toMatch(/all\(r IN coalesce\(a\.runIds, \[\]\) WHERE r = \$runId\)/);
    expect(del).toMatch(/\{runId: \$runId\}/);
    expect(det).not.toMatch(/DELETE/);
    expect(det).toMatch(/SET a\.runIds = rest/);
    expect(f.queries.map(x => x.p)).toEqual([{ runId: 'PSIM-R' }, { runId: 'PSIM-R' }, {}]);
    await expect(new Neo4jPaymentsGraph({ getDriver: () => f.driver }).deleteRun('bad run')).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
});

describe('MemoryPayGraph (evaluation double, same contract)', () => {
  it('merges first / last time per edge, keeps every run in runIds, deletes a run with its edges', async () => {
    const { MemoryPayGraph } = await import('../../../evaluation/payments/memory-pay-graph.js');
    const g = new MemoryPayGraph();
    const e = (acct, t1, t2) => ({ account: key('pia', acct), kind: 'shipping', infra: key('pis', 'd'), firstTs: t1, lastTs: t2 });
    await g.upsertEdges([e('a', '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z'), e('b', '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z')], { runOf: new Map([[key('pia', 'a'), { runId: 'PSIM-R', simulated: true }]]) });
    await g.upsertEdges([e('a', '2026-12-10T09:00:00.000Z', '2026-12-10T11:00:00.000Z')], { runOf: new Map([[key('pia', 'a'), { runId: 'PSIM-Q', simulated: true }]]) });
    const [row] = await g.sharedInfra({ sinceIso: '2026-12-01T00:00:00.000Z', maxShare: 50 });
    expect(row.users.find(u => u.account === key('pia', 'a'))).toEqual({ account: key('pia', 'a'), first: '2026-12-10T09:00:00.000Z', last: '2026-12-10T11:00:00.000Z' });
    expect(g.accounts.get(key('pia', 'a')).runIds).toEqual(['PSIM-R', 'PSIM-Q']);
    // ruling 23 (review M2): cleaning R keeps the node Q still uses (detached: R leaves runIds), its edges stay
    expect(await g.deleteRun('PSIM-R')).toBe(0);
    expect(g.accounts.get(key('pia', 'a'))).toEqual({ runId: 'PSIM-Q', simulated: true, runIds: ['PSIM-Q'] });
    expect((await g.sharedInfra({ sinceIso: '2026-12-01T00:00:00.000Z', maxShare: 50 }))[0].users).toHaveLength(2);
    // cleaning Q (its only run now) deletes it with its edges
    expect(await g.deleteRun('PSIM-Q')).toBe(1);
    expect(await g.sharedInfra({ sinceIso: '2026-12-01T00:00:00.000Z', maxShare: 50 })).toEqual([]);
    // a node whose latest edge was live (runId null) but that lists a run is detached, never deleted
    await g.upsertEdges([e('c', '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z')], { runOf: new Map([[key('pia', 'c'), { runId: 'PSIM-S', simulated: true }]]) });
    await g.upsertEdges([e('c', '2026-12-10T10:00:00.000Z', '2026-12-10T10:30:00.000Z')]);
    expect(await g.deleteRun('PSIM-S')).toBe(0);
    expect(g.accounts.get(key('pia', 'c'))).toEqual({ runId: null, simulated: false, runIds: [] });
    expect(g.kind).toBe('memory');
  });
});
