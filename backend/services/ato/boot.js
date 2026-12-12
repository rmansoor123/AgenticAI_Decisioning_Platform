// backend/services/ato/boot.js
/**
 * Starts ATO-1 inside the gateway (R4). Never throws and never blocks boot: ATO_INGESTION=false, migration 022 missing,
 * a database failure, Kafka unavailable (the streaming factory silently falls back to the in-process engine: ATO
 * refuses it) or a start error leave ingestion OFF with a reason that GET /api/ato/security/status reports.
 * Reasons carry codes only (never error messages): no PII, no secrets.
 * A second start while ingestion runs (or while a start is in flight) is a no-op returning the same runtime.
 * stopAtoServices() awaits ingestion stop() for at most timeoutMs, then logs a code and lets shutdown continue.
 */
import { createAtoIngestion, errorCode } from './ingestion.js';
import { isMissingAtoTable } from './tables.js';
import { AUTH_TOPIC, INGESTION_GROUP } from './constants.js';
import { getAtoRuntime, setAtoRuntime } from './runtime.js';

export const STOP_TIMEOUT_MS = 5000;
let pending = null;

export function startAtoServices(opts = {}) {
  const running = getAtoRuntime();
  if (running?.ingestion) return Promise.resolve(running);
  if (!pending) pending = start(opts).finally(() => { pending = null; });
  return pending;
}

async function start({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = createAtoIngestion, log = console.log }) {
  const runtime = { ingestion: null, streaming: null, ingestionStatus: { enabled: false, reason: null } };
  const off = (reason) => { runtime.ingestionStatus = { enabled: false, reason }; };
  try {
    if (String(env.ATO_INGESTION ?? 'true').toLowerCase() === 'false') off('disabled_by_env');
    else {
      let probeFailed = false;
      try { await getDb().count('auth_events'); } catch (err) { probeFailed = true; off(isMissingAtoTable(err) ? 'migration_022_missing' : `db_probe_failed:${errorCode(err)}`); }
      if (!probeFailed) {
        const streaming = await getStreaming();
        if (getStreamingBackendType() !== 'kafka') off('kafka_unavailable');
        else {
          const ingestion = createIngestion({ getDb });
          try {
            await ingestion.start({ streaming });
          } catch (err) {
            try { await ingestion.stop?.(); } catch { /* cleanup is best effort; the start error is what we report */ }
            throw err;
          }
          runtime.ingestion = ingestion;
          runtime.streaming = streaming;
          runtime.ingestionStatus = { enabled: true, reason: null };
        }
      }
    }
  } catch (err) {
    runtime.ingestion = null;
    off(`start_failed:${errorCode(err)}`);
  }
  setAtoRuntime(runtime);
  log(runtime.ingestionStatus.enabled ? `[ato] ingestion on (Kafka ${AUTH_TOPIC}, group ${INGESTION_GROUP})` : `[ato] ingestion OFF: ${runtime.ingestionStatus.reason}`);
  return runtime;
}

/** Shutdown: awaits ingestion stop() (which waits for an in-flight poll) for at most timeoutMs. Never throws.
 *  Resolves 'stopped' | 'timeout' | 'error' | 'idle'. The runtime is kept with ingestion OFF (reason 'stopped'). */
export async function stopAtoServices({ timeoutMs = STOP_TIMEOUT_MS, log = console.log } = {}) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); });
  try {
    // A start still in flight (e.g. SIGTERM during boot) is awaited within the same bound, so the ingestion it is about
    // to install is stopped too instead of surviving shutdown.
    if (pending && (await Promise.race([pending.then(() => 'started'), timeout])) === 'timeout') {
      log('[ato] ingestion stop: stop_timeout');
      return 'timeout';
    }
    const runtime = getAtoRuntime();
    const ingestion = runtime?.ingestion;
    if (!ingestion) return 'idle';
    runtime.ingestion = null;
    runtime.ingestionStatus = { enabled: false, reason: 'stopped' };
    const result = await Promise.race([Promise.resolve(ingestion.stop()).then(() => 'stopped'), timeout]);
    if (result === 'timeout') log('[ato] ingestion stop: stop_timeout');
    return result;
  } catch (err) {
    log(`[ato] ingestion stop: ${errorCode(err)}`);
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}
