// backend/agents/core/safety/containment/containment-event-store.js
/**
 * Containment Event Store — every gatekeeper violation and every quarantine
 * is persisted to containment_events and published as safety:containment.
 */
import { randomUUID } from 'crypto';

const RECENT_MAX = 500;

export class ContainmentEventStore {
  constructor({ getDb, eventBus = null }) {
    this.getDb = getDb;
    this.eventBus = eventBus;
    this.recent = [];
    this.stats = { total: 0, violations: 0, enforced: 0, byType: {}, byAgent: {}, byReason: {} };
  }

  async record(event) {
    const full = { eventId: `CE-${randomUUID().slice(0, 12).toUpperCase()}`, createdAt: new Date().toISOString(), ...event };
    const s = this.stats;
    s.total++;
    s.byType[full.type] = (s.byType[full.type] || 0) + 1;
    if (full.violation) {
      s.violations++;
      s.byAgent[full.agentId] = (s.byAgent[full.agentId] || 0) + 1;
      s.byReason[full.reason] = (s.byReason[full.reason] || 0) + 1;
    }
    if (full.enforced) s.enforced++;
    this.recent.push(full);
    if (this.recent.length > RECENT_MAX) this.recent.shift();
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

  getRecent(limit = 50) {
    return this.recent.slice(-limit).reverse();
  }

  async list({ limit = 100, agentId, type } = {}) {
    const rows = await this.getDb().getAll('containment_events', Math.min(limit * 5, 2000), 0);
    return rows.map(r => r.data)
      .filter(e => (!agentId || e.agentId === agentId) && (!type || e.type === type))
      .slice(0, limit);
  }
}
