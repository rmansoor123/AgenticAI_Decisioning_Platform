// backend/agents/core/safety/containment/containment-event-store.js
/**
 * Containment Event Store — every gatekeeper violation and every quarantine
 * is persisted to containment_events and published as safety:containment.
 *
 * Semantic-entropy records (type `decision_uncertainty`, phase c1) are telemetry, not containment: with
 * SAFETY_SEMANTIC_ENTROPY_SAMPLES on, every shadow tier-3 decision writes one, and an abstain sets violation = true.
 * So they are kept apart (review M1): counted under stats.uncertainty (never in violations/byAgent/byReason), held in
 * their own recent ring, and left out of list() unless asked for by type. An enforce-mode abstain is a `decision`
 * event (reason high_semantic_entropy) and still counts as a containment violation.
 *
 * Native-mode white-box observations (type `native_whitebox`, phase c2a) are telemetry too: the acting local model's own
 * probe readout for every native call. Counted under stats.native (`events`, `byAgent`), held in their own recent ring,
 * left out of list() unless asked for by type, never a violation and never enforced.
 */
import { randomUUID } from 'crypto';

const RECENT_MAX = 500;
export const UNCERTAINTY_TYPE = 'decision_uncertainty';
/** Native-mode white-box observations (plan c2a): telemetry like decision_uncertainty, never a violation. */
export const NATIVE_TYPE = 'native_whitebox';
const TELEMETRY_TYPES = new Set([UNCERTAINTY_TYPE, NATIVE_TYPE]);
const LIST_PAGE_MAX = 2000;
const LIST_SCAN_MAX = 10000;   // bound on rows read per list() call

export class ContainmentEventStore {
  constructor({ getDb, eventBus = null }) {
    this.getDb = getDb;
    this.eventBus = eventBus;
    this.recent = [];
    this.recentUncertainty = [];
    this.recentNative = [];
    this.stats = { total: 0, violations: 0, enforced: 0, byType: {}, byAgent: {}, byReason: {}, uncertainty: { events: 0, abstained: 0, byAgent: {} }, native: { events: 0, byAgent: {} } };
  }

  async record(event) {
    const full = { eventId: `CE-${randomUUID().slice(0, 12).toUpperCase()}`, createdAt: new Date().toISOString(), ...event };
    const s = this.stats;
    s.total++;
    s.byType[full.type] = (s.byType[full.type] || 0) + 1;
    const uncertainty = full.type === UNCERTAINTY_TYPE;
    const native = full.type === NATIVE_TYPE;
    if (uncertainty) {
      s.uncertainty.events++;
      if (full.violation) {
        s.uncertainty.abstained++;
        s.uncertainty.byAgent[full.agentId] = (s.uncertainty.byAgent[full.agentId] || 0) + 1;
      }
    } else if (native) {
      s.native.events++;
      s.native.byAgent[full.agentId] = (s.native.byAgent[full.agentId] || 0) + 1;
    } else if (full.violation) {
      s.violations++;
      s.byAgent[full.agentId] = (s.byAgent[full.agentId] || 0) + 1;
      s.byReason[full.reason] = (s.byReason[full.reason] || 0) + 1;
    }
    if (full.enforced) s.enforced++;
    const ring = uncertainty ? this.recentUncertainty : native ? this.recentNative : this.recent;
    ring.push(full);
    if (ring.length > RECENT_MAX) ring.shift();
    // Fire-and-forget (like VerdictStore): persistence must never block the agent path.
    try {
      Promise.resolve(this.getDb().insert('containment_events', 'event_id', full.eventId, full))
        .catch(err => console.warn('[safety] containment event persist failed:', err.message));
    } catch (err) {
      console.warn('[safety] containment event persist failed:', err.message);
    }
    try {
      this.eventBus?.publish('safety:containment', full);
    } catch (err) {
      console.warn('[safety] containment event publish failed:', err.message);
    }
    return full;
  }

  getStats() {
    return structuredClone(this.stats);
  }

  /** Newest first. Containment events by default; `{ type: 'decision_uncertainty' }` reads the semantic-entropy ring and
   *  `{ type: 'native_whitebox' }` the native-mode ring. */
  getRecent(limit = 50, { type } = {}) {
    const ring = type === UNCERTAINTY_TYPE ? this.recentUncertainty : type === NATIVE_TYPE ? this.recentNative : this.recent;
    return ring.filter(e => !type || e.type === type).slice(-limit).reverse();
  }

  /** Newest first. Without `type`, telemetry (decision_uncertainty, native_whitebox) events are left out. Filters page by page (newest first), so
   *  rows that do not match never use up the limit; reads at most LIST_SCAN_MAX rows. */
  async list({ limit = 100, agentId, type } = {}) {
    const db = this.getDb();
    const pageSize = Math.min(Math.max(limit * 5, 100), LIST_PAGE_MAX);
    const matches = (e) => e && (!agentId || e.agentId === agentId) && (type ? e.type === type : !TELEMETRY_TYPES.has(e.type));
    const out = [];
    for (let offset = 0; out.length < limit && offset < LIST_SCAN_MAX; offset += pageSize) {
      const rows = await db.getAll('containment_events', pageSize, offset);
      for (const r of rows) {
        if (matches(r?.data)) out.push(r.data);
        if (out.length >= limit) break;
      }
      if (rows.length < pageSize) break;
    }
    return out;
  }
}
