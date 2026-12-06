// backend/evaluation/safety/recording.js
/**
 * Decides whether an eval run may feed promotion gates (registry.recordMetrics)
 * and what it records. Only a clean full-config run (no errored case, no
 * degraded case) over the whole golden set may record; only the non-synthetic
 * slice (handwritten + public) counts, and the handwritten slice is the
 * in-domain evidence (production review labels join it from b2).
 */
import { combineGroups } from './metrics.js';

export const GATE_SOURCES = Object.freeze(['handwritten', 'public']);
export const IN_DOMAIN_SOURCES = Object.freeze(['handwritten']);

/** Explicit per-case error sentinel: an empty error message still counts as an error. */
export function erroredCase(caseId, err) {
  return { caseId, error: String(err?.message ?? ''), errored: true };
}

export function partitionResults(raw) {
  const present = raw.filter(Boolean);
  return {
    records: present.filter(r => r.errored !== true),
    errored: present.filter(r => r.errored === true)
  };
}

export function planMetricsRecording(full, { runId, goldenSha, limit = 0, noRecord = false }) {
  const skip = (reason) => ({ record: false, reason, entries: [] });
  if (!full) return skip('the full config did not run');
  if (noRecord) return skip('--no-record-metrics');
  if (limit > 0) return skip('--limit set (a partial golden set must not feed promotion gates)');
  if (full.errors > 0) return skip(`${full.errors} case(s) errored in the full config`);
  if (full.degradedRate > 0) return skip(`degradedRate ${full.degradedRate} > 0 in the full config (a layer was skipped or failed)`);

  const source = `golden-set:${runId}:golden-${goldenSha}:non-synthetic`;
  const entries = [];
  for (const [policyId, m] of Object.entries(full.perPolicy || {})) {
    const slice = combineGroups(m.bySource, GATE_SOURCES);
    if (slice.n === 0) continue;
    const inDomain = combineGroups(m.bySource, IN_DOMAIN_SOURCES);
    entries.push({
      policyId,
      metrics: { precision: slice.precision, recall: slice.recall, f1: slice.f1, sampleSize: slice.n, inDomainSamples: inDomain.n },
      source
    });
  }
  return { record: true, reason: null, entries };
}
