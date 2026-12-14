// Plan ATO-4 rulings 3 (R3), 13, 21: the Neo4j adapter MERGEs (idempotent, never a bare CREATE), in bounded batches, with
// keyed ids only, under a transaction timeout; reads shared infrastructure; deletes a run's nodes; failures propagate as
// errors with codes (the service makes them fail-soft). Amendments C-F-B2 (MERGE ... ON CREATE SET is allowed) and C-F-S4
// (runId / simulated are set ON MATCH too and a runIds list is kept, so a later run reusing an account is still cleaned).
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { Neo4jCampaignGraph } from '../campaigns/neo4j-graph.js';
import { MemoryCampaignGraph } from '../../../evaluation/shared/memory-campaign-graph.js';
import { INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';
import { findImports } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fakeDriver = (records = []) => {
  const calls = [];
  const tx = { run: async (query, params) => { calls.push({ query, params }); return { records: records.map(r => ({ get: (k) => r[k] })) }; } };
  const session = { executeWrite: async (fn, cfg) => { calls.push({ cfg }); return fn(tx); }, executeRead: async (fn, cfg) => { calls.push({ cfg }); return fn(tx); }, close: async () => { calls.push({ closed: true }); } };
  return { calls, driver: { session: () => session } };
};
const key = (k, n) => `${k}:${String(n).padStart(24, '0')}`;
const edge = (i) => ({ account: key('account', i), infra: key('bank', 1), kind: 'bank', edge: 'bank', net: null, firstTs: '2026-12-12T10:00:00.000Z', lastTs: '2026-12-12T10:05:00.000Z' });
const BARE_CREATE = /(?<!ON )\bCREATE\b/;

describe('Neo4jCampaignGraph', () => {
  it('upserts with MERGE in batches of at most `batch`, keyed values only, with a timeout, and closes the session', async () => {
    const { calls, driver } = fakeDriver();
    const g = new Neo4jCampaignGraph({ getDriver: () => driver, timeoutMs: 1234 });
    await g.upsertEdges(Array.from({ length: 1201 }, (_, i) => edge(i)), { runOf: new Map([[key('account', 0), { runId: 'SIM-1', simulated: true }]]), batch: 500 });
    const runs = calls.filter(c => c.query);
    expect(runs).toHaveLength(3);
    expect(runs.map(r => r.params.rows.length)).toEqual([500, 500, 201]);
    for (const r of runs) {
      expect(r.query).toMatch(/MERGE \(a:AtoAccount \{key: r\.account\}\)/);
      expect(r.query).not.toMatch(BARE_CREATE);
      for (const row of r.params.rows) { expect(row.account).toMatch(INFRA_KEY_RE); expect(row.infra).toMatch(INFRA_KEY_RE); }
    }
    expect(runs[0].params.rows[0]).toMatchObject({ runId: 'SIM-1', simulated: true });
    expect(calls.filter(c => c.cfg).every(c => c.cfg.timeout === 1234)).toBe(true);
    expect(calls.filter(c => c.closed)).toHaveLength(3);
  });
  it('C-F-B2: the forbidden-CREATE check still catches a bare CREATE (and allows ON CREATE SET)', () => {
    expect('MERGE (a {k: 1}) ON CREATE SET a.x = 1').not.toMatch(BARE_CREATE);
    expect('CREATE (a:AtoAccount {key: r.account})').toMatch(BARE_CREATE);
    expect('UNWIND $rows AS r CREATE (a)-[:ATO_USED]->(i)').toMatch(BARE_CREATE);
  });
  it('C-F-S4: an existing account node is re-tagged ON MATCH (runId, simulated) and its runIds list grows without duplicates', async () => {
    const { calls, driver } = fakeDriver();
    await new Neo4jCampaignGraph({ getDriver: () => driver }).upsertEdges([edge(1)], { runOf: new Map([[key('account', 1), { runId: 'SIM-2', simulated: true }]]), batch: 10 });
    const q = calls.find(c => c.query).query;
    const onMatch = q.slice(q.indexOf('ON MATCH SET a.'), q.indexOf('MERGE (i:AtoInfra'));
    expect(onMatch).toMatch(/a\.runId = r\.runId/);
    expect(onMatch).toMatch(/a\.simulated = r\.simulated/);
    expect(onMatch).toMatch(/a\.runIds = CASE WHEN r\.runId IS NULL OR r\.runId IN coalesce\(a\.runIds, \[\]\)/);
    expect(q).toMatch(/ON CREATE SET a\.runId = r\.runId, a\.simulated = r\.simulated, a\.runIds = CASE WHEN r\.runId IS NULL THEN \[\] ELSE \[r\.runId\] END/);
  });
  it('refuses a row with a raw value (defence in depth)', async () => {
    const { driver } = fakeDriver();
    await expect(new Neo4jCampaignGraph({ getDriver: () => driver }).upsertEdges([{ ...edge(1), infra: '203.0.113.9' }], { runOf: new Map(), batch: 10 })).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(new Neo4jCampaignGraph({ getDriver: () => driver }).upsertEdges([{ ...edge(1), net: 'office' }], { runOf: new Map(), batch: 10 })).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
  it('sharedInfra maps records (first-seen time included when present); deleteRun removes the run\'s accounts then orphaned infrastructure', async () => {
    const { calls, driver } = fakeDriver([{ infra: key('bank', 1), kind: 'bank', net: null, users: [{ account: key('account', 1), edge: 'bank', ts: '2026-12-12T10:05:00.000Z', first: '2026-12-12T10:00:00.000Z' }, { account: key('account', 2), edge: 'payout', ts: '2026-12-12T10:06:00.000Z' }], n: 2 }]);
    const g = new Neo4jCampaignGraph({ getDriver: () => driver });
    expect(await g.sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50, limit: 5000 })).toEqual([{ infra: key('bank', 1), kind: 'bank', net: null, users: [{ account: key('account', 1), edge: 'bank', ts: '2026-12-12T10:05:00.000Z', first: '2026-12-12T10:00:00.000Z' }, { account: key('account', 2), edge: 'payout', ts: '2026-12-12T10:06:00.000Z' }] }]);
    const shared = calls.find(c => c.query?.includes('collect(DISTINCT a.key)'));
    expect(shared.params.since).toBe('2026-12-05T00:00:00.000Z');
    expect(shared.query).toMatch(/first: u\.firstTs/);
    await g.deleteRun('SIM-1');
    const q = calls.filter(c => c.query).map(c => c.query);
    expect(q.some(s => /MATCH \(a:AtoAccount \{runId: \$runId\}\)/.test(s) && /DETACH DELETE a/.test(s))).toBe(true);
    expect(q.some(s => /\$runId IN coalesce\(a\.runIds, \[\]\)/.test(s) && /DETACH DELETE a/.test(s))).toBe(true);   // C-F-S4
    expect(q.some(s => /WHERE NOT \(i\)--\(\)/.test(s))).toBe(true);
    expect(q.every(s => !BARE_CREATE.test(s))).toBe(true);
    await expect(g.deleteRun('not a run')).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
  it('a driver error propagates with a code (never the message); no driver -> neo4j_unavailable', async () => {
    const g = new Neo4jCampaignGraph({ getDriver: () => ({ session: () => ({ executeRead: async () => { throw Object.assign(new Error('ServiceUnavailable: neo4j:secret@host'), { code: 'ServiceUnavailable' }); }, close: async () => {} }) }) });
    const err = await g.sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50 }).catch(e => e);
    expect(err).toMatchObject({ code: 'ServiceUnavailable' });
    expect(err.message).not.toMatch(/secret/);
    await expect(new Neo4jCampaignGraph({ getDriver: () => null }).sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50 })).rejects.toMatchObject({ code: 'neo4j_unavailable' });
    expect(await new Neo4jCampaignGraph({ getDriver: () => null }).ready()).toBe(false);
  });
  it('fix 5: a transaction that does not settle (driver retries against a down Neo4j) is bounded by timeoutMs; the session is closed', async () => {
    let closed = 0;
    const g = new Neo4jCampaignGraph({ timeoutMs: 40, getDriver: () => ({ session: () => ({ executeRead: () => new Promise(() => {}), executeWrite: () => new Promise(() => {}), close: async () => { closed++; } }) }) });
    const t0 = Date.now();
    await expect(g.sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50 })).rejects.toMatchObject({ code: 'neo4j_timeout' });
    await expect(g.upsertEdges([edge(1)], { runOf: new Map(), batch: 10 })).rejects.toMatchObject({ code: 'neo4j_timeout' });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(closed).toBe(2);
  });
  it('fix 6: a deleteRun that still finds full batches after its round cap reports deleteRun_incomplete (never a short count)', async () => {
    const { driver } = fakeDriver([{ n: 10000 }]);
    await expect(new Neo4jCampaignGraph({ getDriver: () => driver }).deleteRun('SIM-1')).rejects.toMatchObject({ code: 'deleteRun_incomplete' });
  });
  it('the schema statements are constraints / indexes only (IF NOT EXISTS), run in write transactions', async () => {
    const { calls, driver } = fakeDriver();
    await new Neo4jCampaignGraph({ getDriver: () => driver }).ensureSchema();
    const q = calls.filter(c => c.query).map(c => c.query);
    expect(q.length).toBeGreaterThanOrEqual(3);
    for (const s of q) expect(s).toMatch(/^CREATE (CONSTRAINT|INDEX) ato_\w+ IF NOT EXISTS/);
  });
  it('the edge kinds and network types come from the one constants module (no JSON config load at import)', () => {
    const imports = (f) => findImports(readFileSync(path.join(HERE, '../campaigns', f), 'utf8'));
    for (const f of ['neo4j-graph.js', 'store.js']) {
      expect(imports(f)).toContain('./kinds.js');
      expect(imports(f)).not.toContain('./config.js');
    }
    const src = readFileSync(path.join(HERE, '../campaigns/neo4j-graph.js'), 'utf8');
    expect(src).not.toMatch(/new Set\(\[\s*'login'/);
    expect(src).not.toMatch(/'residential',\s*'mobile'/);
    expect(imports('kinds.js')).toEqual([]);
  });
});

describe('MemoryCampaignGraph (same contract)', () => {
  it('merges first/last time, re-tags on match (C-F-S4) and deletes a run\'s accounts, including ones a later run re-tagged', async () => {
    const g = new MemoryCampaignGraph();
    const a = edge(1);
    const b = { ...edge(2), firstTs: '2026-12-12T09:00:00.000Z' };
    await g.upsertEdges([a, b], { runOf: new Map([[a.account, { runId: 'SIM-1', simulated: true }], [b.account, { runId: 'SIM-1', simulated: true }]]) });
    await g.upsertEdges([{ ...a, lastTs: '2026-12-12T11:00:00.000Z', firstTs: '2026-12-12T10:01:00.000Z' }], { runOf: new Map([[a.account, { runId: 'SIM-2', simulated: true }]]) });
    const [row] = await g.sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50 });
    expect(row.users.find(u => u.account === a.account)).toEqual({ account: a.account, edge: 'bank', ts: '2026-12-12T11:00:00.000Z', first: '2026-12-12T10:00:00.000Z' });
    expect(g.accounts.get(a.account)).toEqual({ runId: 'SIM-2', simulated: true, runIds: ['SIM-1', 'SIM-2'] });
    expect(await g.deleteRun('SIM-1')).toBe(2);   // b (tagged SIM-1) and a (re-tagged SIM-2, but SIM-1 in runIds)
    expect(await g.sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50 })).toEqual([]);
    expect(g.edges.size).toBe(0);
  });
});
