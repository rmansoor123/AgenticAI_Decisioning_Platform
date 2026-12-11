// backend/evaluation/safety/lab-reports.js
/** Stored white-box lab results (plan c2a ruling 11; controller ruling R8) in `safety_lab_reports` (JSONB, report_id),
 *  through the database factory's db_ops (every call awaited), until phase d's benchmark_runs / scorecard reads them.
 *  One row per run: { reportId, kind, createdAt, actor, summary, metrics, inputs }. Reports are few (one per lab run),
 *  so listing reads at most 200 rows of a kind and sorts them newest first. */
import { newRunId } from './benchmarks/run-store.js';

export const LAB_REPORT_KINDS = Object.freeze(['whitebox_gap', 'circuit_breaker', 'semantic_entropy_calibration']);
const TABLE = 'safety_lab_reports';
const MAX_ROWS = 200;

/** True when the error is a missing safety_lab_reports table (migration 019 not applied). */
export const isMissingLabReportsTable = (err) => err?.code === '42P01' || /safety_lab_reports.*(does not exist|no such table)|no such table.*safety_lab_reports/i.test(String(err?.message || ''));

export const newReportId = (now = new Date()) => newRunId('SLR', now);

export async function recordLabReport(getDb, { kind, summary = {}, metrics = {}, inputs = {}, actor, now = new Date() }) {
  if (!LAB_REPORT_KINDS.includes(kind)) throw new Error(`unknown lab report kind ${kind}; one of ${LAB_REPORT_KINDS.join(', ')}`);
  if (!actor) throw new Error('recordLabReport needs an actor');
  const report = { reportId: newReportId(now), kind, createdAt: now.toISOString(), actor: String(actor), summary, metrics, inputs };
  await getDb().insert(TABLE, 'report_id', report.reportId, report);
  return report;
}

export async function listLabReports(getDb, { kind = null, limit = 50 } = {}) {
  const rows = kind
    ? await getDb().query(TABLE, "data->>'kind' = ?", [kind], MAX_ROWS)
    : await getDb().getAll(TABLE, MAX_ROWS, 0);
  return rows.map(r => r.data).filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, Math.max(1, Math.min(Number(limit) || 50, MAX_ROWS)));
}

export async function latestLabReport(getDb, kind) {
  return (await listLabReports(getDb, { kind, limit: 1 }))[0] ?? null;
}
