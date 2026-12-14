// backend/services/ato/campaigns/neo4j-graph.js
/**
 * Neo4j store of the campaign graph (plan ATO-4 rulings 13-14, 21): (:AtoAccount {key, runId, simulated, runIds})
 * -[:ATO_USED {edge, firstTs, lastTs}]-> (:AtoInfra {key, kind, net}). Keys are keyed HMACs only (rows are validated);
 * no bank value, IP, fingerprint, email or phone is ever a property. Idempotent MERGE (re-running a window changes
 * nothing but lastTs / firstTs), never a bare CREATE; bounded batches; a transaction timeout; the session always closed.
 * Errors propagate with the driver's code only (never its message); the campaign service makes them fail-soft.
 * C-F-S4: an account node is re-tagged with the latest run ON MATCH too and keeps every run in `runIds`, so a run that
 * reuses an account after an earlier graph cleanup failed is still cleaned by either run's deleteRun.
 * Every transaction is bounded client-side by timeoutMs (review fix 5): the driver retries transient failures (a down
 * Neo4j) for up to its maxTransactionRetryTime (30 s by default, on the shared driver), so a race rejects with
 * `neo4j_timeout` and closes the session without waiting, and a tick fails soft within timeoutMs.
 * Known limits (documented):
 * - Real-account nodes (runId null) and stale edges are never pruned (no retention); the graph mirrors the job's Postgres
 *   window (each tick re-MERGEs it, F-m6).
 * - ON MATCH re-tagging (review fix 8): an account node takes the runId / simulated of the LATEST merged edge of its
 *   account. One account with both real and simulated events (a simulator run reuses real seller ids) flips between
 *   `runId: null, simulated: false` and the run's tag from batch to batch; runIds still lists every run, so deleteRun
 *   finds it, and deleting it also drops the account's real edges until the next tick re-MERGEs them from Postgres.
 */
import neo4j from 'neo4j-driver';
import { INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';
import { RUN_ID_RE } from '../constants.js';
import { EDGES, NETWORK_KINDS } from './kinds.js';

const UPSERT = `UNWIND $rows AS r
MERGE (a:AtoAccount {key: r.account})
  ON CREATE SET a.runId = r.runId, a.simulated = r.simulated, a.runIds = CASE WHEN r.runId IS NULL THEN [] ELSE [r.runId] END
  ON MATCH SET a.runId = r.runId, a.simulated = r.simulated,
               a.runIds = CASE WHEN r.runId IS NULL OR r.runId IN coalesce(a.runIds, []) THEN coalesce(a.runIds, []) ELSE coalesce(a.runIds, []) + r.runId END
MERGE (i:AtoInfra {key: r.infra})
  ON CREATE SET i.kind = r.kind
SET i.net = coalesce(r.net, i.net)
MERGE (a)-[u:ATO_USED {edge: r.edge}]->(i)
  ON CREATE SET u.firstTs = r.firstTs, u.lastTs = r.lastTs
  ON MATCH SET u.firstTs = CASE WHEN r.firstTs < u.firstTs THEN r.firstTs ELSE u.firstTs END,
               u.lastTs = CASE WHEN r.lastTs > u.lastTs THEN r.lastTs ELSE u.lastTs END`;
const SHARED = `MATCH (a:AtoAccount)-[u:ATO_USED]->(i:AtoInfra)
WHERE u.lastTs >= $since
WITH i, collect(DISTINCT a.key) AS accounts, collect({account: a.key, edge: u.edge, ts: u.lastTs, first: u.firstTs}) AS users
WHERE size(accounts) >= 2 AND size(accounts) <= $maxShare
RETURN i.key AS infra, i.kind AS kind, i.net AS net, users
ORDER BY infra
LIMIT $limit`;
const SCHEMA = [
  'CREATE CONSTRAINT ato_account_key IF NOT EXISTS FOR (a:AtoAccount) REQUIRE a.key IS UNIQUE',
  'CREATE CONSTRAINT ato_infra_key IF NOT EXISTS FOR (i:AtoInfra) REQUIRE i.key IS UNIQUE',
  'CREATE INDEX ato_account_run IF NOT EXISTS FOR (a:AtoAccount) ON (a.runId)',
  'CREATE INDEX ato_used_last IF NOT EXISTS FOR ()-[u:ATO_USED]-() ON (u.lastTs)'
];
// Bounded deletes: each statement removes at most DELETE_BATCH nodes; repeated until a batch comes back short.
const DELETE_BATCH = 10000;
export const DELETE_ROUNDS = 100;
const DELETE_TAGGED = `MATCH (a:AtoAccount {runId: $runId}) WITH a LIMIT ${DELETE_BATCH} DETACH DELETE a RETURN count(*) AS n`;
const DELETE_LISTED = `MATCH (a:AtoAccount) WHERE $runId IN coalesce(a.runIds, []) WITH a LIMIT ${DELETE_BATCH} DETACH DELETE a RETURN count(*) AS n`;
const DELETE_ORPHANS = `MATCH (i:AtoInfra) WHERE NOT (i)--() WITH i LIMIT ${DELETE_BATCH} DELETE i RETURN count(*) AS n`;
const NETS = new Set([null, ...NETWORK_KINDS]);
const invalid = () => Object.assign(new Error('graph row invalid'), { code: 'graph_row_invalid' });
const toNum = (n) => (typeof n === 'number' ? n : Number(n?.toNumber?.() ?? 0));

export class Neo4jCampaignGraph {
  constructor({ getDriver, timeoutMs = 10000 }) { this.kind = 'neo4j'; this.getDriver = getDriver; this.timeoutMs = timeoutMs; }

  async _tx(mode, query, params) {
    let driver = null;
    try { driver = this.getDriver(); } catch { driver = null; }
    if (!driver) throw Object.assign(new Error('neo4j driver unavailable'), { code: 'neo4j_unavailable' });
    const session = driver.session({ defaultAccessMode: mode === 'write' ? neo4j.session.WRITE : neo4j.session.READ });
    let timer;
    let timedOut = false;
    try {
      const work = (tx) => tx.run(query, params);
      const run = Promise.resolve().then(() => (mode === 'write' ? session.executeWrite(work, { timeout: this.timeoutMs }) : session.executeRead(work, { timeout: this.timeoutMs })));
      run.catch(() => {});
      const late = new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(Object.assign(new Error('neo4j timeout'), { code: 'neo4j_timeout' })); }, this.timeoutMs); timer.unref?.(); });
      return await Promise.race([run, late]);
    } catch (err) {
      throw Object.assign(new Error('neo4j query failed'), { code: String(err?.code || 'neo4j_error').slice(0, 64) });
    } finally {
      clearTimeout(timer);
      // never wait on a session whose transaction is still retrying
      if (timedOut) session.close().catch(() => {}); else await session.close().catch(() => {});
    }
  }

  async ready() { try { await this._tx('read', 'RETURN 1 AS ok', {}); return true; } catch { return false; } }
  async ensureSchema() { for (const q of SCHEMA) await this._tx('write', q, {}); }

  async upsertEdges(aggregated, { runOf = new Map(), batch = 500 } = {}) {
    const rows = aggregated.map((a) => {
      const run = runOf.get(a.account) ?? { runId: null, simulated: false };
      if (!INFRA_KEY_RE.test(String(a.account)) || !INFRA_KEY_RE.test(String(a.infra)) || !String(a.infra).startsWith(`${a.kind}:`) || !EDGES.has(a.edge) || !NETS.has(a.net ?? null) || (run.runId !== null && run.runId !== undefined && !RUN_ID_RE.test(String(run.runId)))) throw invalid();
      return { account: a.account, infra: a.infra, kind: a.kind, edge: a.edge, net: a.net ?? null, firstTs: a.firstTs, lastTs: a.lastTs, runId: run.runId ?? null, simulated: run.simulated === true };
    });
    const size = Math.max(1, Math.trunc(batch) || 500);
    for (let i = 0; i < rows.length; i += size) await this._tx('write', UPSERT, { rows: rows.slice(i, i + size) });
  }

  async sharedInfra({ sinceIso, maxShare, limit = 5000 }) {
    const res = await this._tx('read', SHARED, { since: sinceIso, maxShare: neo4j.int(maxShare), limit: neo4j.int(limit) });
    return res.records.map(r => ({
      infra: r.get('infra'), kind: r.get('kind'), net: r.get('net') ?? null,
      users: (r.get('users') || []).map(u => ({ account: u.account, edge: u.edge, ts: u.ts, ...(u.first ? { first: u.first } : {}) }))
    }));
  }

  /** Deletes the run's account nodes (tagged with it, or listing it in runIds) and then orphaned infrastructure nodes, in
   *  bounded batches. Returns the number of account nodes deleted. */
  async deleteRun(runId) {
    if (!RUN_ID_RE.test(String(runId))) throw invalid();
    let deleted = 0;
    for (const q of [DELETE_TAGGED, DELETE_LISTED]) deleted += await this._drain(q, { runId });
    await this._drain(DELETE_ORPHANS, {});
    return deleted;
  }

  /** Repeats a bounded delete until a batch comes back short; still full after DELETE_ROUNDS -> deleteRun_incomplete
   *  (review fix 6: never a silently short count; re-run the cleanup). */
  async _drain(query, params) {
    let total = 0;
    for (let round = 0; round < DELETE_ROUNDS; round++) {
      const res = await this._tx('write', query, params);
      const n = toNum(res.records?.[0]?.get('n'));
      total += n;
      if (n < DELETE_BATCH) return total;
    }
    throw Object.assign(new Error(`deleteRun incomplete after ${DELETE_ROUNDS} rounds (${total} deleted)`), { code: 'deleteRun_incomplete' });
  }
}
