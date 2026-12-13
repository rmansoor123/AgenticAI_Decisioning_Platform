// backend/services/ato/evaluate.js
/**
 * POST /api/ato/evaluate as a thin wrapper (spec §3; R7; plan ATO-2 ruling 15). The route keeps its response and its
 * existing agent evaluation (cost unchanged); after the 202 it hands the body here, and this writes ONE auth event
 * through the ATO-1 pipeline (Kafka auth.events, key sellerId; the gateway ingestion validates, scores and runs
 * prevention). Only for a seller that has an identity: the event carries that identity's runId and simulated: true, so
 * cleanup by run removes it, and an eventId prefixed AEV-EVAL- (the grey-zone reviewer skips those: the route already
 * runs the agent). Only types that need no change payload are mapped. Never throws; logs carry codes only.
 */
import { randomBytes } from 'crypto';
import { IdentityStore } from './identity-store.js';
import { AUTH_TOPIC, SELLER_ID_RE, EVALUATE_EVENT_PREFIX, errorCode } from './constants.js';
import { getAtoRuntime } from './runtime.js';

export const EVALUATE_TYPE_MAP = Object.freeze({
  LOGIN: 'LOGIN_SUCCESS', LOGIN_ATTEMPT: 'LOGIN_SUCCESS', LOGIN_SUCCESS: 'LOGIN_SUCCESS', SESSION_START: 'LOGIN_SUCCESS',
  LOGIN_FAILED: 'LOGIN_FAILED', FAILED_LOGIN: 'LOGIN_FAILED',
  PASSWORD_CHANGE: 'PASSWORD_RESET_COMPLETED', PASSWORD_RESET: 'PASSWORD_RESET_COMPLETED'
});
const COUNTRY_RE = /^[A-Z]{2}$/;

export function createEvaluateRecorder({ getDb, getRuntime = getAtoRuntime, clock = Date.now, rand = () => randomBytes(6).toString('hex'), log = (m) => console.warn(m) }) {
  const stats = { produced: 0, skipped: 0, failed: 0, skippedBy: {} };
  const skip = (reason) => { stats.skipped++; stats.skippedBy[reason] = (stats.skippedBy[reason] || 0) + 1; return { status: 'skipped', reason }; };
  return {
    stats,
    async record(body = {}) {
      try {
        const rt = getRuntime?.() ?? null;
        if (!rt?.ingestionStatus?.enabled || typeof rt.streaming?.produce !== 'function') return skip('ingestion_off');
        const sellerId = body?.sellerId;
        if (!SELLER_ID_RE.test(String(sellerId ?? ''))) return skip('invalid_seller');
        const type = EVALUATE_TYPE_MAP[String(body?.eventType ?? '').toUpperCase()];
        if (!type) return skip('unmapped_type');
        const identity = await new IdentityStore({ getDb }).get(sellerId);
        if (!identity?.runId) return skip('no_identity');
        const fp = typeof body?.deviceInfo?.fingerprint === 'string' && body.deviceInfo.fingerprint.length >= 1 && body.deviceInfo.fingerprint.length <= 128 ? body.deviceInfo.fingerprint : null;
        const country = COUNTRY_RE.test(String(body?.location?.country ?? '')) ? body.location.country : null;
        const event = {
          schemaVersion: 1, eventId: `${EVALUATE_EVENT_PREFIX}${rand()}`, type, sellerId,
          sessionId: type === 'LOGIN_SUCCESS' ? `SES-EVAL-${rand()}` : null, deviceFingerprint: fp, ip: null,
          geo: country ? { country, city: null } : null, userAgent: null, outcome: type === 'LOGIN_FAILED' ? 'failure' : 'success',
          mfaMethod: null, channel: 'web', change: null, amount: null, ts: new Date(clock()).toISOString(), simulated: true, runId: identity.runId
        };
        await rt.streaming.produce(AUTH_TOPIC, sellerId, event);
        stats.produced++;
        return { status: 'produced', eventId: event.eventId };
      } catch (err) {
        stats.failed++;
        log(`[ato] /evaluate auth event failed: ${errorCode(err)}`);
        return { status: 'failed', reason: errorCode(err) };
      }
    }
  };
}

let singleton = null;
/** The gateway's recorder: database factory + the ATO runtime. The factory module is imported on first use, so importing
 *  the router stays side-effect free; getDbOps() is read on every call (the db is initialised at boot). */
export function getEvaluateRecorder() {
  if (!singleton) {
    let factory = null;
    const recorder = createEvaluateRecorder({ getDb: () => factory.getDbOps() });
    singleton = {
      stats: recorder.stats,
      async record(body) {
        factory ??= await import('../../shared/common/database-factory.js');
        return recorder.record(body);
      }
    };
  }
  return singleton;
}
