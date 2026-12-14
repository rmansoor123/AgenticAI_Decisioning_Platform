// backend/agents/core/safety/governance/fairness-store.js
/** Stored fairness audits (safety_fairness_audits; migration 021). Aggregates only — never seller ids, content or exact counts. */
import { randomBytes } from 'crypto';

export const FAIRNESS_TABLE = 'safety_fairness_audits';
const PK = 'audit_id';
export const AUDIT_ID_RE = /^FA-\d{8}-[0-9a-f]{4}$/;
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const newestFirst = (a, b) => String(b.windowEnd).localeCompare(String(a.windowEnd)) || String(b.createdAt).localeCompare(String(a.createdAt));

export const summarizeAudit = (a) => ({ auditId: a.auditId, createdAt: a.createdAt, windowStart: a.windowStart, windowEnd: a.windowEnd, windowDays: a.windowDays, scope: a.scope ?? 'marketplace', totals: a.totals, alertCount: Array.isArray(a.alerts) ? a.alerts.length : 0, truncated: a.source?.truncated === true });

/** The open read shape: the audit minus the actor name. */
/** The scope is always shown (rows without one are marketplace audits). */
export const publicAudit = ({ actor: _actor, ...rest }) => ({ ...rest, scope: rest.scope ?? 'marketplace' });

export class FairnessStore {
  constructor({ getDb, now = () => new Date().toISOString() }) {
    this.getDb = getDb;
    this.now = now;
  }

  async record({ windowStart, windowEnd, windowDays, result, source, actor, scope = 'marketplace' }) {
    if (!actor) throw new Error('a fairness audit needs an actor');
    const audit = {
      auditId: `FA-${String(windowEnd).slice(0, 10).replace(/-/g, '')}-${randomBytes(2).toString('hex')}`, createdAt: this.now(), actor: String(actor).slice(0, 64),
      windowStart, windowEnd, windowDays, source, config: result.config, totals: result.totals, dimensions: result.dimensions, alerts: result.alerts,
      ...(scope !== 'marketplace' ? { scope } : {})   // rows without a scope are marketplace audits
    };
    await this.getDb().insert(FAIRNESS_TABLE, PK, audit.auditId, audit);
    return audit;
  }

  async list({ limit = 20, scope = null } = {}) {
    const rows = await this.getDb().getAll(FAIRNESS_TABLE, 200, 0);
    return rows.map(data).filter(Boolean).filter(a => !scope || (a.scope ?? 'marketplace') === scope).sort(newestFirst).slice(0, Math.max(1, Math.min(limit, 200)));
  }

  async latest({ scope = null } = {}) {
    return (await this.list({ limit: 1, scope }))[0] ?? null;
  }

  async get(auditId) {
    if (!AUDIT_ID_RE.test(String(auditId))) return null;
    return data(await this.getDb().getById(FAIRNESS_TABLE, PK, auditId));
  }
}
