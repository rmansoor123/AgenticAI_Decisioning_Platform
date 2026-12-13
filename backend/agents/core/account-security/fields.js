// backend/agents/core/account-security/fields.js — small shared helpers for the account-security stores (exported once, reused).
const FIELD_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A JSON field name that is safe to interpolate into a `data->>'<field>'` clause. */
export function assertField(name) {
  if (!FIELD_RE.test(String(name))) throw new Error(`invalid field name: ${JSON.stringify(name)}`);
  return name;
}

/** Exactly Date.prototype.toISOString() output (UTC, milliseconds, Z) and a real date, so text comparison orders correctly. */
export function isIsoTs(v) {
  return typeof v === 'string' && ISO_RE.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
}

export const rowData = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);

/** Comparator: ts ascending, ties broken by the id field. */
export const byTsThenId = (idKey) => (a, b) => String(a.ts).localeCompare(String(b.ts)) || String(a[idKey]).localeCompare(String(b[idKey]));

/** F7: the LAST `limit` rows of `rows`, ascending (sort ascending, keep the tail). Queries return newest-first, so a
 *  limit must keep the newest rows, never the oldest. */
export function lastAscending(rows, limit, cmp) {
  const sorted = [...rows].sort(cmp);
  return limit > 0 ? sorted.slice(-limit) : [];
}

/** Upper bound of rows one account-scoped read may scan (journal latest/count, device list). Shared, exported once. */
export const SCAN_CAP = 20000;

/** F5: every row of `table` tagged with `runId`, never silently truncated (cleanup relies on it): re-reads with a doubled
 *  limit until the db returns fewer rows than asked. Re-filtered in JS (scan-store pattern). Shared, exported once. */
export function queryAllByRun(db, table, runId, limit = 1000) {
  return queryAllWhere(db, table, "data->>'runId' = ?", [runId], (r) => r.runId === runId, limit);
}

/** The exhaustive read behind queryAllByRun for any indexed clause: every matching row (re-read with a doubled limit
 *  until the db returns fewer rows than asked), parsed and re-filtered in JS with `keep`. Shared, exported once. */
export async function queryAllWhere(db, table, where, params, keep, limit = 1000) {
  let fetch = Math.max(1, limit);
  for (;;) {
    const rows = await db.query(table, where, params, fetch);
    if (rows.length < fetch) return rows.map(rowData).filter(r => r && keep(r));
    fetch *= 2;
  }
}

/** A code-only label for an error (never its message: no PII, no secrets). Defined once here (F5); the domain wiring re-exports it. */
export const errorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 64);
