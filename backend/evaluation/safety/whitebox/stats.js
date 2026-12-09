// backend/evaluation/safety/whitebox/stats.js
/** Small rank statistics shared by the white-box CLIs (evidence gate, attention gate, gap metric). */
const round = (x) => Math.round(x * 1e4) / 1e4;

/** AUROC of scores s for binary labels y (ties count half); null without both classes. */
export function auroc(points) {
  const pos = points.filter(p => p.y === true && Number.isFinite(p.s)).map(p => p.s);
  const neg = points.filter(p => p.y === false && Number.isFinite(p.s)).map(p => p.s);
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return round(wins / (pos.length * neg.length));
}

/** Pearson correlation; null for fewer than 3 pairs or zero variance. */
export function pearson(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const mx = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const my = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? round(sxy / Math.sqrt(sxx * syy)) : null;
}
