// backend/agents/core/payment-risk/pan-guard.js
/** No PAN anywhere (plan P1 ruling 3). findPanLike rejects any value that carries a run of 13 or more digits (single
 *  spaces or hyphens between digits allowed) in a string or an object key, or a number whose magnitude is >= 1e12. It
 *  is deliberately stricter than Luhn: no legitimate checkout field holds such a run. It returns the KEY PATH of the
 *  first offending field ('<key>' for a key, '<path>#too_deep' past the depth cap), never the value. luhnValid serves the repository scan. */
export const PAN_RUN_RE = /\d(?:[ -]?\d){12,}/g;
const MAX_DEPTH = 8;
/** Looser joining used with Luhn: 1-3 characters that are neither letters nor digits (dots, slashes, tabs, NBSP, dashes...). */
const LOOSE_RUN_RE = /\d(?:[^\p{L}\p{N}]{1,3}\d|\d)*/gu;

function asciiDigit(ch) {
  let cp = ch.codePointAt(0);
  let n = 0;
  while (/\p{Nd}/u.test(String.fromCodePoint(cp - 1 - n))) n++;
  return String(n % 10);
}
/** NFKC, drop format characters (zero-width and the like), map every Unicode decimal digit to ASCII. */
export function normalizeForScan(s) {
  return String(s).normalize('NFKC').replace(/[\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/\p{Nd}/gu, (c) => (c >= '0' && c <= '9' ? c : asciiDigit(c)));
}

export function luhnValid(value) {
  const digits = String(value);
  if (!/^\d{13,19}$/.test(digits)) return false;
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

function hasRun(raw) {
  const s = normalizeForScan(raw);
  PAN_RUN_RE.lastIndex = 0; const strict = PAN_RUN_RE.test(s); PAN_RUN_RE.lastIndex = 0;
  if (strict) return true;                                        // 13+ digits, single space/hyphen: no Luhn needed
  for (const m of s.matchAll(LOOSE_RUN_RE)) {                      // loose separators: a Luhn-valid 13-19 digit window
    const d = m[0].replace(/\D/g, '');
    for (let len = 13; len <= 19; len++) for (let i = 0; i + len <= d.length; i++) if (luhnValid(d.slice(i, i + len))) return true;
  }
  return false;
}

/** Returns null when clean, else a non-empty string path (possibly ending '#too_deep'); callers must reject on any truthy result. */
export function findPanLike(value, path = '', depth = 0) {
  if (typeof value === 'string') return hasRun(value) ? (path || '<value>') : null;
  if (typeof value === 'bigint') return value >= 10n ** 12n || value <= -(10n ** 12n) ? (path || '<value>') : null;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) >= 1e12 ? (path || '<value>') : null;
  if (!value || typeof value !== 'object') return null;
  if (depth > MAX_DEPTH) return `${path}#too_deep`;                // fail closed: too deep (or cyclic) is a finding
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value);
  for (const [k, v] of entries) {
    if (!Array.isArray(value) && hasRun(k)) return '<key>';
    const hit = findPanLike(v, path ? `${path}.${k}` : k, depth + 1);
    if (hit) return hit;
  }
  return null;
}
