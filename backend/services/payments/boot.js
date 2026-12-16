// backend/services/payments/boot.js
/**
 * Starts Payments P1 inside the gateway (plan P1 rulings 4, 6, 7). Never throws and never blocks boot. In order:
 * PAYMENTS_INGESTION=false -> disabled_by_env; PAYMENTS_HASH_KEY missing / malformed -> hash_key_missing / hash_key_invalid
 * (checked BEFORE any database or Kafka I/O: fail-closed, R2); migration 026 missing -> migration_026_missing (other DB
 * failures db_probe_failed:<code>); the streaming factory fell back to the in-process engine -> kafka_unavailable; the
 * ingestion module (which validates the weights at load / construction) is imported lazily, so a bad weights file is
 * weights_invalid:<code>; a start error stops the half-started ingestion -> start_failed:<code>. Reasons are codes only: the
 * key, error messages and payloads are never logged. A second start while running (or in flight) returns the same runtime.
 */
import { isMissingPaymentsTable } from './tables.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, INGESTION_GROUP, errorCode } from './constants.js';
import { resolvePaymentsHashKey } from './hash-key.js';
import { getPaymentsRuntime, setPaymentsRuntime } from './runtime.js';

export const STOP_TIMEOUT_MS = 5000;
let pending = null;

export function startPaymentsServices(opts = {}) {
  const running = getPaymentsRuntime();
  if (running?.ingestion) return Promise.resolve(running);
  if (!pending) pending = start(opts).finally(() => { pending = null; });
  return pending;
}

async function ingestionFactory(createIngestion, loadIngestion) {
  if (createIngestion) return createIngestion;
  const create = (await loadIngestion())?.createPaymentsIngestion;
  if (typeof create !== 'function') throw Object.assign(new Error('ingestion module has no createPaymentsIngestion'), { code: 'ingestion_module_invalid' });
  return create;
}

async function start({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = null, loadIngestion = () => import('./ingestion.js'), log = console.log }) {
  const runtime = { ingestion: null, ingestionStatus: { enabled: false, reason: null } };
  const off = (reason) => { runtime.ingestionStatus = { enabled: false, reason }; };
  try {
    const disabled = String(env.PAYMENTS_INGESTION ?? 'true').toLowerCase() === 'false';
    const key = disabled ? null : resolvePaymentsHashKey(env);
    if (disabled) off('disabled_by_env');
    else if (!key.ok) off(key.reason);
    else {
      let probeOk = true;
      try { await getDb().count('pay_checkouts'); } catch (err) { probeOk = false; off(isMissingPaymentsTable(err) ? 'migration_026_missing' : `db_probe_failed:${errorCode(err)}`); }
      if (probeOk) {
        const streaming = await getStreaming();
        if (getStreamingBackendType() !== 'kafka') off('kafka_unavailable');
        else {
          let ingestion = null;
          try {
            const create = await ingestionFactory(createIngestion, loadIngestion);
            ingestion = create({ getDb, secret: key.secret, riskEventsEnabled: String(env.PAYMENTS_RISK_EVENTS ?? 'true').toLowerCase() !== 'false' });
          } catch (err) { off(`weights_invalid:${errorCode(err)}`); }
          if (ingestion) {
            try {
              await ingestion.start({ streaming });
            } catch (err) {
              try { await ingestion.stop?.(); } catch { /* best effort; the start error is what we report */ }
              throw err;
            }
            runtime.ingestion = ingestion;
            runtime.ingestionStatus = { enabled: true, reason: null };
          }
        }
      }
    }
  } catch (err) {
    runtime.ingestion = null;
    off(`start_failed:${errorCode(err)}`);
  }
  log(runtime.ingestionStatus.enabled
    ? `[payments] ingestion on (Kafka ${CHECKOUT_TOPIC} + ${ISSUER_TOPIC}, group ${INGESTION_GROUP}, key id ${runtime.ingestion.status?.().keyId ?? 'unknown'})`
    : `[payments] ingestion OFF: ${runtime.ingestionStatus.reason}`);
  setPaymentsRuntime(runtime);
  return runtime;
}

export async function stopPaymentsServices({ timeoutMs = STOP_TIMEOUT_MS, log = console.log } = {}) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); });
  try {
    if (pending && (await Promise.race([pending.then(() => 'started'), timeout])) === 'timeout') { log('[payments] ingestion stop: stop_timeout'); return 'timeout'; }
    const runtime = getPaymentsRuntime();
    const ingestion = runtime?.ingestion;
    if (!ingestion) return 'idle';
    runtime.ingestion = null;
    runtime.ingestionStatus = { enabled: false, reason: 'stopped' };
    const r = await Promise.race([Promise.resolve().then(() => ingestion.stop()).then(() => 'stopped', (err) => { log(`[payments] ingestion stop failed: ${errorCode(err)}`); return 'failed'; }), timeout]);
    if (r === 'timeout') log('[payments] ingestion stop: stop_timeout');
    return r;
  } finally {
    clearTimeout(timer);
  }
}
