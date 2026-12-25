// backend/services/kya/model/model-scorer.js — asks the served kya-risk-v1 for one checkout (plan K3 Task 6). Never throws: any failure
// is { status: 'unavailable', reason }, and the row is stored without a score. The core's inference client has the breaker and
// its own time limit; here the wait can be shorter, when the caller has less left. The request can outlive that wait, so it is
// handed to `watch`: the caller owns it until it has ended. Codes and counts only; no vector or score is kept or logged.
import { createInferenceClient } from '../../../agents/core/account-security/inference-client.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { safeErrorCode } from '../constants.js';
import { SERVED_DIR, loadModelMeta, verifyModelFile } from './model-meta.js';

/** ms. KYA_MODEL_TIMEOUT_MS can only shorten it: the observer has 80 ms for everything. */
export const MODEL_TIMEOUT = Object.freeze({ default: 50, min: 5, max: 50 });
const LATENCY_WINDOW = 1000;
const fault = (code) => Object.assign(new Error(code), { code });

/** 0 to 1 in steps of 0.0001, from the FP32 probability the model gives: the same number as the trainer's score_of. */
export const scoreFromProbability = (p) => Math.floor(Math.fround(p) * 10000 + 0.5) / 10000;
export const modelBandFor = (score, { greyFrom }) => (score >= greyFrom ? 'grey' : 'low');

function timeoutOf(value) {
  const ms = Math.trunc(Number(value));
  return Number.isFinite(ms) && ms > 0 ? Math.min(MODEL_TIMEOUT.max, Math.max(MODEL_TIMEOUT.min, ms)) : MODEL_TIMEOUT.default;
}

export function createKyaModelScorer({ env, meta, fetchImpl = globalThis.fetch }) {
  const baseUrl = String(env.TRITON_URL ?? '').trim();
  if (!baseUrl) throw fault('triton_url_missing');
  const timeoutMs = timeoutOf(env.KYA_MODEL_TIMEOUT_MS);
  let client;
  try { client = createInferenceClient({ baseUrl, model: meta.modelName, input: meta.input.name, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs, fetchImpl }); } catch { throw fault('triton_url_invalid'); }
  const stats = { scored: 0, unavailable: 0, codes: {}, lastFailureCode: null };
  const latencies = [];

  const skipped = (reason) => {
    stats.unavailable++;
    stats.codes[reason] = (stats.codes[reason] ?? 0) + 1;
    return { status: 'unavailable', reason };
  };
  const failed = (reason) => { stats.lastFailureCode = reason; return skipped(reason); };

  /** `timeoutMs`: what the caller has left. `watch` gets the request. */
  async function score(vector, { timeoutMs: leftMs = timeoutMs, watch = undefined } = {}) {
    const waitMs = Math.min(timeoutMs, Math.floor(leftMs));
    if (!(waitMs >= MODEL_TIMEOUT.min)) return skipped('no_time_left');
    if (vector?.length !== meta.featureIds.length) return failed('bad_input');
    const startedAt = performance.now();
    let timer;
    try {
      const request = client.infer([vector]);
      watch?.(request);
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), waitMs); });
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
