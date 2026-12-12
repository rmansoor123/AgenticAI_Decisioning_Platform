// backend/agents/core/safety/controls.js
/**
 * Safety Controls — global kill switch and per-agent quarantine.
 * Persisted in Postgres (safety_controls, row "global"); every instance
 * refreshes at least every refreshMs so controls work across replicas.
 */

function emptyState() {
  return { killSwitch: { on: false, actor: null, reason: '', at: null }, quarantined: {} };
}

function normalize(state) {
  const base = emptyState();
  return {
    killSwitch: { ...base.killSwitch, ...(state?.killSwitch || {}) },
    quarantined: { ...(state?.quarantined || {}) }
  };
}

import { notifyAudit } from './governance/notify.js';

export class SafetyControls {
  constructor({ store, refreshMs = 5000, clock = () => Date.now(), audit = null }) {
    this.store = store;
    this.audit = audit;
    this.refreshMs = refreshMs;
    this.clock = clock;
    this.state = emptyState();
    this.loadedAt = 0;
  }

  async init() {
    await this.refresh();
  }

  async refresh() {
    const loaded = await this.store.load();
    this.state = normalize(loaded);
    this.loadedAt = this.clock();
  }

  async refreshIfStale() {
    if (this.clock() - this.loadedAt < this.refreshMs) return;
    try {
      await this.refresh();
    } catch (err) {
      console.warn('[safety-controls] refresh failed, keeping last known state:', err.message);
      this.loadedAt = this.clock();
    }
  }

  isKillSwitchOn() {
    return this.state.killSwitch.on === true;
  }

  isQuarantined(agentId) {
    return Boolean(agentId && this.state.quarantined[agentId]);
  }

  snapshot() {
    return structuredClone(this.state);
  }

  async setKillSwitch(on, { actor, reason = '' } = {}) {
    if (!actor) throw new Error('actor is required to change the kill switch');
    await this.refresh();
    this.state = { ...this.state, killSwitch: { on: Boolean(on), actor, reason, at: new Date(this.clock()).toISOString() } };
    await this.store.save(this.state);
    notifyAudit(this.audit, { type: 'control.kill_switch', actor, subject: { kind: 'control', id: 'kill_switch' }, summary: { on: Boolean(on), reason } });
    return this.snapshot();
  }

  async quarantine(agentId, { actor, reason = '' } = {}) {
    if (!actor) throw new Error('actor is required to quarantine an agent');
    if (!agentId) throw new Error('agentId is required');
    await this.refresh();
    this.state = {
      ...this.state,
      quarantined: { ...this.state.quarantined, [agentId]: { actor, reason, at: new Date(this.clock()).toISOString() } }
    };
    await this.store.save(this.state);
    notifyAudit(this.audit, { type: 'control.quarantine', actor, subject: { kind: 'agent', id: agentId }, summary: { reason } });
    return this.snapshot();
  }

  async release(agentId, { actor } = {}) {
    if (!actor) throw new Error('actor is required to release an agent');
    await this.refresh();
    const { [agentId]: _released, ...rest } = this.state.quarantined;
    this.state = { ...this.state, quarantined: rest };
    await this.store.save(this.state);
    notifyAudit(this.audit, { type: 'control.release', actor, subject: { kind: 'agent', id: agentId }, summary: {} });
    return this.snapshot();
  }
}

export function createDbControlsStore(getDb) {
  return {
    async load() {
      const row = await getDb().getById('safety_controls', 'control_id', 'global');
      return row?.data || null;
    },
    async save(state) {
      await getDb().insert('safety_controls', 'control_id', 'global', state);
    }
  };
}
