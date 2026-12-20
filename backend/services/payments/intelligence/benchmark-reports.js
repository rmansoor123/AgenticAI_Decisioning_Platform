// backend/services/payments/intelligence/benchmark-reports.js — the stored P4 report files served on open routes (plan P4
// ruling 28): a fixed allow-list of file names (no path from the request), a size cap, not a symlink, JSON only, and a field
// whitelist (versions, counts, rates, codes, the verbatim disclosure / limitation strings up to 20 entries of 400 printable
// characters each; `limitationsTruncated` flags any cut). Object keys must be code-shaped (never an id or a keyed hash),
// version strings must be codes, and id prefixes are matched anywhere in a string (review M1). Network thresholds are
// mapped explicitly so ruling 22's verbatim "verify before use" note survives (amendment A13). Read on every request (never cached), so a report written by the live
// step appears without a restart and a missing file is simply absent. Nothing else from the file is served. The file names
// mirror evaluation/payments/{benchmark,intelligence-eval}.js (`reportPathFor`, `HELD_OUT_REPORT`, `CALIBRATION_REPORT`;
// a unit test pins the match): production never imports evaluation/**.
import { readFileSync, lstatSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const REPORT_MAX_BYTES = 512 * 1024;
export const REPORTS_DIR = Object.freeze({
  benchmark: fileURLToPath(new URL('../../../evaluation/payments/reports/benchmark/', import.meta.url)),
  intelligence: fileURLToPath(new URL('../../../evaluation/payments/reports/intelligence/', import.meta.url))
});
export const BENCHMARK_REPORT_FILES = Object.freeze(Object.fromEntries(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all'].map(c => [c, `pay-benchmark-${c}-1801-1806.json`])));
export const INTELLIGENCE_REPORT_FILES = Object.freeze({ held_out: 'pay-intelligence-held-out-1701-1706.json', calibration: 'pay-intelligence-calibration.json' });
/** The allow-listed file name for a request key, or null (own keys only: `constructor`, `__proto__` never resolve). */
export const reportFileFor = (files, key) => (typeof key === 'string' && Object.hasOwn(files, key) ? files[key] : null);

/** The benchmark episode's held-out seeds (plan P4 R3; mirrors evaluation/payments/seeds.js PAY_BENCHMARK_SEEDS, pinned by a
 *  unit test). A benchmark report is held-out when its OWN seed list is exactly this set (review M2). */
export const BENCHMARK_HELD_OUT_SEEDS = Object.freeze([1801, 1802, 1803, 1804, 1805, 1806]);
const PRINTABLE = /^[\x20-\x7E]{0,400}$/;
// Review M1: no word-boundary anchor (an id after a word character, `x_BYR-…`, is still caught); matched anywhere.
const ID_LIKE = /(BYR|CHK|PCX|PSIM|PCAL|PCE|PIE|SLR)-|pi[acdibs]_|(cfp|dvk|ipk|adr|ctok|dfp)_/;
/** Object keys must be code-shaped and never id- or hash-shaped (a short prefix + `_` + a long letters a-p body). */
const KEY_RE = /^[a-z][A-Za-z0-9_]{0,39}$/;
const HASH_BODY_KEY = /^[a-z]{2,5}_[a-p]{12,}$/;
const keyOk = (k) => KEY_RE.test(k) && !ID_LIKE.test(k) && !HASH_BODY_KEY.test(k);
/** Version / config strings are codes (`pay-benchmark-v1`, `rules_no_campaign`); anything else is null. */
const CODE_RE = /^[a-z][a-z0-9_.-]{0,39}$/;
const code = (v) => (typeof v === 'string' && CODE_RE.test(v) && !ID_LIKE.test(v) ? v : null);
const SHA256_RE = /^[0-9a-f]{64}$/;
const text = (v) => (typeof v === 'string' && PRINTABLE.test(v) && !ID_LIKE.test(v) ? v : null);
const sameSeeds = (xs, ref) => xs.length === ref.length && [...xs].sort((a, b) => a - b).every((x, i) => x === ref[i]);

function numbersOnly(v, depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.length <= 80 && !ID_LIKE.test(v) ? v : undefined;
  if (depth >= 5 || typeof v !== 'object') return undefined;
  if (Array.isArray(v)) return v.slice(0, 50).map(x => numbersOnly(x, depth + 1)).filter(x => x !== undefined);
  const out = {};
  for (const [k, x] of Object.entries(v)) { if (!keyOk(k)) continue; const y = numbersOnly(x, depth + 1); if (y !== undefined) out[k] = y; }
  return out;
}
const texts = (xs) => { const ok = (Array.isArray(xs) ? xs : []).filter(s => text(s) !== null); return { list: ok.slice(0, 20), truncated: ok.length > 20 || (Array.isArray(xs) && ok.length < xs.length) }; };
/** A13: each threshold explicitly (program, metric, threshold numbers, verification, note), at most 10. */
const thresholdsView = (xs) => (Array.isArray(xs) ? xs : []).slice(0, 10).filter(t => t && typeof t === 'object' && !Array.isArray(t)).map(t => ({
  program: text(t.program), metric: text(t.metric),
  threshold: t.threshold && typeof t.threshold === 'object' && !Array.isArray(t.threshold) ? numbersOnly(t.threshold, 1) : null,
  verification: typeof t.verification === 'string' && /^[a-z_]{1,40}$/.test(t.verification) ? t.verification : null, note: text(t.note)
}));

/** The whitelisted view of one stored report, or null when it is missing, not a regular file, oversize or not JSON. */
export function readReport(dir, name) {
  try {
    const file = path.join(dir, name);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > REPORT_MAX_BYTES) return null;
    const r = JSON.parse(readFileSync(file, 'utf8'));
    if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
    const lim = texts(r.limitations);
    const dis = texts(r.disclosures);
    const seeds = Array.isArray(r.seeds) ? r.seeds.filter(Number.isInteger).slice(0, 20) : [];
    return {
      version: code(r.version), config: code(r.config),
      seeds, complete: r.complete === true,
      // Review M2: held-out when the report says so (the evaluation writer) or when its own seeds are the benchmark episode.
      heldOut: r.heldOut === true || sameSeeds(seeds, BENCHMARK_HELD_OUT_SEEDS),
      modelSha256: typeof r.modelSha256 === 'string' && SHA256_RE.test(r.modelSha256) ? r.modelSha256 : null,
      // Review M2: the non-identity honesty fields (frozen versions, model bands, parity checks, dataset size, label count).
      weightsVersion: code(r.weightsVersion), actionsVersion: code(r.actionsVersion), campaignConfigVersion: code(r.campaignConfigVersion),
      modelBands: numbersOnly(r.modelBands ?? {}), checks: numbersOnly(r.checks ?? {}), dataset: numbersOnly(r.dataset ?? {}),
      labels: Number.isInteger(r.labels) && r.labels >= 0 ? r.labels : null,
      frozen: numbersOnly(r.frozen ?? {}), metrics: numbersOnly(r.metrics ?? {}), model: numbersOnly(r.model ?? {}), campaigns: numbersOnly(r.campaigns ?? {}), boost: numbersOnly(r.boost ?? {}),
      reviewer: numbersOnly(r.reviewer ?? {}), paid: numbersOnly(r.paid ?? {}), networkThresholds: thresholdsView(r.networkThresholds),
      disclosures: dis.list, limitations: lim.list, limitationsTruncated: lim.truncated || dis.truncated
    };
  } catch { return null; }
}

/** The stored reports present in `dir` (summary rows; absent files are skipped). */
export function listReports(dir, files) {
  return Object.entries(files).map(([key, name]) => { const r = readReport(dir, name); return r ? { key, config: r.config ?? key, version: r.version, complete: r.complete, seeds: r.seeds } : null; }).filter(Boolean);
}
