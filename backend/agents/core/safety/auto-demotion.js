// backend/agents/core/safety/auto-demotion.js
/**
 * Auto-demotion (spec §5.1): one level down when rolling 7-day precision from
 * review labels falls below the policy's minPrecision with >= 20 labelled
 * positives (the precision denominator). Also refreshes each policy's
 * production evidence for the gates. Only labels made on the policy's current
 * behaviour (same fingerprint) count.
 */
import { rollingMetrics } from './label-metrics.js';
import { APPEAL_LABEL_SOURCE } from './label-store.js';
import { MODE_RANK, PolicyModeConflictError } from './policy-registry.js';
import { DEFAULT_PROMOTION_GATES } from './constants.js';

export const DEMOTE_ONE = Object.freeze({ block: 'escalate', escalate: 'flag', flag: 'shadow' });

export class AutoDemoter {
  constructor({ registry, labelStore, onDemoted = async () => {}, clock = () => Date.now(), minSamples = DEFAULT_PROMOTION_GATES.minProductionPositives, windowDays = 7, cooldownMs = 86_400_000 }) {
    this.registry = registry;
    this.labelStore = labelStore;
    this.onDemoted = onDemoted;
    this.clock = clock;
    this.minSamples = minSamples;
    this.windowDays = windowDays;
    this.cooldownMs = cooldownMs;
    this._running = null;
  }

  run() {
    if (this._running) return this._running;
    this._running = this._run().finally(() => { this._running = null; });
    return this._running;
  }

  async _run() {
    const nowMs = this.clock();
    // Appeal outcomes are inputs to human policy review only (plan e ruling 13, controller ruling E1): never auto-demote on them.
    const labels = (await this.labelStore.list({ sinceIso: new Date(nowMs - this.windowDays * 86_400_000).toISOString(), limit: 20000 }))
      .filter(l => l.source !== APPEAL_LABEL_SOURCE);
    const refreshed = [];
    const demoted = [];
    const skipped = [];
    const errors = [];
    for (const policy of this.registry.list()) {
      let stage = 'evidence';
      try {
        const fingerprints = this.registry.fingerprintsByVersion(policy.policyId);
        const metricsFor = (ls, since = this.windowDays) => rollingMetrics(ls, { policyId: policy.policyId, nowMs, windowDays: since, fingerprints, currentVersion: policy.version });
        const m = metricsFor(labels);
        if (m.samples === 0) continue;
        const positives = m.tp + m.fp;
        await this.registry.recordProductionEvidence(policy.policyId, { samples: m.samples, precision: m.precision, recall: m.recall, positives, windowDays: this.windowDays });
        refreshed.push(policy.policyId);
        const minPrecision = policy.promotionGates?.minPrecision ?? 0.9;
        // Same positives floor as the production-precision promotion block (minProductionPositives).
        const floor = policy.promotionGates?.minProductionPositives ?? this.minSamples;
        if (!(positives >= floor && m.precision !== null && m.precision < minPrecision)) continue;

        // Cooldown (dedicated lastAutoDemotedAt; human edits do not end it): fresh positives since the last auto-demotion are needed before another.
        const last = Date.parse(policy.lastAutoDemotedAt || '');
        if (Number.isFinite(last) && nowMs - last < this.cooldownMs) {
          const since = last;
          const fresh = metricsFor(labels.filter(l => Date.parse(l.createdAt) > since));
          if (fresh.tp + fresh.fp < floor) continue;
        }

        stage = 'demote';
        const current = this.registry.get(policy.policyId) || policy; // re-read: mode may have changed mid-run
        const to = DEMOTE_ONE[current.mode];
        if (!to || !(MODE_RANK[to] < MODE_RANK[current.mode])) continue;
        const reason = `auto-demotion: ${this.windowDays}-day precision ${m.precision} < ${minPrecision} over ${positives} labelled positives (${m.samples} samples)`;
        try {
          // Rank and expected mode are re-checked inside the registry lock against the stored record.
          await this.registry.setMode(policy.policyId, to, { actor: 'auto-demotion', reason, expectedFrom: current.mode, markAutoDemoted: true });
        } catch (err) {
          if (err instanceof PolicyModeConflictError) { skipped.push({ policyId: policy.policyId, reason: err.message }); continue; }
          throw err;
        }
        const record = { policyId: policy.policyId, from: current.mode, to, precision: m.precision, samples: m.samples };
        demoted.push(record);
        stage = 'onDemoted';
        await this.onDemoted({ ...record, reason });
      } catch (err) {
        console.warn(`[safety] auto-demotion ${stage} failed for ${policy.policyId}: ${err.message}`);
        errors.push({ policyId: policy.policyId, stage, message: err.message });
      }
    }
    return { refreshed, demoted, skipped, errors };
  }
}

export function startAutoDemotion({ demoter, intervalMs = 3_600_000, initialDelayMs = 0 }) {
  const tick = () => { demoter.run().catch(err => console.warn('[safety] auto-demotion run failed:', err.message)); };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  const first = initialDelayMs > 0 ? setTimeout(tick, initialDelayMs) : null;
  first?.unref?.();
  return { stop: () => { clearInterval(timer); if (first) clearTimeout(first); } };
}
