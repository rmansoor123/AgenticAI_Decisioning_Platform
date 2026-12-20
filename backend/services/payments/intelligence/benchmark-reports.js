// backend/services/payments/intelligence/benchmark-reports.js — the stored P4 report files served on open routes (plan P4
// ruling 28): a fixed allow-list of file names (no path from the request), a size cap, not a symlink, JSON only, and a field
// whitelist (versions, counts, rates, codes, the verbatim disclosure / limitation strings up to 20 entries of 400 printable
// characters each; `limitationsTruncated` flags any cut). Network thresholds are mapped explicitly so ruling 22's verbatim
// "verify before use" note survives (amendment A13). Read on every request (never cached), so a report written by the live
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

const PRINTABLE = /^[\x20-\x7E]{0,400}$/;
const ID_LIKE = /\b(BYR|CHK|PCX|PSIM|PCE|PIE|SLR)-|\bpi[acdibs]_|\b(cfp|dvk|ipk|adr|ctok|dfp)_/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const text = (v) => (typeof v === 'string' && PRINTABLE.test(v) && !ID_LIKE.test(v) ? v : null);

function numbersOnly(v, depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.length <= 80 && !ID_LIKE.test(v) ? v : undefined;
  if (depth >= 5 || typeof v !== 'object') return undefined;
  if (Array.isArray(v)) return v.slice(0, 50).map(x => numbersOnly(x, depth + 1)).filter(x => x !== undefined);
  const out = {};
  for (const [k, x] of Object.entries(v)) { if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue; const y = numbersOnly(x, depth + 1); if (y !== undefined) out[k] = y; }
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
    return {
      version: typeof r.version === 'string' ? r.version.slice(0, 40) : null, config: typeof r.config === 'string' ? r.config.slice(0, 40) : null,
      seeds: Array.isArray(r.seeds) ? r.seeds.filter(Number.isInteger).slice(0, 20) : [], complete: r.complete === true, heldOut: r.heldOut === true,
      modelSha256: typeof r.modelSha256 === 'string' && SHA256_RE.test(r.modelSha256) ? r.modelSha256 : null,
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
