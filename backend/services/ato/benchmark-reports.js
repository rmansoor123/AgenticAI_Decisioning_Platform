// backend/services/ato/benchmark-reports.js
/** Stored ATO benchmark reports for the open Benchmark page (plan ATO-4 rulings 17, 20). Read with fs from the reports
 *  directory (never an import of evaluation/: the production import guard), size-capped, symlinks refused, and served
 *  through an explicit whitelist: names, versions, counts and rates only (no ids, no identity values). */
import { readdirSync, readFileSync, lstatSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CODE_RE, TS_RE } from './constants.js';

export const BENCHMARK_REPORTS_DIR = fileURLToPath(new URL('../../evaluation/ato/reports/benchmark', import.meta.url));
export const REPORT_ID_RE = /^ato-benchmark-\d{8}-[0-9a-f]{8}$/;
const MAX_BYTES = 2 * 1024 * 1024;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const code = (v) => (typeof v === 'string' && CODE_RE.test(v) ? v : null);
const pick = (o, keys) => (o && typeof o === 'object' ? Object.fromEntries(keys.map(k => [k, num(o[k])])) : null);
const counts = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k, v]) => CODE_RE.test(k) && Number.isFinite(v))) : {});
/** A map keyed by code-shaped names (attack types) whose values go through `view`. */
const byKey = (o, view) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k, v]) => CODE_RE.test(k) && v && typeof v === 'object').map(([k, v]) => [k, view(v)])) : {});
const CASHOUT_KEYS = ['labels', 'withCashout', 'stoppedBeforeCashout'];

function configView(c) {
  if (!c || typeof c !== 'object') return null;
  const byType = byKey(c.detection?.byType, (m) => ({ ...pick(m, ['labels', 'detected', 'rate']), firstActionStages: counts(m.firstActionStages), ttdSeconds: m.ttdSeconds ? pick(m.ttdSeconds, ['median', 'p90']) : null }));
  return {
    detection: { byType, accountTakeover: pick(c.detection?.accountTakeover, ['labels', 'detected', 'rate']) },
    cashout: c.cashout ? { ...pick(c.cashout, CASHOUT_KEYS), byType: byKey(c.cashout.byType, (m) => pick(m, CASHOUT_KEYS)) } : null,
    payoutHeldUsd: num(c.payoutHeldUsd), attackPayoutUsd: num(c.attackPayoutUsd),
    friction: c.friction ? { ...pick(c.friction, ['stepUpsPer1000BenignLogins', 'benignStepUps', 'benignHolds', 'benignHeldUsd']), bankChange: c.friction.bankChange ? pick(c.friction.bankChange, ['benignEvents', 'benignWithAction', 'wouldBeStepUps']) : null } : null,
    falseLockRecommendations: num(c.falseLockRecommendations),
    campaigns: c.campaigns ? pick(c.campaigns, ['groundTruth', 'detected', 'meanJaccard', 'attackCampaigns', 'falseCampaigns', 'mixedCampaigns', 'benignMembers', 'supersededCampaigns', 'staleCampaigns', 'staleFalseCampaigns', 'ttdMinutesMedian']) : null,
    model: c.model ? pick(c.model, ['scoredEvents', 'unscoredEvents', 'vectorMismatch']) : null,
    agent: c.agent ? { ...pick(c.agent, ['reviewed', 'capRefused']), skippedBy: counts(c.agent.skippedBy) } : null,
    paid: c.paid ? pick(c.paid, ['maxUsd', 'allocatedUsd', 'spentUsd', 'capRefused']) : null,
    spendUsd: num(c.spendUsd)
  };
}

export function benchmarkReportView(r) {
  const f = r.frozen ?? {};
  return {
    reportId: r.reportId, generator: code(r.generator), createdAt: TS_RE.test(String(r.createdAt)) ? r.createdAt : null,
    seeds: Array.isArray(r.seeds) ? r.seeds.filter(Number.isInteger).slice(0, 50) : [],
    seedsOverride: typeof r.seedsOverride === 'boolean' ? r.seedsOverride : null, overlap: Array.isArray(r.overlap) ? r.overlap.filter(Number.isInteger).slice(0, 50) : [],
    anchor: TS_RE.test(String(r.anchor)) ? r.anchor : null,
    episode: pick(r.episode, ['sellers', 'minutes', 'historyDays']),
    frozen: { onnxSha256: /^[0-9a-f]{64}$/.test(String(f.onnxSha256)) ? f.onnxSha256 : null, weightsVersion: code(f.weightsVersion), featuresVersion: code(f.featuresVersion), killChainVersion: code(f.killChainVersion), actionRulesVersion: code(f.actionRulesVersion), campaignVersion: code(f.campaignVersion), modelVersion: code(f.modelVersion),
      modelSha256: /^[0-9a-f]{64}$/.test(String(f.modelSha256)) ? f.modelSha256 : null, modelBands: pick(f.modelBands, ['greyFrom', 'highFrom']), bands: pick(f.bands, ['greyFrom', 'highFrom']) },
    modelSource: code(r.modelSource), tritonParity: r.tritonParity ? pick(r.tritonParity, ['maxAbsDiff', 'n']) : null,
    review: r.review ? pick(r.review, ['maxPerHour', 'callsPerMinute', 'queueMax']) : null,
    configs: Object.fromEntries(Object.entries(r.configs ?? {}).filter(([k]) => CODE_RE.test(k)).map(([k, c]) => [k, configView(c)])),
    ...limitationsView(r.limitations)
  };
}

/** Final fix I2: printable text (Unicode allowed: React renders it as text; no control characters), <= 600 chars each,
 *  at most 20; anything dropped or cut is flagged (limitationsTruncated) instead of vanishing silently. The benchmark
 *  writes the model card's caveats first, so the cap never removes them. */
const LIMITATION_MAX = 20;
const PRINTABLE_RE = /^[^\u0000-\u001f\u007f-\u009f]+$/u;
function limitationsView(list) {
  if (!Array.isArray(list)) return { limitations: [], limitationsTruncated: false };
  const ok = list.filter(x => typeof x === 'string' && x.length <= 600 && PRINTABLE_RE.test(x));
  return { limitations: ok.slice(0, LIMITATION_MAX), limitationsTruncated: ok.length !== list.length || ok.length > LIMITATION_MAX };
}

function readFile(dir, id) {
  if (!REPORT_ID_RE.test(String(id))) return null;
  const file = path.join(dir, `${id}.json`);
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_BYTES) return null;
    const r = JSON.parse(readFileSync(file, 'utf8'));
    return r && typeof r === 'object' && r.reportId === id ? r : null;
  } catch { return null; }
}

export function listBenchmarkReports({ dir = BENCHMARK_REPORTS_DIR, limit = 50 } = {}) {
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  // only `<id>.json` names, newest name first (the id starts with its date), sliced to `limit` BEFORE any file is read or parsed
  const ids = names.filter(n => n.endsWith('.json')).map(n => n.slice(0, -5)).filter(id => REPORT_ID_RE.test(id)).sort().reverse().slice(0, limit);
  return ids.map(id => readFile(dir, id)).filter(Boolean)
    .map(r => { const v = benchmarkReportView(r); return { reportId: v.reportId, createdAt: v.createdAt, seeds: v.seeds, configs: Object.keys(v.configs), modelSource: v.modelSource }; })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}

export function readBenchmarkReport(id, { dir = BENCHMARK_REPORTS_DIR } = {}) {
  const r = readFile(dir, id);
  return r ? benchmarkReportView(r) : null;
}
