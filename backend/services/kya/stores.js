// backend/services/kya/stores.js — six of the K1 tables (ground truth has its own module, simulator only), the three K2 tables and the K4 one behind one whitelisting store (plan K1 R8, ruling 15). A row is
// written with exactly its table's fields (anything else — a raw principal id, a legal name, a private key member — is
// dropped before db_ops sees it), a value that cannot be stored as given is refused (never silently turned into null), and
// every written row carries runId + simulated; reads are exhaustive (queryAllWhere) or ts-bounded. Every db_ops call is awaited.
// Only TOP-LEVEL fields are whitelisted: a nested value (kyb, history, pendingApproval, scope, reservations) is stored as
// given, so callers build it field by field. A read that does not settle in time is rejected (kya_store_timeout), so it cannot
// hold a request or a lock forever; a write is never timed out (nobody could tell whether it was stored). update() replaces the stored row, so it takes the FULL row.
import { RUN_ID_RE } from '../../agents/core/account-security/event-schema.js';
import { assertField, isIsoTs, rowData, queryAllByRun, queryAllWhere } from '../../agents/core/account-security/fields.js';
import { KYA_TABLES, KYA_K2_TABLES } from './tables.js';
import { HASH_KINDS, HASH_BODY_RE_SOURCE } from '../../agents/core/agent-identity/hashing.js';
import { REPUTATION_CODES, REPUTATION_STATES } from '../../agents/core/agent-identity/reputation.js';   // plain code: nothing here may load a K3 definition file (plan K3 R14)
import { isTime, isVersion, listOf, numberIn, objectOf, oneOf, wholeUpTo } from './shapes.js';
import { STORE_TIMEOUT_MS, assertTimeoutMs, withTimeout } from './timeouts.js';

export const STORE_FIELDS = Object.freeze({
  kya_operators: [
    'operatorId', 'status', 'legalNameHash', 'country', 'registryHash', 'domainHash', 'kyb', 'rootKeyRef', 'pendingApproval',
    'history', 'reputation', 'createdAt', 'updatedAt', 'runId', 'simulated'
  ],
  kya_agents: ['agentId', 'operatorId', 'agentRef', 'purpose', 'categories', 'status', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_keys: ['keyId', 'keyRef', 'role', 'operatorId', 'agentId', 'publicJwk', 'status', 'validFrom', 'validTo', 'overlapUntil', 'rotatedAt', 'replacedBy', 'revokedAt', 'revokedBy', 'revokedByReviewer', 'revocationReason', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_principal_credentials: ['credentialId', 'thumbprint', 'principalHash', 'principalMask', 'publicJwk', 'status', 'enrolledAt', 'revokedAt', 'updatedAt', 'runId', 'simulated'],
  kya_mandates: ['mandateId', 'credentialId', 'principalHash', 'principalMask', 'agentId', 'operatorId', 'scope', 'issuedAt', 'expiresAt', 'canonical', 'principalSignature', 'status', 'spentCents', 'reservations', 'revokedAt', 'revokedBy', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_requests: [
    'requestId', 'ts', 'route', 'verdict', 'codes', 'keyId', 'keyRef', 'nonceHash', 'created', 'expires', 'components',
    'operatorId', 'agentId', 'mandateId', 'reservationId', 'ref', 'pageIds', 'promoKey', 'httpStatus', 'verifyMs', 'totalMs',
    'runId', 'simulated'
  ],
  kya_verifications: ['verificationId', 'version', 'requestId', 'checkoutId', 'ts', 'result', 'codes', 'mandateCheck', 'headroom', 'operatorStanding', 'operatorId', 'agentId', 'keyRef', 'mandateId', 'reservationId', 'amountCents', 'currency', 'hijack', 'hijackLater', 'decision', 'outcome', 'outcomeAt', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_actions: ['actionId', 'verificationId', 'checkoutId', 'subjectKind', 'subjectId', 'policyId', 'policyVersion', 'mode', 'fallback', 'action', 'outcome', 'reasonCodes', 'late', 'ts', 'createdAt', 'runId', 'simulated'],
  kya_pages: ['pageId', 'counterparty', 'category', 'text', 'textHash', 'scan', 'steer', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_liability: [
    'liabilityId', 'disputeId', 'checkoutId', 'requestId', 'mandateId', 'agentId', 'operatorId', 'keyRef', 'status', 'version', 'proposal', 'pendingApproval',
    'confirmed', 'reopened', 'recovery', 'attention', 'attentionCodes', 'history', 'createdAt', 'updatedAt', 'runId', 'simulated'
  ]
});
/** The field of a row that holds its primary key. */
export const ID_FIELD = Object.freeze({
  kya_operators: 'operatorId', kya_agents: 'agentId', kya_keys: 'keyId', kya_principal_credentials: 'credentialId', kya_mandates: 'mandateId', kya_requests: 'requestId',
  kya_verifications: 'verificationId', kya_actions: 'actionId', kya_pages: 'pageId',
  kya_liability: 'liabilityId'
});
const PK = { ...KYA_TABLES, ...KYA_K2_TABLES, kya_liability: 'liability_id' };   // the last one restated: nothing here loads a K4 file (a test compares them)
const refuse = (code) => { throw Object.assign(new Error(code), { code }); };   // codes only: never the refused value
const isText = (v) => typeof v === 'string' && v !== '';
/** The fields a subject's list can also be filtered on. */
const FILTER_FIELDS = Object.freeze(['result', 'runId', 'simulated']);
/** The rows of one run, or with `runId` null the live ones: rows that are not simulated and name no run. */
const runFilter = (runId) => (runId === null ? { simulated: 'false' } : { runId });
const OPERATOR_LIST_MAX = 2000;
const X_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MASK_RE = /^[A-Za-z0-9_-]{4}…[A-Za-z0-9_-]{4}$/;   // first 4 and last 4 characters of a principal id (BYR-…GHIJ)

function maskOnly(v) {
  if (v !== null && (typeof v !== 'string' || !MASK_RE.test(v))) refuse('kya_row_value_invalid');
  return v;
}

/** A public JWK is stored as exactly { kty, crv, x } (never `d`), whatever the caller passed; anything that is not an
 *  Ed25519 public value is refused. */
function jwkOnly(j) {
  if (j === null) return null;
  if (j?.kty !== 'OKP' || j.crv !== 'Ed25519' || typeof j.x !== 'string' || !X_RE.test(j.x)) refuse('kya_row_value_invalid');
  return { kty: j.kty, crv: j.crv, x: j.x };
}
const PROMO_KEY_RE = new RegExp(`^${HASH_KINDS.promo}${HASH_BODY_RE_SOURCE}$`);
/** Only the keyed hash of a promo code is ever stored (plan K3 ruling S3). */
function promoKeyOnly(v) {
  if (v !== null && (typeof v !== 'string' || !PROMO_KEY_RE.test(v))) refuse('kya_row_value_invalid');
  return v;
}
/** The reputation summary of an operator (plan K3 ruling R9): what reputationScore answers, with its version and time. */
const isReputation = objectOf({
  state: oneOf(REPUTATION_STATES), score: numberIn(0, 100),
  reasons: listOf(objectOf({ code: oneOf(Object.keys(REPUTATION_CODES)), points: numberIn(0, 1e6), count: wholeUpTo(1e9) })),
  version: isVersion, computedAt: isTime
});
function reputationOnly(v) {
  if (v !== null && !isReputation(v)) refuse('field_invalid');
  return v;
}
const FIELD_CHECKS = Object.freeze({ publicJwk: jwkOnly, principalMask: maskOnly, promoKey: promoKeyOnly, reputation: reputationOnly });
/** JSON would write NaN / Infinity as null. */
const finiteOnly = (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? refuse('kya_row_value_invalid') : v);

/** What a KyaStore needs of its table: primary key, id field, the whitelist, and optionally a check of the whitelisted row. */
function specOf(table) {
  if (!Object.hasOwn(STORE_FIELDS, table)) refuse('kya_table_unknown');
  return { pk: PK[table], idField: ID_FIELD[table], fields: STORE_FIELDS[table] };
}

export function whitelistRow(table, row, spec = specOf(table)) {
  const out = {};
  for (const f of spec.fields) if (row[f] !== undefined) out[f] = Object.hasOwn(FIELD_CHECKS, f) ? FIELD_CHECKS[f](row[f]) : row[f];
  const clean = JSON.parse(JSON.stringify(out, finiteOnly));
  spec.check?.(clean);
  return clean;
}

export class KyaStore {
  /** `spec`: for a table with its own whitelist (the K3 stores). */
  constructor({ getDb, table, readTimeoutMs = STORE_TIMEOUT_MS, spec = specOf(table) }) {
    Object.assign(this, { getDb, table, spec, pk: spec.pk, idField: spec.idField, readTimeoutMs: assertTimeoutMs(readTimeoutMs) });
  }
  /** `watch` gets the read itself: it runs on after the wait for it has timed out. */
  _read(promise, timeoutMs = this.readTimeoutMs, watch = undefined) { watch?.(promise); return withTimeout(promise, timeoutMs, 'kya_store_timeout'); }
  async get(id, { watch = undefined } = {}) { return rowData(await this._read(this.getDb().getById(this.table, this.pk, id), this.readTimeoutMs, watch)); }
  /** The row as it is written: whitelisted, with an id and well-typed run tags (absent: not part of a run, not simulated). */
  _writable(row) {
    const { runId = null, simulated = false } = row;
    if (typeof simulated !== 'boolean' || (runId !== null && (typeof runId !== 'string' || !RUN_ID_RE.test(runId)))) refuse('kya_row_value_invalid');
    const clean = { ...whitelistRow(this.table, row, this.spec), runId, simulated };
    if (!isText(clean[this.idField])) refuse('kya_row_id_missing');
    return clean;
  }
  /** Upsert (db_ops.insert replaces data on conflict). */
  async put(row) {
    const clean = this._writable(row);
    await this.getDb().insert(this.table, this.pk, clean[this.idField], clean);
    return clean;
  }
  /** Update of an existing row only (no upsert). It replaces the row, so the caller passes all of it: a row without its own
   *  runId and simulated is refused (defaulting them would hide a simulated row from cleanup). A db that reports that no row
   *  matched (deleted meanwhile) is an error: the caller must not report a change that was not stored. */
  async update(row) {
    if (!['runId', 'simulated'].every(k => Object.hasOwn(row, k) && row[k] !== undefined)) refuse('kya_row_run_tags_missing');
    const clean = this._writable(row);
    const result = await this.getDb().update(this.table, this.pk, clean[this.idField], clean);
    if (result?.changes === 0) refuse('kya_row_missing');
    return clean;
  }
  /** The list reads take their own `timeoutMs`: cleanup reads a whole run and may need longer than a request may wait. */
  listByRun(runId, { timeoutMs = this.readTimeoutMs } = {}) {
    if (!isText(runId)) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    return this._read(queryAllByRun(this.getDb(), this.table, runId), timeoutMs);
  }
  listWhere(field, value, { timeoutMs = this.readTimeoutMs, watch = undefined } = {}) {
    assertField(field);
    if (!isText(value)) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    return this._read(queryAllWhere(this.getDb(), this.table, `data->>'${field}' = ?`, [value], (r) => r[field] === value), timeoutMs, watch);
  }
  /** The rows with one of the values: `chunk` values per query, one query after the other; `timeoutMs` is for each. */
  async listWhereIn(field, values, { timeoutMs = this.readTimeoutMs, chunk = 500 } = {}) {
    assertField(field);
    if (!Array.isArray(values) || !values.every(isText) || !Number.isSafeInteger(chunk) || chunk < 1) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const out = [];
    for (let i = 0; i < values.length; i += chunk) {
      const some = values.slice(i, i + chunk);
      out.push(await this._read(queryAllWhere(this.getDb(), this.table, `data->>'${field}' IN (${some.map(() => '?').join(', ')})`, some, (r) => some.includes(r[field])), timeoutMs));
    }
    return out.flat();
  }
  /** Closed farms (kya_campaigns) whose events are owed at `nowIso`. */
  listOwed(nowIso, { timeoutMs = this.readTimeoutMs } = {}) {
    if (!isIsoTs(nowIso)) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    return this._read(queryAllWhere(this.getDb(), this.table, "data->>'status' = ? AND data->>'owedUntil' >= ?", ['CLOSED', nowIso], (r) => r.status === 'CLOSED' && r.owedUntil >= nowIso), timeoutMs);
  }
  /** How many rows have this value, counted up to `max` (one query with that limit, unlike the exhaustive lists). */
  async countUpTo(field, value, max, { timeoutMs = this.readTimeoutMs, watch = undefined } = {}) {
    assertField(field);
    if (!isText(value) || !Number.isSafeInteger(max) || max < 1) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    return (await this._read(this.getDb().query(this.table, `data->>'${field}' = ?`, [value], max), timeoutMs, watch)).length;
  }
  /** How many rows have this value. Counted by the database where it can, as below. */
  async countWhere(field, value, { timeoutMs = this.readTimeoutMs, watch = undefined } = {}) {
    assertField(field);
    if (!isText(value)) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const db = this.getDb();
    const where = `data->>'${field}' = ?`;
    if (typeof db.raw !== 'function') return (await this._read(queryAllWhere(db, this.table, where, [value], (r) => r[field] === value), timeoutMs, watch)).length;
    const rows = await this._read(db.raw(`SELECT COUNT(*)::int AS n FROM ${this.table} WHERE ${where}`, [value]), timeoutMs, watch);
    if (!Number.isSafeInteger(rows?.[0]?.n)) refuse('kya_query_invalid');
    return rows[0].n;
  }
  /** Whether the run has a row here. */
  async hasRun(runId, opts) { return (await this.countUpTo('runId', runId, 1, opts)) > 0; }
  async listSince(sinceIso, limit = 20000, { timeoutMs = this.readTimeoutMs, watch = undefined } = {}) {
    if (!isIsoTs(sinceIso) || !Number.isInteger(limit) || limit < 1) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const rows = await this._read(this.getDb().query(this.table, "data->>'ts' >= ?", [sinceIso], limit + 1), timeoutMs, watch);
    const data = rows.map(rowData).filter(r => r && String(r.ts) >= sinceIso);
    return { rows: data.slice(0, limit), truncated: data.length > limit };
  }
  /** The verifications since a time that wait for a later assessment (pages were pending, no later result), the newest `limit`. The time
   *  is indexed, the rest is not: the database reads all rows of the window. Finished rows do not count towards the limit. */
  async listPendingSince(sinceIso, limit, { timeoutMs = this.readTimeoutMs } = {}) {
    if (!isIsoTs(sinceIso) || !Number.isInteger(limit) || limit < 1) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const db = this.getDb();
    const isPending = (r) => String(r?.ts) >= sinceIso && r.hijack?.pagesPending > 0 && !r.hijackLater;
    const rows = typeof db.raw === 'function'
      ? (await this._read(db.raw(`SELECT data FROM ${this.table} WHERE data->>'ts' >= ? AND data->'hijack'->>'pagesPending' <> '0' AND data->>'hijackLater' IS NULL ORDER BY created_at DESC LIMIT ?`, [sinceIso, limit + 1]), timeoutMs)).map(rowData).filter(isPending)
      : await this._read(queryAllWhere(db, this.table, "data->>'ts' >= ?", [sinceIso], isPending), timeoutMs);
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }
  /** One subject's rows since a time (and `before` another one): one query, at most `limit` rows, the newest. `where` (FILTER_FIELDS) is part of the
   *  query, so the limit counts matching rows only. */
  async _listBySince(field, value, sinceIso, limit, { timeoutMs = this.readTimeoutMs, where = {}, before = null, watch = undefined } = {}) {
    const filters = Object.entries(where);
    if (!isText(value) || !isIsoTs(sinceIso) || (before !== null && !isIsoTs(before)) || !Number.isInteger(limit) || limit < 1 || !filters.every(([f, v]) => FILTER_FIELDS.includes(f) && isText(v))) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const sql = [`data->>'${field}' = ?`, "data->>'ts' >= ?", ...(before ? ["data->>'ts' < ?"] : []), ...filters.map(([f]) => `data->>'${f}' = ?`)].join(' AND ');
    const rows = await this._read(this.getDb().query(this.table, sql, [value, sinceIso, ...(before ? [before] : []), ...filters.map(([, v]) => v)], limit + 1), timeoutMs, watch);
    const data = rows.map(rowData).filter(r => r && String(r[field]) === value && String(r.ts) >= sinceIso && (!before || String(r.ts) < before) && filters.every(([f, v]) => String(r[f]) === v));
    return { rows: data.slice(0, limit), truncated: rows.length > limit };
  }
  listByAgentSince(agentId, sinceIso, limit, opts) { return this._listBySince('agentId', agentId, sinceIso, limit, opts); }
  listByOperatorSince(operatorId, sinceIso, limit, opts) { return this._listBySince('operatorId', operatorId, sinceIso, limit, opts); }
  /** An operator's rows in one run (`runId` null: live) since a time. */
  async listByOperatorInRun(operatorId, runId, sinceIso, limit, opts) {
    const { rows, truncated } = await this._listBySince('operatorId', operatorId, sinceIso, limit, { ...opts, where: runFilter(runId) });
    return { rows: rows.filter(r => (r.runId ?? null) === runId), truncated };
  }
  /** The operators that have rows in one run (`runId` null: live) since a time, sorted, at most `max` from the id `from` on.
   *  -> { ids, next }: `next` is the first one left out, or null. As below, the database does it where it can. */
  async operatorIdsSince(runId, sinceIso, { from = '', max = OPERATOR_LIST_MAX, timeoutMs = this.readTimeoutMs } = {}) {
    if ((runId !== null && !isText(runId)) || !isIsoTs(sinceIso) || typeof from !== 'string' || !Number.isSafeInteger(max) || max < 1) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const db = this.getDb();
    const [[field, value]] = Object.entries(runFilter(runId));
    const where = [`data->>'${field}' = ?`, "data->>'ts' >= ?", ...(from ? ["data->>'operatorId' >= ?"] : [])].join(' AND ');
    const params = [value, sinceIso, ...(from ? [from] : [])];
    const found = typeof db.raw === 'function'
      ? (await this._read(db.raw(`SELECT DISTINCT data->>'operatorId' AS operator FROM ${this.table} WHERE ${where}${runId === null ? " AND data->>'runId' IS NULL" : ''} ORDER BY 1 LIMIT ?`, [...params, max + 1]), timeoutMs)).map(r => r.operator)
      : (await this._read(queryAllWhere(db, this.table, where, params, (r) => (r.runId ?? null) === runId), timeoutMs)).map(r => r.operatorId);
    const ids = [...new Set(found.filter(isText))].sort();
    return { ids: ids.slice(0, max), next: ids[max] ?? null };
  }
  /** The runs that have rows since a time, sorted. As below, the database does it where it can. */
  async runIdsSince(sinceIso, { timeoutMs = this.readTimeoutMs } = {}) {
    if (!isIsoTs(sinceIso)) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const db = this.getDb();
    const where = "data->>'simulated' = ? AND data->>'ts' >= ?";
    const params = ['true', sinceIso];
    const found = typeof db.raw === 'function'
      ? (await this._read(db.raw(`SELECT DISTINCT data->>'runId' AS run FROM ${this.table} WHERE ${where}`, params), timeoutMs)).map(r => r.run)
      : (await this._read(queryAllWhere(db, this.table, where, params, () => true), timeoutMs)).map(r => r.runId);
    return [...new Set(found.filter(isText))].sort();
  }
  /** How many rows an operator has since a time. Counted by the database; a db without free statements (the test and replay
   *  doubles) gives the rows. */
  async countByOperatorSince(operatorId, sinceIso, { timeoutMs = this.readTimeoutMs } = {}) {
    if (!isText(operatorId) || !isIsoTs(sinceIso)) refuse('kya_query_invalid');
    assertTimeoutMs(timeoutMs);
    const db = this.getDb();
    const where = "data->>'operatorId' = ? AND data->>'ts' >= ?";
    if (typeof db.raw !== 'function') return (await this._read(queryAllWhere(db, this.table, where, [operatorId, sinceIso], () => true), timeoutMs)).length;
    const rows = await this._read(db.raw(`SELECT COUNT(*)::int AS n FROM ${this.table} WHERE ${where}`, [operatorId, sinceIso]), timeoutMs);
    if (!Number.isSafeInteger(rows?.[0]?.n)) refuse('kya_query_invalid');
    return rows[0].n;
  }
  delete(id) { return this.getDb().delete(this.table, this.pk, id); }
}

export function createKyaStores({ getDb, readTimeoutMs = STORE_TIMEOUT_MS }) {
  const s = (table) => new KyaStore({ getDb, table, readTimeoutMs });
  return Object.freeze({
    operators: s('kya_operators'), agents: s('kya_agents'), keys: s('kya_keys'), credentials: s('kya_principal_credentials'),
    mandates: s('kya_mandates'), requests: s('kya_requests'),
    verifications: s('kya_verifications'), actions: s('kya_actions'), pages: s('kya_pages'),
    liability: s('kya_liability')
  });
}

/** Scalar subselects by primary key: one row of four columns, always. */
const CHECKOUT_SQL = 'SELECT (SELECT data FROM kya_keys WHERE key_id = ?) AS key_row, (SELECT data FROM kya_agents WHERE agent_id = ?) AS agent_row, '
  + '(SELECT data FROM kya_operators WHERE operator_id = ?) AS operator_row, (SELECT data FROM kya_mandates WHERE mandate_id = ?) AS mandate_row';
const CHECKOUT_COLUMNS = ['key_row', 'agent_row', 'operator_row', 'mandate_row'];

/** The read of a checkout inside the mandate lock: { keyId, agentId, operatorId, mandateId } -> { key, agent, operator, mandate },
 *  each a row or null. One statement on one connection (one snapshot), within one read timeout. Only a db without free
 *  statements (`raw`: the test and replay doubles have none) is read in parallel; a statement that fails is an error. */
export function createCheckoutRead({ getDb, stores, readTimeoutMs = STORE_TIMEOUT_MS }) {
  assertTimeoutMs(readTimeoutMs);
  return async ({ keyId, agentId, operatorId, mandateId }) => {
    const db = getDb();
    if (typeof db.raw !== 'function') {
      const [key, agent, operator, mandate] = await Promise.all([stores.keys.get(keyId), agentId ? stores.agents.get(agentId) : null, stores.operators.get(operatorId), stores.mandates.get(mandateId)]);
      return { key, agent, operator, mandate };
    }
    const rows = await withTimeout(db.raw(CHECKOUT_SQL, [keyId, agentId ?? null, operatorId ?? null, mandateId]), readTimeoutMs, 'kya_store_timeout');
    if (!Array.isArray(rows) || rows.length !== 1 || !CHECKOUT_COLUMNS.every(c => rows[0] && Object.hasOwn(rows[0], c))) refuse('kya_query_invalid');
    const [key, agent, operator, mandate] = CHECKOUT_COLUMNS.map(c => rowData({ data: rows[0][c] }));
    return { key, agent, operator, mandate };
  };
}
