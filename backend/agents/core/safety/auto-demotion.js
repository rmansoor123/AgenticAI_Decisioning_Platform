// backend/agents/core/safety/auto-demotion.js
/**
 * Auto-demotion (spec §5.1): one level down when rolling 7-day precision from
 * review labels falls below the policy's minPrecision with >= 20 labelled
 * samples. Also refreshes each policy's production evidence for the gates.
 */
import { rollingMetrics } from './label-metrics.js';

export const DEMOTE_ONE = Object.freeze({ block: 'escalate', escalate: 'flag', flag: 'shadow' });

export class AutoDemoter {
  constructor({ registry, labelStore, onDemoted = async () => {}, clock = () => Date.now(), minSamples = 20, windowDays = 7 }) {
    this.registry = registry;
    this.labelStore = labelStore;
    this.onDemoted = onDemoted;
    this.clock = clock;
    this.minSamples = minSamples;
    this.windowDays = windowDays;
  }

  async run() {
    const nowMs = this.clock();
    const labels = await this.labelStore.list({ sinceIso: new Date(nowMs - this.windowDays * 86_400_000).toISOString(), limit: 20000 });
    const refreshed = [];
    const demoted = [];
    for (const policy of this.registry.list()) {
      const m = rollingMetrics(labels, { policyId: policy.policyId, nowMs, windowDays: this.windowDays });
      if (m.samples === 0) continue;
      await this.registry.recordProductionEvidence(policy.policyId, { samples: m.samples, precision: m.precision, recall: m.recall, windowDays: this.windowDays });
      refreshed.push(policy.policyId);
      const to = DEMOTE_ONE[policy.mode];
      const minPrecision = policy.promotionGates?.minPrecision ?? 0.9;
      if (to && m.samples >= this.minSamples && m.precision !== null && m.precision < minPrecision) {
        const reason = `auto-demotion: ${this.windowDays}-day precision ${m.precision} < ${minPrecision} over ${m.samples} labelled samples`;
        await this.registry.setMode(policy.policyId, to, { actor: 'auto-demotion', reason });
        const record = { policyId: policy.policyId, from: policy.mode, to, precision: m.precision, samples: m.samples };
        demoted.push(record);
        await this.onDemoted({ ...record, reason });
      }
    }
    return { refreshed, demoted };
  }
}

export function startAutoDemotion({ demoter, intervalMs = 3_600_000 }) {
  const timer = setInterval(() => {
    demoter.run().catch(err => console.warn('[safety] auto-demotion run failed:', err.message));
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
