// backend/agents/core/safety/label-metrics.js
/** Rolling production metrics from human review labels (spec §5.1). */
const round = (n) => Math.round(n * 10000) / 10000;

/**
 * Only current labels count: for one (verdictId, policyId) — or (caseId, policyId)
 * when there is no verdict — the latest label wins. The API removes superseded
 * labels on write; this is a defensive second guard. A latest needs_context
 * label therefore also removes an older violation/benign for the same key.
 */
function currentLabels(labels, policyId) {
  const latest = new Map();
  const keyless = [];
  for (const l of labels) {
    if (l.policyId !== policyId) continue;
    const ref = l.verdictId || l.caseId;
    if (!ref) { keyless.push(l); continue; }
    const key = `${l.verdictId ? 'v' : 'c'}:${ref}`;
    const prev = latest.get(key);
    if (!prev || String(l.createdAt) > String(prev.createdAt)) latest.set(key, l);
  }
  return [...keyless, ...latest.values()];
}

/**
 * Pass `fingerprints` (version -> fingerprint, from registry.fingerprintsByVersion) and `currentVersion`
 * to count only labels made on a version with the CURRENT behaviour fingerprint; labels without a
 * policyVersion then do not count.
 */
export function rollingMetrics(labels, { policyId, nowMs = Date.now(), windowDays = 7, fingerprints = null, currentVersion = null }) {
  const since = nowMs - windowDays * 86_400_000;
  const c = { tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const l of currentLabels(labels, policyId)) {
    if (fingerprints) {
      const fp = l.policyVersion == null ? undefined : fingerprints[l.policyVersion];
      if (fp === undefined || fp !== fingerprints[currentVersion]) continue;
    }
    if (l.uncalibrated) continue;   // says something about the local model, not about the policy with its calibrated judge
    if (typeof l.predicted !== 'boolean') continue;
    if (l.label !== 'violation' && l.label !== 'benign') continue;
    if (Date.parse(l.createdAt) < since) continue;
    if (l.predicted && l.label === 'violation') c.tp++;
    else if (l.predicted) c.fp++;
    else if (l.label === 'violation') c.fn++;
    else c.tn++;
  }
  const samples = c.tp + c.fp + c.fn + c.tn;
  return {
    samples, ...c,
    precision: c.tp + c.fp ? round(c.tp / (c.tp + c.fp)) : null,
    recall: c.tp + c.fn ? round(c.tp / (c.tp + c.fn)) : null
  };
}
