// backend/agents/core/safety/governance/reviewer-store.js
/**
 * Minimal per-reviewer identity (plan e ruling 8). The platform has one shared admin token and a free-text actor;
 * appeal decisions additionally need a per-reviewer token. Only sha256(token) is stored (safety_reviewers); the token is
 * returned once by add() and written by the controller CLI to a 0600 file. Never logged, never audited.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { notifyAudit } from './notify.js';

export const REVIEWER_ID_RE = /^[a-z][a-z0-9._-]{1,31}$/;
export const normalizeReviewer = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const TABLE = 'safety_reviewers';
const PK = 'reviewer_id';
const sha = (t) => createHash('sha256').update(String(t), 'utf8').digest('hex');
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const view = (r) => ({ reviewerId: r.reviewerId, active: r.active === true, createdAt: r.createdAt ?? null, createdBy: r.createdBy ?? null, deactivatedAt: r.deactivatedAt ?? null });

export class ReviewerStore {
  constructor({ getDb, audit = null, now = () => new Date().toISOString(), tokenFn = () => randomBytes(32).toString('base64url') }) {
    this.getDb = getDb;
    this.audit = audit;
    this.now = now;
    this.tokenFn = tokenFn;
  }

  async add({ reviewerId, actor }) {
    if (typeof reviewerId !== 'string' || !REVIEWER_ID_RE.test(reviewerId)) throw new Error('reviewer id must match ^[a-z][a-z0-9._-]{1,31}$');
    if (!actor) throw new Error('actor is required to add a reviewer');
    if (await this.getDb().getById(TABLE, PK, reviewerId)) throw new Error(`reviewer ${reviewerId} exists`);
    const token = this.tokenFn();
    const record = { reviewerId, tokenSha256: sha(token), active: true, createdAt: this.now(), createdBy: String(actor).slice(0, 64) };
    await this.getDb().insert(TABLE, PK, reviewerId, record);
    notifyAudit(this.audit, { type: 'reviewer.added', actor: String(actor), subject: { kind: 'reviewer', id: reviewerId }, summary: {} });
    return { reviewer: view(record), token };
  }

  async resolve(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const h = sha(token);
    const rows = await this.getDb().query(TABLE, "data->>'tokenSha256' = ?", [h], 2);
    const hit = rows.map(data).find(r => r && typeof r.tokenSha256 === 'string' && /^[0-9a-f]{64}$/.test(r.tokenSha256)
      && timingSafeEqual(Buffer.from(r.tokenSha256, 'hex'), Buffer.from(h, 'hex')));
    return hit && hit.active === true ? view(hit) : null;
  }

  async list() {
    const rows = await this.getDb().getAll(TABLE, 500, 0);
    return rows.map(data).filter(Boolean).map(view).sort((a, b) => a.reviewerId.localeCompare(b.reviewerId));
  }

  async deactivate(reviewerId, { actor } = {}) {
    if (!actor) throw new Error('actor is required to deactivate a reviewer');
    const current = data(await this.getDb().getById(TABLE, PK, reviewerId));
    if (!current) throw new Error(`reviewer ${reviewerId} not found`);
    const next = { ...current, active: false, deactivatedAt: this.now(), deactivatedBy: String(actor).slice(0, 64) };
    await this.getDb().update(TABLE, PK, reviewerId, next);
    notifyAudit(this.audit, { type: 'reviewer.deactivated', actor: String(actor), subject: { kind: 'reviewer', id: reviewerId }, summary: {} });
    return view(next);
  }
}
