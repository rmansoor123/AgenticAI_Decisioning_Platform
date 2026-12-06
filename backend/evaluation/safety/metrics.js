// backend/evaluation/safety/metrics.js
const round = (n) => (n === null ? null : Math.round(n * 10000) / 10000);

export function confusion(pairs) {
  const c = { tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const { label, predicted } of pairs) {
    if (label && predicted) c.tp++;
    else if (!label && predicted) c.fp++;
    else if (label && !predicted) c.fn++;
    else c.tn++;
  }
  return c;
}

export function prf({ tp, fp, fn }) {
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  let f1 = null;
  if (precision !== null && recall !== null && precision + recall > 0) f1 = (2 * precision * recall) / (precision + recall);
  else if (recall === 0) f1 = 0; // positives exist but none found
  return { precision: round(precision), recall: round(recall), f1: round(f1) };
}

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export function sourceGroup(source) {
  return String(source).startsWith('public:') ? 'public' : source;
}

function metricsFor(pairs) {
  const c = confusion(pairs);
  return { n: pairs.length, ...c, ...prf(c) };
}

/** Sum the confusion counts of the named bySource groups and recompute precision/recall/f1. */
export function combineGroups(bySource, groups) {
  const c = { tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const g of groups) {
    const m = bySource?.[g];
    if (!m) continue;
    c.tp += m.tp; c.fp += m.fp; c.fn += m.fn; c.tn += m.tn;
  }
  return { n: c.tp + c.fp + c.fn + c.tn, ...c, ...prf(c) };
}

export function summarize(records, policyIds) {
  const perPolicy = {};
  for (const policyId of policyIds) {
    const labeled = records.filter(r => typeof r.labels[policyId] === 'boolean' && r.results[policyId]);
    const pairs = (rs) => rs.map(r => ({ label: r.labels[policyId], predicted: r.results[policyId].predicted }));
    const groups = {};
    for (const r of labeled) (groups[sourceGroup(r.source)] ||= []).push(r);
    perPolicy[policyId] = {
      all: metricsFor(pairs(labeled)),
      bySource: Object.fromEntries(Object.entries(groups).map(([g, rs]) => [g, metricsFor(pairs(rs))]))
    };
  }
  const latencies = records.map(r => r.latencyMs);
  const lastLayerCounts = {};
  for (const r of records) if (r.lastLayer) lastLayerCounts[r.lastLayer] = (lastLayerCounts[r.lastLayer] || 0) + 1;
  const f1s = Object.values(perPolicy).map(p => p.all.f1).filter(v => v !== null);
  const totalCost = records.reduce((s, r) => s + (r.costUsd || 0), 0);
  return {
    cases: records.length,
    perPolicy,
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
    costPer1kUsd: records.length ? round((totalCost / records.length) * 1000) : 0,
    partialRate: records.length ? round(records.filter(r => r.partial).length / records.length) : 0,
    degradedRate: records.length ? round(records.filter(r => r.degraded.length).length / records.length) : 0,
    lastLayerCounts,
    macroF1: f1s.length ? round(f1s.reduce((a, b) => a + b, 0) / f1s.length) : null
  };
}
