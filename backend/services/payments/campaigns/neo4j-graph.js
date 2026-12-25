// backend/services/payments/campaigns/neo4j-graph.js
/**
 * The payments ring graph in Neo4j (plan P4 ruling 13). Keyed infrastructure keys only (pia_/pic_/pid_/pii_/pis_ + 24
 * letters): no buyer id, card, device, IP, address, BIN or raw value is ever a property. Labels are payments-namespaced and
 * distinct from ATO's (PayAccount / PayInfra / PAY_USED). Idempotent MERGE (never a bare CREATE), bounded batches, a 10 s
 * transaction bound raced client-side, code-only errors. Cleanup by runId deletes the run's account nodes, then orphaned
 * infrastructure (bounded rounds).
 * Known limits (as ATO's adapter): live account nodes (runId null) and stale edges are never pruned (no retention; each tick
 * re-MERGEs the job's Postgres window); an account node takes the runId / simulated of the latest merged edge (runIds keeps
 * every run, so deleteRun still finds it and detaches a node another run still lists); a tick racing a run cleanup can re-MERGE that run's nodes (re-run the cleanup).
 */
import neo4j from 'neo4j-driver';
import { infraKindOf } from '../../../agents/core/payment-risk/hashing.js';
import { GRAPH_KINDS } from '../../../agents/core/payment-risk/campaign-detect.js';
import { RUN_ID_RE, TS_RE } from '../constants.js';

export const PAY_GRAPH_LABELS = Object.freeze({ account: 'PayAccount', infra: 'PayInfra', rel: 'PAY_USED' });
const UPSERT = `UNWIND $rows AS r
MERGE (a:PayAccount {key: r.account})
  ON CREATE SET a.runId = r.runId, a.simulated = r.simulated, a.runIds = CASE WHEN r.runId IS NULL THEN [] ELSE [r.runId] END
  ON MATCH SET a.runId = r.runId, a.simulated = r.simulated,
               a.runIds = CASE WHEN r.runId IS NULL OR r.runId IN coalesce(a.runIds, []) THEN coalesce(a.runIds, []) ELSE coalesce(a.runIds, []) + r.runId END
MERGE (i:PayInfra {key: r.infra})
  ON CREATE SET i.kind = r.kind
MERGE (a)-[u:PAY_USED {edge: r.kind}]->(i)
  ON CREATE SET u.firstTs = r.firstTs, u.lastTs = r.lastTs
  ON MATCH SET u.firstTs = CASE WHEN r.firstTs < u.firstTs THEN r.firstTs ELSE u.firstTs END,
               u.lastTs = CASE WHEN r.lastTs > u.lastTs THEN r.lastTs ELSE u.lastTs END`;
const SHARED = `MATCH (a:PayAccount)-[u:PAY_USED]->(i:PayInfra)
WHERE u.lastTs >= $since
WITH i, collect(DISTINCT a.key) AS accounts, collect({account: a.key, first: u.firstTs, last: u.lastTs}) AS users
WHERE size(accounts) >= 2 AND size(accounts) <= $maxShare
RETURN i.key AS infra, i.kind AS kind, users
ORDER BY infra
LIMIT $limit`;
const SCHEMA = [
  'CREATE CONSTRAINT pay_account_key IF NOT EXISTS FOR (a:PayAccount) REQUIRE a.key IS UNIQUE',
  'CREATE CONSTRAINT pay_infra_key IF NOT EXISTS FOR (i:PayInfra) REQUIRE i.key IS UNIQUE',
  'CREATE INDEX pay_account_run IF NOT EXISTS FOR (a:PayAccount) ON (a.runId)',
  'CREATE INDEX pay_used_last IF NOT EXISTS FOR ()-[u:PAY_USED]-() ON (u.lastTs)'
];
const DELETE_BATCH = 10000;
export const DELETE_ROUNDS = 100;
// Ruling 23 (review M2): a node is deleted only when it belongs to the cleaned run alone (its latest edge is that run's and every
// run it lists is that run); a node that also lists another run, or whose latest edge is live, is detached (the run id leaves
// runIds; runId falls back to the last remaining run), never deleted.
const DELETE_RUN_ONLY = `MATCH (a:PayAccount {runId: $runId}) WHERE all(r IN coalesce(a.runIds, []) WHERE r = $runId) WITH a LIMIT ${DELETE_BATCH} DETACH DELETE a RETURN count(*) AS n`;
const DETACH_RUN = `MATCH (a:PayAccount) WHERE $runId IN coalesce(a.runIds, []) OR a.runId = $runId WITH a LIMIT ${DELETE_BATCH}
WITH a, [r IN coalesce(a.runIds, []) WHERE r <> $runId] AS rest
SET a.runIds = rest, a.runId = CASE WHEN a.runId = $runId THEN last(rest) ELSE a.runId END
RETURN count(*) AS n`;
const DELETE_ORPHANS = `MATCH (i:PayInfra) WHERE NOT (i)--() WITH i LIMIT ${DELETE_BATCH} DELETE i RETURN count(*) AS n`;
const invalid = () => Object.assign(new Error('graph row invalid'), { code: 'graph_row_invalid' });
const toNum = (n) => (typeof n === 'number' ? n : Number(n?.toNumber?.() ?? 0));
const runOk = (r) => r === null || r === undefined || RUN_ID_RE.test(String(r));

export class Neo4jPaymentsGraph {
  constructor({ getDriver, timeoutMs = 10000 }) { this.kind = 'neo4j'; this.getDriver = getDriver; this.timeoutMs = timeoutMs; }

  /** One transaction raced client-side against timeoutMs (the driver retries transient failures for up to its own retry
   *  time); errors carry the driver's code only, never its message; a timed-out session is closed without waiting. */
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
      if (timedOut) session.close().catch(() => {}); else await session.close().catch(() => {});
    }
  }

  async ready() { try { await this._tx('read', 'RETURN 1 AS ok', {}); return true; } catch { return false; } }
  async ensureSchema() { for (const q of SCHEMA) await this._tx('write', q, {}); }

  /** Validates EVERY row before any write (keys only: an account key, a graph-kind infra key of that kind, ISO instants, a
   *  run id or null), then MERGEs bounded slices. */
  async upsertEdges(aggregated, { runOf = new Map(), batch = 500 } = {}) {
    const rows = (aggregated || []).map((a) => {
      const run = runOf.get(a?.account) ?? { runId: null, simulated: false };
      if (infraKindOf(a?.account) !== 'account' || !GRAPH_KINDS.includes(a.kind) || infraKindOf(a.infra) !== a.kind
        || !TS_RE.test(String(a.firstTs)) || !TS_RE.test(String(a.lastTs)) || !runOk(run.runId)) throw invalid();
      return { account: a.account, infra: a.infra, kind: a.kind, firstTs: a.firstTs, lastTs: a.lastTs, runId: run.runId ?? null, simulated: run.simulated === true };
    });
    const size = Math.min(1000, Math.max(1, Math.trunc(batch) || 500));
    for (let i = 0; i < rows.length; i += size) await this._tx('write', UPSERT, { rows: rows.slice(i, i + size) });
  }

  async sharedInfra({ sinceIso, maxShare, limit = 5000 }) {
    const res = await this._tx('read', SHARED, { since: sinceIso, maxShare: neo4j.int(maxShare), limit: neo4j.int(limit) });
    return (res.records || []).map(r => ({
      infra: r.get('infra'), kind: r.get('kind'),
      users: (r.get('users') || []).map(u => ({ account: u.account, first: u.first, last: u.last }))
    }));
  }

  /** Deletes the account nodes that belong to the run alone, detaches the run from every other node listing it, then deletes
   *  orphaned infrastructure, in bounded rounds. Returns the number of account nodes deleted (detached nodes and orphans are
   *  not counted). */
  async deleteRun(runId) {
    if (!RUN_ID_RE.test(String(runId))) throw invalid();
    const deleted = await this._drain(DELETE_RUN_ONLY, { runId });
    await this._drain(DETACH_RUN, { runId });
    await this._drain(DELETE_ORPHANS, {});
    return deleted;
  }

  /** Repeats a bounded delete until a batch comes back short; still full after DELETE_ROUNDS -> deleteRun_incomplete. */
  async _drain(query, params) {
    let total = 0;
    for (let round = 0; round < DELETE_ROUNDS; round++) {
      const res = await this._tx('write', query, params);
      const n = toNum(res.records?.[0]?.get('n'));
      total += n;
      if (n < DELETE_BATCH) return total;
    }
    throw Object.assign(new Error(`deleteRun incomplete after ${DELETE_ROUNDS} rounds`), { code: 'deleteRun_incomplete' });
  }
}
