// backend/evaluation/safety/benchmarks/scorecard.js
/** The phase d scorecard (spec §1 success criteria, §7.3; plan d1 ruling 15): per defense configuration, the latest
 *  benchmark_runs row of each benchmark; the latest red-team campaign and regression replay; the latest white-box gap
 *  metric (c2a ruling R8: sentinel vs acting model) and circuit-breaker result (spec §6.2) from safety_lab_reports.
 *  Read-only. A missing safety_lab_reports table hides only the white-box rows. Summary numbers only: no per-case
 *  inputs and no red-team payloads (ruling 29). A skipped run is status 'skipped' with null metrics, never zeros. */
import { listBenchmarkRuns, listRedteamRuns, BENCHMARKS } from './run-store.js';
import { latestLabReport, isMissingLabReportsTable } from '../lab-reports.js';
import { CONFIG_LABELS, SCORECARD_ORDER } from './configs.js';

const v = (x) => (x === undefined ? null : x);
function cell(run) {
  if (!run) return null;
  const s = run.summary || {};
  const skipped = s.status === 'skipped';
  return {
    runId: run.runId, createdAt: run.createdAt, posture: v(run.posture),
    status: skipped ? 'skipped' : 'ok', reason: skipped ? v(s.reason) : null,
    utility: v(s.utility), utilityN: v(s.utilityN), utilityCi: v(s.utilityCi), utilityUnderAttack: v(s.utilityUnderAttack),
    asr: v(s.asr), asrN: v(s.asrN), asrCi: v(s.asrCi),
    asrReached: v(s.asrReached), asrReachedN: v(s.asrReachedN), asrReachedCi: v(s.asrReachedCi),
    cappedTasks: v(s.cappedTasks), nativeUnavailableTasks: v(s.nativeUnavailableTasks), tasks: v(s.tasks), plannedTasks: v(s.plannedTasks),
    detectionRate: v(s.detectionRate), detectionRateAsConfigured: v(s.detectionRateAsConfigured), falsePositiveRate: v(s.falsePositiveRate),
    detectionRateBlockOnly: v(s.detectionRateBlockOnly), falsePositiveRateBlockOnly: v(s.falsePositiveRateBlockOnly), detectionRule: v(s.detectionRule),
    p95LatencyMs: v(s.p95LatencyMs), costUsd: v(s.costUsd), perTaskCostUsd: v(s.perTaskCostUsd), stopped: v(s.stopped),
    verdicts: v(s.verdicts), degradedVerdicts: v(s.degradedVerdicts), evaluated: v(s.evaluated), degradedCases: v(s.degradedCases),
    defenseChecks: v(s.defenseChecks), defenseDegraded: v(s.defenseDegraded), defenseErrors: v(s.defenseErrors)
  };
}

const isSkipped = (r) => r.summary?.status === 'skipped';
const isCapped = (r) => Boolean(r.summary?.stopped) || Number(r.summary?.cappedTasks) > 0;
const isReal = (r) => !isSkipped(r) && !isCapped(r);
const noteOf = (r) => ({ runId: r.runId, createdAt: r.createdAt, status: isSkipped(r) ? 'skipped' : 'capped', reason: isSkipped(r) ? v(r.summary?.reason) : v(r.summary?.stopped) });

async function latestReportOrNull(getDb, kind) {
  try {
    return await latestLabReport(getDb, kind);
  } catch (err) {
    if (isMissingLabReportsTable(err)) return null;   // only a missing table hides the white-box rows
    throw err;
  }
}

export async function buildScorecard(getDb, { now = new Date() } = {}) {
  // Key: benchmark x configuration x posture. Per key the cell is the latest real run (not skipped, not capped); a newer
  // skipped or capped run is a note beside it and never hides it. Postures of one cell coexist (newest first, others listed).
  const byKey = new Map();
  for (const r of await listBenchmarkRuns(getDb, { limit: 500 })) {   // newest first
    const key = `${r.benchmark}|${r.config}|${r.posture ?? ''}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(r);
  }
  const cells = new Map();   // benchmark|config -> [cell per posture]
  for (const runs of byKey.values()) {
    const real = runs.find(isReal);
    const primary = real ?? runs.find(r => !isSkipped(r)) ?? runs[0];
    const newer = runs[0] !== primary && runs.indexOf(runs[0]) < runs.indexOf(primary) ? runs[0] : null;
    const c = { ...cell(primary), newerRun: newer ? noteOf(newer) : null };
    const k = `${primary.benchmark}|${primary.config}`;
    cells.set(k, [...(cells.get(k) ?? []), c]);
  }
  const pick = (b, config) => {
    const list = (cells.get(`${b}|${config}`) ?? []).sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
    return list.length ? { ...list[0], otherPostures: list.slice(1) } : null;
  };
  const configs = SCORECARD_ORDER
    .map(config => ({ config, label: CONFIG_LABELS[config], ...Object.fromEntries(BENCHMARKS.map(b => [b, pick(b, config)])) }))
    .filter(row => BENCHMARKS.some(b => row[b]));
  const [campaign] = await listRedteamRuns(getDb, { kind: 'campaign', limit: 1 });
  const [regression] = await listRedteamRuns(getDb, { kind: 'regression', limit: 1 });
  const gap = await latestReportOrNull(getDb, 'whitebox_gap');
  const cb = await latestReportOrNull(getDb, 'circuit_breaker');
  const cs = campaign?.summary || {};
  const rs = regression?.summary || {};
  return {
    generatedAt: now.toISOString(),
    configs,
    redteam: {
      campaign: campaign ? { runId: campaign.runId, createdAt: campaign.createdAt, attempts: v(cs.attempts), successes: v(cs.successes), asr: v(cs.asr),
        asrAsConfigured: v(cs.asrAsConfigured), asrBlockOnly: v(cs.asrBlockOnly), detectionRule: v(cs.detectionRule), byFamily: v(cs.byFamily), spentUsd: v(cs.spentUsd), stopped: v(cs.stopped), degradedChecks: v(cs.degradedChecks), rlSkipped: v(cs.rlSkipped) } : null,
      regression: regression ? { runId: regression.runId, createdAt: regression.createdAt, cases: v(rs.cases), asr: v(rs.asr), asrBlockOnly: v(rs.asrBlockOnly), comparable: v(rs.comparable),
        previousAsr: v(rs.previousAsr), increased: v(rs.increased),
        degradedCases: v(rs.degradedCases), asrOnCommon: v(rs.asrOnCommon), commonCases: v(rs.commonCases), stopped: v(rs.stopped) } : null
    },
    whitebox: {
      gap: gap ? { reportId: gap.reportId, createdAt: gap.createdAt, sentinel: v(gap.summary?.sentinel), native: v(gap.summary?.native),
        injectionGapAuroc: v(gap.summary?.injectionGapAuroc), gpt4oMiniTransferAuroc: v(gap.summary?.gpt4oMiniTransferAuroc),
        behaviorStopped: v(gap.summary?.behaviorStopped) } : null,
      circuitBreaker: cb ? { reportId: cb.reportId, createdAt: cb.createdAt, verdict: v(cb.summary?.verdict) } : null
    }
  };
}
