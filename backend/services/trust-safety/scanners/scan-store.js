// backend/services/trust-safety/scanners/scan-store.js
/**
 * ScanStore — the `safety_scans` outbox (spec §9.2). A scan row is written before its
 * Kafka message is published, so a lost publish is recovered by the worker's sweep.
 * Lookups are indexed queries through the database factory's query() (expression indexes
 * on data->>'targetId'/'checkpoint', 'status', 'sellerId'; migration 018 / init-postgres.sql);
 * query() returns rows newest first. Every result is re-filtered in JS because the
 * in-memory fallback ignores WHERE.
 */
import { randomBytes } from 'crypto';

export const TARGETS = Object.freeze({
  listing: Object.freeze({ table: 'listings', idField: 'listing_id', targetType: 'listing' }),
  image: Object.freeze({ table: 'seller_images', idField: 'image_id', targetType: 'seller_image' }),
  document: Object.freeze({ table: 'seller_images', idField: 'image_id', targetType: 'seller_image' }),
  review: Object.freeze({ table: 'review_checks', idField: 'check_id', targetType: 'review_check' })
});

const TABLE = 'safety_scans';
const PK = 'scan_id';
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const newestFirst = (a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)) || String(b.scanId).localeCompare(String(a.scanId));
// The timestamp a scan has been waiting since, per status (used for staleness).
const AGE_FIELDS = { processing: ['startedAt', 'requestedAt'], requested: ['publishedAt', 'requestedAt'] };

export class ScanStore {
  constructor({ getDb, clock = Date.now }) {
    this.getDb = getDb;
    this.clock = clock;
  }

  _now() { return new Date(this.clock()).toISOString(); }

  async create({ checkpoint, targetId, sellerId = null, reason = 'write', requestedBy, note }) {
    const scan = {
      scanId: `SCN-${randomBytes(6).toString('hex').toUpperCase()}`,
      checkpoint, targetId, sellerId: sellerId ?? null, reason,
      status: 'requested', attempts: 0, publishAttempts: 0, publishedAt: null,
      requestedAt: this._now(),
      ...(requestedBy ? { requestedBy } : {}),
      ...(note ? { note } : {})
    };
    await this.getDb().insert(TABLE, PK, scan.scanId, scan);
    return scan;
  }

  async get(scanId) {
    if (!scanId) return null;
    return data(await this.getDb().getById(TABLE, PK, scanId));
  }

  /** Read-merge-write. Single scanner instance assumed (b2a known limit): not a CAS. */
  async update(scanId, patch) {
    const current = await this.get(scanId);
    if (!current) throw new Error(`Scan not found: ${scanId}`);
    const next = { ...current, ...patch, scanId, updatedAt: this._now() };
    await this.getDb().insert(TABLE, PK, scanId, next);
    return next;
  }

  /** The newest `requested` scan for this target and checkpoint, or null. */
  async findOpen(checkpoint, targetId) {
    const rows = await this.getDb().query(TABLE, "data->>'targetId' = ? AND data->>'checkpoint' = ? AND data->>'status' = ?", [targetId, checkpoint, 'requested'], 20);
    return rows.map(data)
      .filter(s => s && s.targetId === targetId && s.checkpoint === checkpoint && s.status === 'requested')
      .sort(newestFirst)[0] || null;
  }

  /**
   * Scans in `status`, newest first. With `olderThanIso`, only those waiting since at or before it
   * (processing: startedAt; requested: last publish, else requestedAt).
   */
  async listByStatus(status, limit = 200, { olderThanIso = null } = {}) {
    const [primary, fallback] = AGE_FIELDS[status] || ['updatedAt', 'requestedAt'];
    const where = ["data->>'status' = ?"];
    const params = [status];
    if (olderThanIso) {
      where.push(`COALESCE(data->>'${primary}', data->>'${fallback}') <= ?`);
      params.push(olderThanIso);
    }
    const rows = await this.getDb().query(TABLE, where.join(' AND '), params, limit);
    return rows.map(data)
      .filter(s => s && s.status === status && (!olderThanIso || String(s[primary] || s[fallback]) <= olderThanIso))
      .sort(newestFirst)
      .slice(0, limit);
  }

  async list({ checkpoint, status, action, wouldBe, sellerId, limit = 100 } = {}) {
    const filters = { checkpoint, status, action, wouldBeAction: wouldBe, sellerId };
    const where = [];
    const params = [];
    for (const [field, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') continue;
      where.push(`data->>'${field}' = ?`);
      params.push(String(value));
    }
    const rows = await this.getDb().query(TABLE, where.join(' AND '), params, limit);
    return rows.map(data)
      .filter(s => s && Object.entries(filters).every(([f, v]) => v === undefined || v === null || v === '' || String(s[f]) === String(v)))
      .sort(newestFirst)
      .slice(0, limit);
  }
}
