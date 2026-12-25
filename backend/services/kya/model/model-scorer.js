// backend/services/kya/model/model-scorer.js — asks the served kya-risk-v1 for one checkout (plan K3 Task 6). Never throws: any failure
// is { status: 'unavailable', reason }, and the row is stored without a score. The core's inference client has the breaker and
// aborts a request after its time limit. One that goes on all the same is handed to `watch`: the caller owns it until it has ended, or
// for REQUEST_LIMIT_MS. Then it is abandoned and counted, and nothing is sent for ABANDON_COOLDOWN_MS; after that one request at a time while an
// abandoned one is open, and none while ABANDONED_MAX are, so they cannot pile up. Codes and counts only; no vector or score is
// kept or logged.
import { createInferenceClient } from '../../../agents/core/account-security/inference-client.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { safeErrorCode } from '../constants.js';
import { SERVED_DIR, loadModelMeta, verifyModelFile } from './model-meta.js';

/** ms. KYA_MODEL_TIMEOUT_MS can only shorten it: a checkout keeps its place in the observer meanwhile. */
export const MODEL_TIMEOUT = Object.freeze({ default: 50, min: 5, max: 50 });
export const REQUEST_LIMIT_MS = 1000;
export const ABANDON_COOLDOWN_MS = 30000;
export const ABANDONED_MAX = 16;
const LATENCY_WINDOW = 1000;
const fault = (code) => Object.assign(new Error(code), { code });

/** 0 to 1 in steps of 0.0001, from the FP32 probability the model gives: the same number as the trainer's score_of. */
export const scoreFromProbability = (p) => Math.floor(Math.fround(p) * 10000 + 0.5) / 10000;
export const modelBandFor = (score, { greyFrom }) => (score >= greyFrom ? 'grey' : 'low');

function timeoutOf(value) {
  const ms = Math.trunc(Number(value));
  return Number.isFinite(ms) && ms > 0 ? Math.min(MODEL_TIMEOUT.max, Math.max(MODEL_TIMEOUT.min, ms)) : MODEL_TIMEOUT.default;
}

export function createKyaModelScorer({ env, meta, fetchImpl = globalThis.fetch, requestLimitMs = REQUEST_LIMIT_MS, now = () => performance.now() }) {
  const baseUrl = String(env.TRITON_URL ?? '').trim();
  if (!baseUrl) throw fault('triton_url_missing');
  const timeoutMs = timeoutOf(env.KYA_MODEL_TIMEOUT_MS);
  let client;
  try { client = createInferenceClient({ baseUrl, model: meta.modelName, input: meta.input.name, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs, fetchImpl }); } catch { throw fault('triton_url_invalid'); }
  const stats = { scored: 0, unavailable: 0, abandoned: 0, codes: {}, lastFailureCode: null };
  let open = 0;         // requests that are waited for
  let left = 0;         // abandoned ones that have not ended
  let quietUntil = -Infinity;
  const latencies = [];

  const skipped = (reason) => {
    stats.unavailable++;
    stats.codes[reason] = (stats.codes[reason] ?? 0) + 1;
    return { status: 'unavailable', reason };
  };
  const failed = (reason) => { stats.lastFailureCode = reason; return skipped(reason); };

  const quiet = () => now() < quietUntil || left >= ABANDONED_MAX || (left > 0 && open > 0);
  /** Settles when the request has ended, or at the limit. `infer` never rejects. */
  const owned = (request) => new Promise((resolve) => {
    open++;
    let gone = false;
    const limit = setTimeout(() => { gone = true; open--; left++; stats.abandoned++; stats.lastFailureCode = 'request_abandoned'; quietUntil = now() + ABANDON_COOLDOWN_MS; resolve(); }, requestLimitMs);
    request.finally(() => { clearTimeout(limit); if (gone) left--; else open--; resolve(); });
  });

  /** `watch` gets a promise of the request's end. */
  async function score(vector, { watch = undefined } = {}) {
    if (vector?.length !== meta.featureIds.length) return failed('bad_input');
    if (quiet()) return skipped('request_abandoned');
    const startedAt = performance.now();
    let timer;
    try {
      const request = client.infer([vector]);
      const end = owned(request);
      watch?.(end);
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), timeoutMs); });
      const answer = await Promise.race([request, late]);
      if (!answer.ok) return failed(answer.reason);
      const value = scoreFromProbability(answer.probs[0]);
      stats.scored++;
      latencies.push(performance.now() - startedAt);
      if (latencies.length > LATENCY_WINDOW) latencies.shift();
      return { status: 'ok', score: value, band: modelBandFor(value, meta.bands), version: meta.version };
    } catch (err) { return failed(safeErrorCode(err)); } finally { clearTimeout(timer); }
  }

  return {
    version: meta.version, timeoutMs, score,
    /** Counts a checkout that is not sent to the model, for `reason`. */
    skipped,
    status: () => ({ version: meta.version, ...stats, codes: { ...stats.codes }, breaker: client.status().state.toLowerCase(), scoreMs: percentiles(latencies) })
  };
}

/** The live model: the placed file, its meta and its server -> { scorer, status() }; without any of them `scorer` is null and the
 *  status says why. Never throws, and asks nobody: a server that is not there is seen at the first checkout. */
export function openKyaModel({ env, config, dir = SERVED_DIR, fetchImpl = undefined }) {
  try {
    if (!String(env?.TRITON_URL ?? '').trim()) throw fault('triton_url_missing');
    const meta = loadModelMeta(dir, config);
    verifyModelFile(meta, dir);
    const scorer = createKyaModelScorer({ env, meta, fetchImpl });
    return { scorer, status: () => ({ enabled: true, reason: null, ...scorer.status() }) };
  } catch (err) {
    const reason = safeErrorCode(err);
    return { scorer: null, status: () => ({ enabled: false, reason }) };
  }
}
