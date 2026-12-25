// backend/services/kya/farms/graph.js — operators, agents, keys, principals and what they share, in Neo4j (plan K3 Task 5). It is for
// looking at: the farm job decides from Postgres and only writes here (service.js).
//  * Neo4j is shared with Payments and ATO: labels, relations, constraints and indexes here are KYA's own, and no statement matches
//    a node without a label. Statements are constants; every value is a parameter.
//  * A node belongs to one run: its `id` is the run (or `live`) and its key, so the same principal in two runs is two nodes, and
//    deleting a run leaves nothing behind and touches no other.
//  * Only opaque ids (operator, agent, key ref) and keyed hashes; every row is checked before the first write.
// Errors are codes. Known limit: live nodes are never pruned, and a tick that runs during a cleanup can write a run's nodes again (then
// clean it up again).
import neo4j from 'neo4j-driver';
import { HASH_KINDS, HASH_BODY_RE_SOURCE } from '../../../agents/core/agent-identity/hashing.js';
import { KEY_FIELD_KINDS } from '../../../agents/core/agent-identity/farm-detect.js';
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { INFRA_LINK_KINDS } from '../behaviour/constants.js';
import { AGENT_ID_RE, KEY_REF_RE, OPERATOR_ID_RE, RUN_ID_RE } from '../constants.js';
import { assertTimeoutMs, withTimeout } from '../timeouts.js';

export const KYA_GRAPH_LABELS = Object.freeze({ operator: 'KyaOperator', agent: 'KyaAgent', key: 'KyaKey', principal: 'KyaPrincipal', infra: 'KyaInfra' });
export const GRAPH_TIMEOUT_MS = 10000;
const LABELS = Object.values(KYA_GRAPH_LABELS);
const snake = (label) => label.replace(/(?!^)[A-Z]/g, c => `_${c}`).toLowerCase();
const SCHEMA = [
  ...LABELS.map(l => `CREATE CONSTRAINT ${snake(l)}_id IF NOT EXISTS FOR (n:${l}) REQUIRE n.id IS UNIQUE`),
  ...LABELS.map(l => `CREATE INDEX ${snake(l)}_run IF NOT EXISTS FOR (n:${l}) ON (n.runId)`),
  'CREATE INDEX kya_used_last IF NOT EXISTS FOR ()-[u:KYA_USED]-() ON (u.lastTs)'
];
const node = (name, label, value) => `MERGE (${name}:${label} {id: ${value}.id}) ON CREATE SET ${name}.key = ${value}.key, ${name}.runId = r.runId, ${name}.simulated = r.simulated`;
const UPSERT = `UNWIND $rows AS r
${node('o', 'KyaOperator', 'r.operator')}
${node('a', 'KyaAgent', 'r.agent')}
${node('k', 'KyaKey', 'r.key')}
${node('p', 'KyaPrincipal', 'r.principal')}
MERGE (o)-[:KYA_RUNS]->(a)
MERGE (a)-[:KYA_SIGNS_WITH]->(k)
MERGE (a)-[:KYA_ACTS_FOR]->(p)
WITH r, p UNWIND r.infra AS x
${node('i', 'KyaInfra', 'x')}, i.kind = x.kind
MERGE (p)-[u:KYA_USED {operatorId: r.operatorId}]->(i)
  ON CREATE SET u.firstTs = r.ts, u.lastTs = r.ts
  ON MATCH SET u.firstTs = CASE WHEN r.ts < u.firstTs THEN r.ts ELSE u.firstTs END, u.lastTs = CASE WHEN r.ts > u.lastTs THEN r.ts ELSE u.lastTs END`;
const LINKED = `MATCH (p:KyaPrincipal)-[u:KYA_USED]->(i:KyaInfra) WHERE u.lastTs >= $since
WITH i, u.operatorId AS operatorId, collect(DISTINCT p.key) AS principals WHERE size(principals) >= 2
RETURN operatorId, i.runId AS runId, i.kind AS kind, i.key AS key, principals ORDER BY operatorId, runId, key LIMIT $limit`;
const LINK_COLUMNS = ['operatorId', 'runId', 'kind', 'key', 'principals'];
const DELETE_BATCH = 10000;
const DELETE_ROUNDS = 100;
const deleteOf = (label) => `MATCH (n:${label} {runId: $runId}) WITH n LIMIT ${DELETE_BATCH} DETACH DELETE n RETURN count(*) AS n`;

const fault = (code, message = code) => Object.assign(new Error(message), { code });
const refuse = () => { throw fault('graph_row_invalid'); };
const isOf = (re) => (v) => typeof v === 'string' && re.test(v);
const [isOperator, isAgent, isKeyRef, isRun] = [OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE, RUN_ID_RE].map(isOf);
const isHash = Object.fromEntries(['principal', ...INFRA_LINK_KINDS].map(kind => [kind, isOf(new RegExp(`^${HASH_KINDS[kind]}${HASH_BODY_RE_SOURCE}$`))]));
const INFRA_FIELDS = Object.entries(KEY_FIELD_KINDS).filter(([, kind]) => INFRA_LINK_KINDS.includes(kind));

function graphRow(r) {
  const runId = r?.runId ?? null;
  const ok = isOperator(r?.operatorId) && isAgent(r.agentId) && isKeyRef(r.keyRef) && isHash.principal(r.principalKey) && isIsoTs(r.ts) && typeof r.simulated === 'boolean' && (runId === null || isRun(runId))
    && INFRA_FIELDS.every(([field, kind]) => (r[field] ?? null) === null || isHash[kind](r[field]));
  if (!ok) refuse();
  const of = (key) => ({ id: `${runId ?? 'live'}|${key}`, key });
  return {
    runId, simulated: r.simulated, ts: r.ts, operatorId: r.operatorId, operator: of(r.operatorId), agent: of(r.agentId), key: of(r.keyRef), principal: of(r.principalKey),
    infra: INFRA_FIELDS.filter(([field]) => r[field]).map(([field, kind]) => ({ ...of(r[field]), kind }))
  };
}

export class Neo4jKyaGraph {
  /** `getDriver`: the shared driver, or null while there is none. */
  constructor({ getDriver, timeoutMs = GRAPH_TIMEOUT_MS }) { Object.assign(this, { getDriver, timeoutMs: assertTimeoutMs(timeoutMs) }); }

  /** One transaction. The wait is bounded here too: the driver retries a transient failure for longer than its transaction may take. */
  async _tx(mode, query, params = {}) {
    const driver = this.getDriver();
    if (!driver) throw fault('neo4j_unavailable');
    const session = driver.session({ defaultAccessMode: mode === 'write' ? neo4j.session.WRITE : neo4j.session.READ });
    try {
      const run = session[mode === 'write' ? 'executeWrite' : 'executeRead'](tx => tx.run(query, params), { timeout: this.timeoutMs });
      return await withTimeout(run, this.timeoutMs, 'neo4j_timeout');
    } catch (err) {
      throw fault(typeof err?.code === 'string' ? err.code.slice(0, 64) : 'neo4j_error', 'neo4j query failed');
    } finally { Promise.resolve(session.close()).catch(() => {}); }   // a session whose transaction hangs may close late
  }

  async ensureSchema() { for (const q of SCHEMA) await this._tx('write', q); }

  /** `rows`: kya_behaviour rows, each with operator, agent, key and principal. Writing a row again changes nothing. */
  async upsert(rows, { batch = 500 } = {}) {
    const checked = rows.map(graphRow);
    for (let i = 0; i < checked.length; i += batch) await this._tx('write', UPSERT, { rows: checked.slice(i, i + batch) });
  }

  /** What at least two principals of one operator (and run) used since then: { rows: [{ operatorId, runId, kind, key, principals }],
   *  truncated }. */
  async linkedRows({ sinceIso, limit = 5000 }) {
    if (!isIsoTs(sinceIso) || !Number.isSafeInteger(limit) || limit < 1) refuse();
    const { records } = await this._tx('read', LINKED, { since: sinceIso, limit: neo4j.int(limit + 1) });
    const rows = records.map(r => Object.fromEntries(LINK_COLUMNS.map(c => [c, r.get(c)])));
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }

  /** Deletes the run's nodes with their relations. -> how many nodes. */
  async deleteRun(runId) {
    if (!isRun(runId)) refuse();
    let total = 0;
    for (const label of LABELS) total += await this._drain(deleteOf(label), { runId });
    return total;
  }
  async _drain(query, params) {
    let total = 0;
    for (let round = 0; round < DELETE_ROUNDS; round++) {
      const n = Number((await this._tx('write', query, params)).records[0]?.get('n') ?? 0);   // a driver Integer or a number
      total += n;
      if (n < DELETE_BATCH) return total;
    }
    throw fault('graph_delete_incomplete');
  }
}
