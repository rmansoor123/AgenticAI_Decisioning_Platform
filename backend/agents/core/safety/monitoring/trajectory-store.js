// backend/agents/core/safety/monitoring/trajectory-store.js
/** Trajectory monitor persistence (migration 020) through the database factory's db_ops (every call awaited).
 *  Observations hold tool names, action, tier, numbers and signal names only — no tool output or rationale text. */
const T = Object.freeze({ observations: 'trajectory_observations', baselines: 'trajectory_baselines', alerts: 'trajectory_alerts' });
const ALERT_SCAN = 500;

export class TrajectoryStore {
  constructor({ getDb }) {
    this.getDb = getDb;
  }

  async verify() {
    for (const table of Object.values(T)) await this.getDb().count(table);
  }

  async saveObservation(o) {
    await this.getDb().insert(T.observations, 'observation_id', o.observationId, o);
  }

  async listObservations({ agentId, sinceIso, untilIso = null, limit = 5000 }) {
    const rows = untilIso
      ? await this.getDb().query(T.observations, "data->>'agentId' = ? AND data->>'observedAt' >= ? AND data->>'observedAt' < ?", [agentId, sinceIso, untilIso], limit)
      : await this.getDb().query(T.observations, "data->>'agentId' = ? AND data->>'observedAt' >= ?", [agentId, sinceIso], limit);
    return rows.map(r => r.data).filter(Boolean);
  }

  async loadBaselines() {
    const rows = await this.getDb().getAll(T.baselines, 1000, 0);
    return rows.map(r => r.data).filter(d => d && d.agentId).map(d => ({ agentId: d.agentId, baseline: d.baseline }));
  }

  async saveBaseline(agentId, baseline) {
    await this.getDb().insert(T.baselines, 'agent_id', agentId, { agentId, updatedAt: new Date().toISOString(), baseline });
  }

  async saveAlert(alert) {
    await this.getDb().insert(T.alerts, 'alert_id', alert.alertId, alert);
  }

  async listAlerts({ limit = 50, agentId = null } = {}) {
    const rows = agentId
      ? await this.getDb().query(T.alerts, "data->>'agentId' = ?", [agentId], ALERT_SCAN)
      : await this.getDb().getAll(T.alerts, ALERT_SCAN, 0);
    return rows.map(r => r.data).filter(Boolean)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, Math.max(1, Math.min(Number(limit) || 50, ALERT_SCAN)));
  }
}
