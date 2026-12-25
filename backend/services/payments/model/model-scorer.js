// backend/services/payments/model/model-scorer.js
/**
 * pay-risk-v1 scoring for one checkout (plan P4 rulings 9-10). Never throws: any failure is status 'unavailable' with a code,
 * and the deterministic path decides (fail-open). Backends: Triton (live, through the core inference client: strict timeout,
 * circuit breaker, code-only failures) or a lookup of precomputed probabilities by checkout id (offline evaluation: the
 * staging ONNX scored in process). Keeps the last `windowSize` vectors and scores in memory for PSI drift (no ids; a restart
 * resets the window). Triton serves FP32 probabilities, so the score rounds Math.fround(p) for exact parity with the trainer.
 */
import { toModelVector } from '../../../agents/core/payment-risk/model-vector.js';
import { driftReport } from '../../../agents/core/account-security/drift.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { createInferenceClient } from '../../../agents/core/account-security/inference-client.js';

const KNOWN_REASON = /^(bad_input|breaker_open|timeout|network|http_\d{1,3}|bad_output|not_scored|error)$/;
export const MODEL_STATUSES = Object.freeze(['ok', 'unavailable']);
export const MODEL_TIMEOUT = Object.freeze({ default: 25, min: 5, max: 200 });
export const scoreFromProbability = (p) => Math.min(100, Math.max(0, Math.floor(Math.fround(p) * 100 + 0.5)));
export const modelBandFor = (score, bands) => (score >= bands.highFrom ? 'high' : score >= bands.greyFrom ? 'grey' : 'low');
const TIMEOUT = Symbol('timeout');
const code = (err) => String(err?.code || 'error').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);

export function tritonBackend(client) {
  return { kind: 'triton', predict: (vectors) => client.infer(vectors), ready: () => client.ready?.() ?? Promise.resolve(false), status: () => client.status?.() ?? null };
}
export function lookupBackend(probByCheckoutId) {
  return { kind: 'lookup', predict: async (_vectors, { checkoutIds = [] } = {}) => {
    const probs = checkoutIds.map(id => probByCheckoutId.get(id));
    return probs.every(p => typeof p === 'number' && Number.isFinite(p)) ? { ok: true, probs } : { ok: false, reason: 'not_scored' };
  } };
}

export class ModelScorer {
  constructor({ meta, backend, timeoutMs = MODEL_TIMEOUT.default, windowSize = 5000, now = () => performance.now() }) {
    Object.assign(this, { meta, backend, timeoutMs, windowSize, now });
    this.version = meta.version;
    this.window = { vectors: [], scores: [] };
    this.latencies = [];
    this.stats = { scored: 0, unavailable: 0, lastFailureCode: null };
  }

  _unavailable(reason, ms) {
    this.stats.unavailable++;
    this.stats.lastFailureCode = reason;
    return { version: this.version, value: null, band: null, status: 'unavailable', reason, ms };
  }

  async score({ signal, checkoutId = null }) {
    const t0 = this.now();
    const ms = () => Math.round((this.now() - t0) * 100) / 100;
    let timer;
    try {
      const vector = toModelVector(signal, this.meta.featureIds);
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs + 5); timer.unref?.(); });
      const r = await Promise.race([Promise.resolve().then(() => this.backend.predict([vector], { checkoutIds: [checkoutId] })), late]);
      if (r === TIMEOUT) return this._unavailable('timeout', ms());
      if (!r?.ok) return this._unavailable(typeof r?.reason !== 'string' ? 'bad_output' : KNOWN_REASON.test(r.reason) ? r.reason : 'backend_error', ms());
      const p = r.probs?.[0];
      if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return this._unavailable('bad_output', ms());
      const value = scoreFromProbability(p);
      this.window.vectors.push(vector);
      this.window.scores.push(value);
      if (this.window.vectors.length > this.windowSize) { this.window.vectors.shift(); this.window.scores.shift(); }
      this.stats.scored++;
      const took = ms();
      this.latencies.push(took);
      if (this.latencies.length > 1000) this.latencies.shift();
      return { version: this.version, value, band: modelBandFor(value, this.meta.bands), status: 'ok', reason: null, ms: took };
    } catch (err) {
      return this._unavailable(code(err), ms());
    } finally {
      clearTimeout(timer);
    }
  }

  drift() { return { modelVersion: this.version, ...driftReport({ reference: this.meta.reference, featureIds: this.meta.featureIds, vectors: this.window.vectors, scores: this.window.scores }) }; }

  status() {
    return { version: this.version, backend: this.backend.kind ?? 'unknown', scored: this.stats.scored, unavailable: this.stats.unavailable, lastFailureCode: this.stats.lastFailureCode,
      latencyMs: percentiles(this.latencies), windowSamples: this.window.vectors.length, breaker: this.backend.status?.()?.state ?? null };
  }
}

/** The live scorer: Triton at TRITON_URL with the meta's tensor names; timeout PAYMENTS_MODEL_TIMEOUT_MS clamped 5-200. */
export function createTritonModelScorer({ env = process.env, meta, fetchImpl = globalThis.fetch }) {
  const url = String(env.TRITON_URL ?? '').trim();
  if (!url) throw Object.assign(new Error('triton_url_missing'), { code: 'triton_url_missing' });
  const n = Number(env.PAYMENTS_MODEL_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(n) && n > 0 ? Math.min(MODEL_TIMEOUT.max, Math.max(MODEL_TIMEOUT.min, Math.trunc(n))) : MODEL_TIMEOUT.default;
  const client = createInferenceClient({ baseUrl: url, model: meta.modelName, input: meta.input.name, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs, fetchImpl });
  return new ModelScorer({ meta, backend: tritonBackend(client), timeoutMs });
}
