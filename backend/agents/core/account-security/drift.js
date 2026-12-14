// backend/agents/core/account-security/drift.js
/** Population stability (PSI) over fixed bins (plan ATO-4 ruling 12). Pure. Feature bins: missing (-1 / non-finite), 0,
 *  (0, .25], (.25, .5], (.5, .75], (.75, 1]; score bins: ten of width 10 (100 -> the last). The Python trainer writes the
 *  reference shares with the same rules (ato_train.feature_bin / score_bin; both pinned by the same test vectors). */
export const FEATURE_BINS = Object.freeze(['missing', 'zero', 'q1', 'q2', 'q3', 'q4']);
export const DRIFT_LEVELS = Object.freeze({ warn: 0.1, alert: 0.25 });
export const DRIFT_MIN_SAMPLES = 200;

export function featureBin(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v === -1) return 0;
  if (v <= 0) return 1;
  if (v <= 0.25) return 2;
  if (v <= 0.5) return 3;
  if (v <= 0.75) return 4;
  return 5;
}
export const scoreBin = (s) => (Number.isFinite(Number(s)) ? Math.min(9, Math.max(0, Math.floor(Number(s) / 10))) : 0);

export function shares(values, binOf, n) {
  const c = Array(n).fill(0);
  for (const v of values) c[binOf(v)]++;
  const total = values.length || 1;
  return c.map(x => x / total);
}

export function psi(expected, actual, eps = 1e-4) {
  let sum = 0;
  for (let i = 0; i < expected.length; i++) {
    const e = Math.max(eps, Number(expected[i]) || 0);
    const a = Math.max(eps, Number(actual[i]) || 0);
    if (e === a) continue;
    sum += (a - e) * Math.log(a / e);
  }
  return Math.round(sum * 1e4) / 1e4;
}

export const levelOf = (p) => (p >= DRIFT_LEVELS.alert ? 'alert' : p >= DRIFT_LEVELS.warn ? 'warn' : 'ok');

export function driftReport({ reference, featureIds, vectors, scores }) {
  const samples = Math.min(vectors.length, scores.length);
  if (samples < DRIFT_MIN_SAMPLES) return { samples, status: 'insufficient', features: [], score: null };
  const features = featureIds.map((id, j) => {
    const p = psi(reference.features[id].expected, shares(vectors.map(v => v[j]), featureBin, FEATURE_BINS.length));
    return { id, psi: p, level: levelOf(p) };
  });
  const sp = psi(reference.score.expected, shares(scores, scoreBin, 10));
  return { samples, status: 'ok', features, score: { psi: sp, level: levelOf(sp) } };
}
