// backend/agents/core/payment-risk/pan-guard.js
/** No PAN anywhere (plan P1 ruling 3). findPanLike rejects any value that carries a run of 13 or more digits (single
 *  spaces or hyphens between digits allowed) in a string or an object key, or a number whose magnitude is >= 1e12. It
 *  is deliberately stricter than Luhn: no legitimate checkout field holds such a run. It returns the KEY PATH of the
 *  first offending field ('<key>' for a key), never the value. luhnValid serves the repository scan. */
export const PAN_RUN_RE = /\d(?:[ -]?\d){12,}/g;
const MAX_DEPTH = 8;

export function luhnValid(digits) {
  if (!/^\d{13,19}$/.test(String(digits))) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const hasRun = (s) => { PAN_RUN_RE.lastIndex = 0; const hit = PAN_RUN_RE.test(s); PAN_RUN_RE.lastIndex = 0; return hit; };

export function findPanLike(value, path = '', depth = 0) {
  if (typeof value === 'string') return hasRun(value) ? (path || '<value>') : null;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) >= 1e12 ? (path || '<value>') : null;
  if (!value || typeof value !== 'object' || depth > MAX_DEPTH) return null;
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value);
  for (const [k, v] of entries) {
    if (!Array.isArray(value) && hasRun(k)) return '<key>';
    const hit = findPanLike(v, path ? `${path}.${k}` : k, depth + 1);
    if (hit) return hit;
  }
  return null;
}
