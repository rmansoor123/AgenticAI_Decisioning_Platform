// backend/services/kya/api-answers.js — the error answers of the two /api/kya routers (plan K1 R12), defined once. Every answer
// is a fixed text or a code of our own: an unexpected error (a database failure, a bug) is 500 `kya_error`, and only its code
// goes to the log, at most once a minute per code (GET /overview is open: a caller must not be able to fill the log).
import { safeErrorCode, CODE_RE } from './constants.js';
import { isMissingKyaTable } from './tables.js';

const LOG_EVERY_MS = 60000;
const MIGRATION = 'migration_030_missing';

/** Its message is the answer: fixed texts only, never the refused value. */
export class BadRequest extends Error {}
class Unavailable extends Error { constructor(code) { super(code); this.code = code; } }

/** The running services, or KYA's own reason for being off (503). */
export function servicesOf(getRuntime) {
  const rt = getRuntime?.();
  if (rt?.services) return rt.services;
  const reason = rt?.coreStatus?.reason;
  throw new Unavailable(typeof reason === 'string' && CODE_RE.test(reason) ? reason : 'kya_unavailable');
}

export function createFail({ log = (m) => console.warn(m) } = {}) {
  const loggedAt = new Map();
  const report = (err) => {
    const code = safeErrorCode(err);
    const nowMs = Date.now();
    if (nowMs - (loggedAt.get(code) ?? -Infinity) < LOG_EVERY_MS) return;
    loggedAt.set(code, nowMs);
    try { log(`[kya] api request failed: code=${code}`); } catch { /* logging never changes an answer */ }
  };
  return (res, err) => {
    const answer = (status, error, more = {}) => res.status(status).json({ success: false, error, ...more });
    if (err instanceof BadRequest) return answer(400, err.message);
    if (err?.name === 'KyaError') return answer(err.status, err.code, err.status === 401 ? { reviewerRequired: true } : {});
    if (isMissingKyaTable(err) || (err instanceof Unavailable && err.code === MIGRATION)) return answer(503, MIGRATION, { migrationRequired: true });
    if (err instanceof Unavailable) return answer(503, err.code);
    report(err);
    return err?.code === 'kya_store_timeout' ? answer(503, 'kya_store_timeout') : answer(500, 'kya_error');
  };
}

/** Last in each router. A path that cannot be decoded would otherwise reach the gateway's error page, which repeats it. */
export const undecodablePath = (fail) => (err, _req, res, _next) => fail(res, err instanceof URIError || err?.status === 400 ? new BadRequest('invalid_path') : err);
