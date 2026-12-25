// backend/agents/core/safety/governance/audit-log.js
/**
 * Append-only, hash-chained audit log (spec §8; plan e rulings 2-7). Entry body
 * { v, seq, entryId, at, type, actor, subject, summary, refs, prevHash }; entryHash = sha256(canonicalJson(body)).
 * No update or delete code path exists here; the table also rejects UPDATE/DELETE (migration 021 triggers).
 * Serialisation: one promise queue per instance; across processes the unique indexes on seq and prevHash make a
 * racing writer fail with 23505, and it retries on a re-read head (ruling 4). record() never rejects: failures are
 * counted, published as safety:audit:write_failed { type, at } (no content) and warned at most once a minute.
 */
import { randomBytes } from 'crypto';
import { canonicalJson, sha256Hex } from './canonical-json.js';
import { redactPII } from '../layers/rules-layer.js';
import { isMissingPhaseETable } from './tables.js';

export const AUDIT_TABLE = 'safety_audit_log';
export const AUDIT_PK = 'entry_id';
export const AUDIT_FORMAT_VERSION = 1;
export const GENESIS_HASH = '0'.repeat(64);
export const AUDIT_EVENT_TYPES = Object.freeze([
  'policy.created', 'policy.registered', 'policy.updated', 'policy.rolled_back', 'policy.metrics_recorded',
  'policy.promoted', 'policy.demoted', 'policy.mode_changed',
  'control.kill_switch', 'control.quarantine', 'control.release',
  'containment.mode_changed', 'containment.tool_approved',
  'appeal.decided', 'reviewer.added', 'reviewer.deactivated',
  'audit.selftest',
  'account_security.action_applied', 'account_security.action_flagged', 'account_security.case_opened',
  'account_security.payout_hold_changed', 'account_security.would_have_rollup',
  'account_security.recovery_step', 'account_security.funds_lost',
  'payments.action_flagged', 'payments.review_queued', 'payments.action_executed', 'payments.would_have_rollup',
  'payments.dispute_packet_reviewed', 'payments.dispute_submitted', 'payments.dispute_accepted', 'payments.loss_written_off', 'payments.loss_refunded',
  'kya.operator_approval_recorded', 'kya.operator_activated', 'kya.operator_restricted', 'kya.operator_suspended', 'kya.operator_reinstated', 'kya.key_revoked',
  'kya.action_flagged', 'kya.review_queued', 'kya.action_executed', 'kya.would_have_rollup',
  'kya.liability_approval_recorded', 'kya.liability_confirmed', 'kya.liability_reopened', 'kya.liability_recovered', 'kya.recovery_reversed', 'kya.reserve_deposited'
]);

// Secret-like key names are never stored (case-insensitive; any name ending in key/Key).
const SECRET_KEY = /secret|token|passw(or)?d|pwd|auth|cookie|credential|bearer|session|api[-_]?key|key$/i;
const SECRET_VALUE = /^(sk|pk|rk)-|^(ghp|gho|xox[abp])[-_]|^AKIA[0-9A-Z]{8,}|^eyJ[A-Za-z0-9_-]{10,}\./i;
const SUMMARY_KEY = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const REF_ID = /^[A-Za-z0-9_:-]{1,128}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_ROWS = 500;
const WARN_EVERY_MS = 60_000;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// Cut on code points and replace lone surrogates, so what is hashed is exactly what JSONB stores (it rejects lone surrogates).
const MAX_REDACT_FACTOR = 4;
const cleanString = (s, max = 200) => {
  // Bound the input BEFORE redaction (it runs synchronously on the request path), strip control characters BEFORE
  // redactPII (so they cannot hide a pattern), then cut to max code points.
  const bounded = Array.from(String(s).slice(0, max * MAX_REDACT_FACTOR * 2)).slice(0, max * MAX_REDACT_FACTOR).join('');
  const stripped = bounded.replace(LONE_SURROGATE, '\uFFFD').replace(/[\t\n\r]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
  return Array.from(redactPII(stripped, { contact: true })).slice(0, max).join('');
};
const SECRET_TOKEN = (str) => String(str).split(/\s+/).some(t => SECRET_VALUE.test(t));
function cleanScalar(v) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    // Screen the cleaned (bounded, control-stripped) string, so a control character cannot hide a secret prefix.
    const cleaned = cleanString(v);
    return SECRET_TOKEN(cleaned) ? '[secret]' : cleaned;
  }
  return undefined;
}
const dataOf = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const bySeqAsc = (a, b) => a.seq - b.seq;

export function sanitizeAuditEvent(event = {}) {
  if (!AUDIT_EVENT_TYPES.includes(event.type)) throw new Error(`unknown audit event type ${event.type}`);
  const subject = event.subject && typeof event.subject === 'object'
    ? { kind: cleanString(event.subject.kind ?? '', 32), id: event.subject.id == null ? null : cleanString(event.subject.id, 128) }
    : null;
  const summary = {};
  for (const [k, v] of Object.entries(event.summary || {})) {
    if (!SUMMARY_KEY.test(k) || SECRET_KEY.test(k)) continue;
    if (Array.isArray(v)) { summary[k] = v.slice(0, 50).map(cleanScalar).filter(x => x !== undefined); continue; }
    const c = cleanScalar(v);
    if (c !== undefined) summary[k] = c;
  }
  const rawRefs = (Array.isArray(event.refs) ? event.refs : []).slice(0, 20);
  const refs = rawRefs.filter(r => typeof r === 'string' && REF_ID.test(r) && !SECRET_VALUE.test(r) && redactPII(r, { contact: true }) === r);
  if (refs.length < rawRefs.length) summary.droppedRefs = rawRefs.length - refs.length;   // count only, never the value
  return { type: event.type, actor: cleanString(event.actor ?? 'unknown', 64) || 'unknown', subject, summary, refs };
}

export const newEntryId = (seq) => `AUD-${String(seq).padStart(12, '0')}-${randomBytes(8).toString('hex')}`;
export function entryBodyOf(e) {
  const { v, seq, entryId, at, type, actor, subject, summary, refs, prevHash } = e;
  return { v, seq, entryId, at, type, actor, subject, summary, refs, prevHash };
}
export const hashBody = (body) => sha256Hex(canonicalJson(body));
export function buildEntry({ seq, prevHash, at, entryId, event }) {
  const body = { v: AUDIT_FORMAT_VERSION, seq, entryId, at, type: event.type, actor: event.actor, subject: event.subject, summary: event.summary, refs: event.refs, prevHash };
  return { ...body, entryHash: hashBody(body) };
}

/** entries ascending by seq. Reports the FIRST broken link. expectedCount: the table's row count (extra rows => mismatch). */
export function verifyChain(entries, { expectedCount = null } = {}) {
  let prev = GENESIS_HASH;
  let expectSeq = 1;
  const fail = (seq, reason) => ({ ok: false, count: expectSeq - 1, headSeq: expectSeq - 1, headHash: prev, firstBreak: { seq, reason } });
  for (const e of entries) {
    if (!e || typeof e !== 'object' || e.v !== AUDIT_FORMAT_VERSION || !Number.isInteger(e.seq) || !ISO_MS.test(String(e.at))
      || !HEX64.test(String(e.entryHash)) || !HEX64.test(String(e.prevHash))) return fail(Number.isInteger(e?.seq) ? e.seq : expectSeq, 'malformed');
    if (e.seq !== expectSeq) return fail(expectSeq, e.seq > expectSeq ? 'missing' : 'duplicate');
    if (e.prevHash !== prev) return fail(e.seq, 'prev_hash_mismatch');
    if (hashBody(entryBodyOf(e)) !== e.entryHash) return fail(e.seq, 'hash_mismatch');
    prev = e.entryHash;
    expectSeq++;
  }
  const count = expectSeq - 1;
  if (expectedCount !== null && expectedCount !== count) return { ok: false, count, headSeq: count, headHash: prev, firstBreak: { seq: count + 1, reason: 'row_count_mismatch' } };
  return { ok: true, count, headSeq: count, headHash: prev, firstBreak: null };
}

// L2: an entry_id collision goes through db_ops.insert's ON CONFLICT DO UPDATE and hits the append-only UPDATE trigger;
// that is a collision to retry with a new entry_id, never a success.
export const isUniqueViolation = (err) => err?.code === '23505' || /UNIQUE constraint failed|duplicate key value|append-only \(UPDATE rejected\)/i.test(String(err?.message || ''));
export class AuditChainError extends Error { constructor(message) { super(message); this.name = 'AuditChainError'; } }

export class AuditLog {
  constructor({ getDb, eventBus = null, clock = () => Date.now(), maxAttempts = 5, sleep = (ms) => new Promise(r => setTimeout(r, ms)), log = (m) => console.warn(m), idFn = newEntryId }) {
    this.getDb = getDb;
    this.eventBus = eventBus;
    this.clock = clock;
    this.maxAttempts = maxAttempts;
    this.sleep = sleep;
    this.log = log;
    this.idFn = idFn;
    this._tail = Promise.resolve();
    this._lastWarnAt = -Infinity;
    this.stats = { appended: 0, failed: 0, retries: 0, lastFailureAt: null, lastFailureCode: null };
  }

  append(event) {
    let clean;
    try { clean = sanitizeAuditEvent(event); } catch (err) { return Promise.reject(err); }
    const run = this._tail.then(() => this._appendWithRetry(clean));
    this._tail = run.catch(() => {});
    return run;
  }

  async record(event) {
    try { return await this.append(event); } catch (err) { this._fail(event?.type, err); return null; }
  }

  async _appendWithRetry(clean) {
    for (let attempt = 1; ; attempt++) {
      const head = await this._head();
      const seq = head.seq + 1;
      const entry = buildEntry({ seq, prevHash: head.entryHash, at: new Date(this.clock()).toISOString(), entryId: this.idFn(seq), event: clean });
      try {
        await this.getDb().insert(AUDIT_TABLE, AUDIT_PK, entry.entryId, entry);
        this.stats.appended++;
        return entry;
      } catch (err) {
        if (!isUniqueViolation(err) || attempt >= this.maxAttempts) throw err;
        this.stats.retries++;
        await this.sleep(5 + Math.floor(Math.random() * 21));
      }
    }
  }

  /** count() = n; contiguous chains have exactly one row with seq >= n (seq n). None => damaged chain. */
  async _head() {
    const n = await this.getDb().count(AUDIT_TABLE);
    if (!n) return { seq: 0, entryHash: GENESIS_HASH };
    const rows = await this.getDb().query(AUDIT_TABLE, "(data->>'seq')::bigint >= ?", [n], 1000);
    const top = rows.map(dataOf).filter(e => e && Number.isInteger(e.seq) && typeof e.entryHash === 'string').sort((a, b) => b.seq - a.seq)[0];
    if (!top) throw new AuditChainError(`audit chain damaged: no entry at or after seq ${n}; run the verification`);
    return top;
  }

  _fail(type, err) {
    this.stats.failed++;
    this.stats.lastFailureAt = new Date(this.clock()).toISOString();
    this.stats.lastFailureCode = String(err?.code || err?.name || 'error').slice(0, 40);
    try { this.eventBus?.publish('safety:audit:write_failed', { type: AUDIT_EVENT_TYPES.includes(type) ? type : 'unknown', at: this.stats.lastFailureAt }); } catch { /* never breaks the caller */ }
    const nowMs = this.clock();
    if (nowMs - this._lastWarnAt >= WARN_EVERY_MS) {
      this._lastWarnAt = nowMs;
      this.log(`[safety] audit write failed (${this.stats.lastFailureCode}); ${this.stats.failed} failure(s) so far — the audited action itself succeeded`);
    }
  }

  async readRange(from, to) {
    if (to < from) return [];
    const rows = await this.getDb().query(AUDIT_TABLE, "(data->>'seq')::bigint >= ? AND (data->>'seq')::bigint <= ?", [from, to], Math.min(to - from + 1, 5000));
    return rows.map(dataOf).filter(Boolean).sort(bySeqAsc);
  }

  async list({ limit = 50, beforeSeq = null, type = null } = {}) {
    const lim = Math.max(1, Math.min(Number(limit) || 50, MAX_ROWS));
    const n = await this.getDb().count(AUDIT_TABLE);
    const upper = Number.isInteger(beforeSeq) ? Math.min(beforeSeq - 1, n) : n;
    if (upper < 1) return [];
    if (type) {
      const rows = await this.getDb().query(AUDIT_TABLE, "data->>'type' = ? AND (data->>'seq')::bigint <= ?", [type, upper], 2000);
      return rows.map(dataOf).filter(e => e && e.type === type && e.seq <= upper).sort((a, b) => b.seq - a.seq).slice(0, lim);
    }
    return (await this.readRange(Math.max(1, upper - lim + 1), upper)).reverse();
  }

  async verify({ pageSize = 500, _retry = false } = {}) {
    const n = await this.getDb().count(AUDIT_TABLE);
    let maxSeq = n;
    if (n) {
      const above = await this.getDb().query(AUDIT_TABLE, "(data->>'seq')::bigint >= ?", [n], 1000);
      for (const e of above.map(dataOf)) if (e && Number.isInteger(e.seq) && e.seq > maxSeq) maxSeq = e.seq;
    }
    const entries = [];
    for (let from = 1; from <= maxSeq; from += pageSize) entries.push(...await this.readRange(from, Math.min(maxSeq, from + pageSize - 1)));
    // F8: an append between the count and the reads is not tampering; re-count and retry once before reporting a mismatch.
    const after = await this.getDb().count(AUDIT_TABLE);
    if (after !== n && !_retry) return this.verify({ pageSize, _retry: true });
    return { ...verifyChain(entries, { expectedCount: after }), checkedAt: new Date(this.clock()).toISOString() };
  }

  status() {
    return { enabled: true, ...this.stats };
  }

  /** Resolves when every queued append has settled (CLIs call it before exiting; record() is fire-and-forget). */
  flush() {
    return this._tail;
  }
}

/** The runtime's audit log, or null (one warning) when migration 021 is missing: boot never fails on it (ruling 2). */
export async function createAuditLog({ getDb, log = (m) => console.warn(m), ...opts }) {
  try {
    await getDb().count(AUDIT_TABLE);
  } catch (err) {
    log(`[safety] audit log disabled: ${isMissingPhaseETable(err) ? 'apply migration 021 (backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql)' : `probe failed (${String(err?.code || err?.name || 'error')})`}; changes are not audited`);
    return null;
  }
  return new AuditLog({ getDb, log, ...opts });
}
