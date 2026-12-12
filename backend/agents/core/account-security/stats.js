// backend/agents/core/account-security/stats.js
/** Nearest-rank percentiles (shared by the benchmark, the ingestion latency window and the overview). */
export function percentiles(values) {
  const s = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return { p50: null, p95: null, samples: 0 };
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { p50: q(0.5), p95: q(0.95), samples: s.length };
}
