// backend/services/ato/model/model-scorer.js
/**
 * ato-risk-v1 scoring for one event (plan ATO-4 rulings 10, 12, 17). Never throws: any failure is status 'unavailable'
 * with a code, and the deterministic path decides (fail-open). Backends: Triton (live, through the core inference client)
 * or a lookup of precomputed probabilities by event id (the offline benchmark: ONNX scored in process). Keeps the last
 * `windowSize` vectors and scores in memory for PSI drift (no ids; a restart resets the window).
 * Note (preflight B-m2): Triton serves FP32 probabilities, so at an exact .5 score boundary (e.g. 0.005) the served score can
 * round one point lower than the float64 value the bands were derived from; negligible, documented here and in the report.
 */
import { toModelVector } from '../../../agents/core/account-security/model-vector.js';
import { driftReport } from '../../../agents/core/account-security/drift.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { errorCode } from '../constants.js';

export const MODEL_STATUSES = Object.freeze(['ok', 'unavailable', 'skipped']);
export const scoreFromProbability = (p) => Math.min(100, Math.max(0, Math.floor(p * 100 + 0.5)));
export const modelBandFor = (score, bands) => (score >= bands.highFrom ? 'high' : score >= bands.greyFrom ? 'grey' : 'low');

export function tritonBackend(client) {
  return { kind: 'triton', predict: (vectors) => client.infer(vectors), ready: () => client.ready(), status: () => client.status() };
}
export function lookupBackend(probByEventId) {
  return { kind: 'lookup', predict: async (_vectors, { eventIds = [] } = {}) => {
    const probs = eventIds.map(id => probByEventId.get(id));
    return probs.every(p => typeof p === 'number' && Number.isFinite(p)) ? { ok: true, probs } : { ok: false, reason: 'not_scored' };
  } };
}

const TIMEOUT = Symbol('timeout');

export class ModelScorer {
  constructor({ meta, backend, timeoutMs = 25, windowSize = 5000, now = () => performance.now() }) {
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

  async score({ signal, eventId = null }) {
    const t0 = this.now();
    const ms = () => Math.round((this.now() - t0) * 100) / 100;
    let timer;
    try {
      const vector = toModelVector(signal, this.meta.featureIds);
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs + 5); timer.unref?.(); });
      const r = await Promise.race([Promise.resolve().then(() => this.backend.predict([vector], { eventIds: [eventId] })), late]);
      if (r === TIMEOUT) return this._unavailable('timeout', ms());
      if (!r?.ok) return this._unavailable(typeof r?.reason === 'string' ? r.reason.slice(0, 40) : 'bad_output', ms());
      const p = r.probs?.[0];
      if (typeof p !== 'number' || !Number.isFinite(p)) return this._unavailable('bad_output', ms());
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
      return this._unavailable(errorCode(err) === 'Error' ? 'error' : errorCode(err).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40), ms());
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
