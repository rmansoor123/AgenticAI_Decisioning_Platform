// plan K3 Task 5: the KYA graph beside those of Payments and ATO. The driver is a stub: these are the shapes of the statements.
import { describe, it, expect, vi } from 'vitest';
import { Neo4jKyaGraph, KYA_GRAPH_LABELS } from '../graph.js';
import { testingRows, rowOf, RUN, OTHER_RUN, OPERATOR } from './farm-world.js';

const SINCE = '2026-12-17T12:00:00.000Z';
function fake(answer = () => []) {
  const queries = [];
  const run = async (q, p) => { queries.push({ q, p }); return { records: answer(q, p, queries.length) }; };
  const session = { executeWrite: vi.fn(async (f) => f({ run })), executeRead: vi.fn(async (f) => f({ run })), close: vi.fn(async () => {}) };
  return { queries, session, graph: new Neo4jKyaGraph({ getDriver: () => ({ session: () => session }) }) };
}
const record = (o) => ({ get: (k) => o[k] });
const rows = () => testingRows('a').map(({ declined: _d, ...r }) => r);

describe('Neo4jKyaGraph', () => {
  it('its own labels, relations and constraints; every value a parameter', async () => {
    const f = fake();
    await f.graph.ensureSchema(); await f.graph.upsert(rows()); await f.graph.linkedRows({ sinceIso: SINCE }); await f.graph.deleteRun(RUN);
    const text = f.queries.map(x => x.q).join('\n');
    expect(KYA_GRAPH_LABELS).toEqual({ operator: 'KyaOperator', agent: 'KyaAgent', key: 'KyaKey', principal: 'KyaPrincipal', infra: 'KyaInfra' });
    const labels = [...text.matchAll(/\((?:\w+)?:(\w+)/g)].map(m => m[1]);
    expect(labels.length).toBeGreaterThan(10);
    expect([...new Set(labels)].sort()).toEqual(Object.values(KYA_GRAPH_LABELS).sort());
    for (const m of text.matchAll(/\[(?:\w+)?:(\w+)/g)) expect(m[1]).toMatch(/^KYA_/);
    for (const m of text.matchAll(/CREATE (?:CONSTRAINT|INDEX) (\w+)/g)) expect(m[1]).toMatch(/^kya_/);
    expect(text).not.toMatch(/Pay|Ato|PAY_|ATO_|:Entity/);
    expect(text).not.toMatch(/MATCH \(\w*\)/);   // never a node of any label
    for (const value of [RUN, OPERATOR, SINCE, 'kpr_', 'kdv_', 'KAG-', 'KKY-']) expect(text).not.toContain(value);
  });
  it('merges only, in batches; what it writes is hashed or an opaque id; the runs do not share a node', async () => {
    const f = fake(); const many = Array.from({ length: 1201 }, (_, i) => rowOf(`n${i}`, { principal: 'p' }));
    await f.graph.upsert([...many, rowOf('live', { principal: 'p' }, { runId: null }), rowOf('other', { principal: 'p' }, { runId: OTHER_RUN })], { batch: 500 });
    expect(f.queries.map(x => x.p.rows.length)).toEqual([500, 500, 203]);
    for (const { q } of f.queries) expect(q).not.toMatch(/(?<!ON )\bCREATE\b/);
    const sent = f.queries.flatMap(x => x.p.rows);
    const keys = new Set(sent.map(r => r.principal.key)); const ids = new Set(sent.map(r => r.principal.id));
    expect([keys.size, ids.size]).toEqual([1, 3]);
    expect(sent[0]).toMatchObject({ runId: RUN, simulated: true, operatorId: OPERATOR }); expect(sent[1201]).toMatchObject({ runId: null, simulated: false });
    expect(Object.keys(sent[0]).sort()).toEqual(['agent', 'infra', 'key', 'operator', 'operatorId', 'principal', 'runId', 'simulated', 'ts']);
    expect(sent[0].infra.map(i => i.kind).sort()).toEqual(['destination', 'device', 'instrument']);
  });
  it('one row that is not what it must be stops the write before it starts', async () => {
    for (const bad of [{ operatorId: 'KOP-x' }, { agentId: null }, { keyRef: 'KKY-1' }, { principalKey: 'BYR-ABCDEFGHIJ' }, { principalKey: null }, { deviceKey: `kin_${'a'.repeat(32)}` }, { instrumentKey: `cfp_${'a'.repeat(32)}` }, { ts: 'today' }, { runId: 'x y' }, { simulated: 'yes' }]) {
      const f = fake();
      await expect(f.graph.upsert([...rows(), { ...rows()[0], ...bad }]), JSON.stringify(bad)).rejects.toMatchObject({ code: 'graph_row_invalid' });
      expect(f.queries).toEqual([]);
    }
  });
  it('linkedRows: what at least two principals of one operator share, and whether there was more', async () => {
    const link = { operatorId: OPERATOR, runId: RUN, kind: 'device', key: `kdv_${'a'.repeat(32)}`, principals: ['kpr_a', 'kpr_b'] };
    const f = fake(() => [record(link), record(link)]);
    expect(await f.graph.linkedRows({ sinceIso: SINCE, limit: 1 })).toEqual({ rows: [link], truncated: true });
    expect(f.session.executeRead).toHaveBeenCalled(); expect(f.session.executeWrite).not.toHaveBeenCalled();
    expect(f.queries[0].p.since).toBe(SINCE); expect(f.queries[0].p.limit.toNumber()).toBe(2);
    await expect(f.graph.linkedRows({ sinceIso: 'x' })).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
  it('deleteRun: nodes of that run only, until none is left; never without a run', async () => {
    let left = 10003; const f = fake((q) => { if (!q.includes('KyaPrincipal')) return [record({ n: 1 })]; const n = Math.min(10000, left); left -= n; return [record({ n })]; });
    expect(await f.graph.deleteRun(RUN)).toBe(10003 + 4);
    for (const { q, p } of f.queries) { expect(q).toMatch(/^MATCH \(n:Kya\w+ \{runId: \$runId\}\)/); expect(p).toEqual({ runId: RUN }); }
    for (const bad of [null, undefined, '', 'bad run']) await expect(f.graph.deleteRun(bad)).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(fake(() => [record({ n: 10000 })]).graph.deleteRun(RUN)).rejects.toMatchObject({ code: 'graph_delete_incomplete' });
  });
  it('no driver, a driver error and a transaction that hangs become codes', async () => {
    const of = (session, timeoutMs = 10000) => new Neo4jKyaGraph({ getDriver: () => (session ? { session: () => session } : null), timeoutMs }).upsert(rows());
    await expect(of(null)).rejects.toMatchObject({ code: 'neo4j_unavailable' });
    const failed = await of({ executeWrite: async () => { throw Object.assign(new Error('SECRET'), { code: 'Neo.ClientError.Security.Unauthorized' }); }, close: async () => {} }).catch(e => e);
    expect([failed.code, failed.message]).toEqual(['Neo.ClientError.Security.Unauthorized', 'neo4j query failed']);
    await expect(of({ executeWrite: async () => { throw new Error('SECRET'); }, close: async () => { throw new Error('x'); } })).rejects.toMatchObject({ code: 'neo4j_error' });
    const close = vi.fn(async () => {});
    await expect(of({ executeWrite: () => new Promise(() => {}), close }, 20)).rejects.toMatchObject({ code: 'neo4j_timeout' });
    expect(close).toHaveBeenCalled();
    expect(new Neo4jKyaGraph({ getDriver: () => null }).timeoutMs).toBe(10000);
  });
});
