// backend/services/kya/api-answers.js — the error answers of the two /api/kya routers (plan K1 R12), defined once. Every answer
// is a fixed text or a code of our own: an unexpected error (a database failure, a bug) is 500 `kya_error`, and only its code
// goes to the log, at most once a minute per code (GET /status is open: a caller must not be able to fill the log).
import { safeErrorCode } from './constants.js';
import { publicReason } from './public-codes.js';
import { isMissingKyaTable, isMissingKyaK2Table } from './tables.js';
import { isMissingK3Table } from './k3-tables.js';
import { isMissingKyaK4Table } from './k4-tables.js';

const LOG_EVERY_MS = 60000;
const MIGRATION = 'migration_030_missing';
const MIGRATION_K2 = 'migration_031_missing';
const MIGRATION_K3 = 'migration_032_missing';
const MIGRATION_K4 = 'migration_033_missing';

/** Its message is the answer: fixed texts only, never the refused value. */
export class BadRequest extends Error {}
/** A refusal with one of our codes. */
export class ApiError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status; } }

/** The running services, or KYA's own reason for being off (503; its cause is in the boot log). */
export function servicesOf(getRuntime) {
  const rt = getRuntime?.();
  if (rt?.services) return rt.services;
  throw new ApiError(publicReason(rt?.coreStatus?.reason ?? 'kya_unavailable'), 503);
}

/** { fail: answers an error, report: logs one }. */
export function createAnswers({ log = (m) => console.warn(m) } = {}) {
  const loggedAt = new Map();
  const report = (err) => {
    const code = safeErrorCode(err);
    const nowMs = Date.now();
    if (nowMs - (loggedAt.get(code) ?? -Infinity) < LOG_EVERY_MS) return;
    loggedAt.set(code, nowMs);
    try { log(`[kya] api request failed: code=${code}`); } catch { /* logging never changes an answer */ }
  };
  const fail = (res, err) => {
    const answer = (status, error, more = {}) => res.status(status).json({ success: false, error, ...more });
    if (err instanceof BadRequest) return answer(400, err.message);
    if (err?.name === 'KyaError') return answer(err.status, err.code, err.status === 401 ? { reviewerRequired: true } : {});
    if (isMissingKyaTable(err) || (err instanceof ApiError && err.code === MIGRATION)) return answer(503, MIGRATION, { migrationRequired: true });
    if (isMissingKyaK2Table(err)) return answer(503, MIGRATION_K2, { code: MIGRATION_K2, migrationRequired: true });   // K2 routes only: K1 has no such table
    if (isMissingK3Table(err) || (err instanceof ApiError && err.code === MIGRATION_K3)) return answer(503, MIGRATION_K3, { code: MIGRATION_K3, migrationRequired: true });
    if (isMissingKyaK4Table(err) || (err instanceof ApiError && err.code === MIGRATION_K4)) return answer(503, MIGRATION_K4, { code: MIGRATION_K4, migrationRequired: true });
    if (err instanceof ApiError) return answer(err.status, err.code);
    report(err);
    return err?.code === 'kya_store_timeout' ? answer(503, 'kya_store_timeout') : answer(500, 'kya_error');
  };
  return { fail, report };
}

/** Last in each router. A path that cannot be decoded would otherwise reach the gateway's error page, which repeats it. */
export const undecodablePath = (fail) => (err, _req, res, _next) => fail(res, err instanceof URIError || err?.status === 400 ? new BadRequest('invalid_path') : err);
