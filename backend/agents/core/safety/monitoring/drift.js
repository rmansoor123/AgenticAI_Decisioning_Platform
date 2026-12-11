// backend/agents/core/safety/monitoring/drift.js
/** Decision-distribution drift (spec §7.1): population stability index between two categorical count maps.
 *  PSI = Σ (p_actual − p_expected) · ln(p_actual / p_expected), each share floored at eps so a category seen on one
 *  side only stays finite. null when either side is empty. */
export function countBy(values) {
  const out = {};
  for (const v of values) {
    if (v === null || v === undefined) continue;
    const key = String(v);
    Object.defineProperty(out, key, { value: (Object.hasOwn(out, key) ? out[key] : 0) + 1, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

const total = (counts) => Object.values(counts).reduce((s, n) => s + n, 0);

export function psi(expected, actual, { eps = 1e-4 } = {}) {
  const te = total(expected);
  const ta = total(actual);
  if (!te || !ta) return null;
  let value = 0;
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const pe = Math.max((Object.hasOwn(expected, key) ? expected[key] : 0) / te, eps);
    const pa = Math.max((Object.hasOwn(actual, key) ? actual[key] : 0) / ta, eps);
    value += (pa - pe) * Math.log(pa / pe);
  }
  return value;
}

export function windowCounts(observations, { field, fromMs, toMs }) {
  const inside = observations.filter(o => {
    const t = Date.parse(o.observedAt);
    return Number.isFinite(t) && t >= fromMs && t < toMs;
  });
  const counts = countBy(inside.map(o => o[field]));
  return { counts, total: total(counts) };
}
