// backend/agents/core/safety/layers/classifier-layer.js
/**
 * Constitutional classifier layer (spec §5.2 layer 2, §5.3): a multi-label ModernBERT model served by the
 * native safety-lab service. Early exit:
 *  - prob >= 0.95 is a certain violation;
 *  - prob <= 0.02 is a certain negative, unless an earlier layer already put the policy at or above its
 *    uncertainty-band floor (flag - 0.2): then it is an ordinary score and later layers still run, so a
 *    classifier negative never erases a rules hit. Below the floor it is certain and fuses as max(probability,
 *    prior) (noDowngrade), so a sub-band rules score is kept, not replaced by the probability.
 * Every per-layer score is the model's raw probability (it is what the verdict records for this layer). A certain
 * violation also sets noDowngrade[policyId], so the cascade fuses it as max(probability, prior fused score) and
 * never lowers an earlier higher score. Being certain, it also skips the expensive layers (LLM judge) for that
 * policy, including high/critical ones that otherwise always escalate. No pack sets block above 0.95, so a
 * certain violation is never inside the uncertainty band [flag - 0.2, block).
 * Certainty only on fully-seen content (ruling FI1): when the layer clipped the content to its head+tail
 * (> maxChars) or the lab reports `truncated` (the tokenized input exceeded the model's max length), the score is
 * returned as a signal but neither direction is certain (evidence carries truncated: true).
 * Per-label early-exit allowlist (ruling FI2): each /classify response carries `earlyExit` {label: {positive,
 * negative}} from the served model card. A certain violation needs positive === true and a certain benign needs
 * negative === true for that label; otherwise the score is a signal only (evidence earlyExit: 'not_allowed').
 * A response without an allowlist grants no certainty (fail closed).
 * A policy the model has no label for is a no-op.
 * No active model (lab code no_model) disables the layer (spec §5.2 "missing local models → layer disabled"):
 * empty scores, not degraded, no certainty, and a rate-limited warning. A refused load (admission_refused)
 * and a rejected input (invalid_input: the lab answered) are deliberate skips (LayerSkippedError: degraded,
 * not a breaker failure); any other error (outage, timeout, invalid_response, model_unavailable, http_*) is
 * rethrown (breaker failure + degraded).
 *
 * Cache tag: cacheTag() is the active modelId (+ the early-exit allowlist fingerprint) and goes into the verdict-cache
 * key. Seed it at startup (constructor `modelId`/`earlyExitFingerprint`, from /health); otherwise it is learnt from the first served
 * response. It lags a promotion: the cascade computes the key before calling the lab, so until a response
 * from the new version updates the tag (or it is re-seeded), verdicts cached under the old version can still
 * be served for content seen before the promotion. A tag that changes during a run (a transient no_model,
 * a reload swap) makes the cascade skip that run's cache write, so no verdict is stored under the wrong tag.
 */
import { createHash } from 'crypto';
import { toText, headTail, bandFloor, LayerSkippedError } from '../constants.js';
import { isNoModel } from './safety-lab-client.js';

export const CLASSIFIER_CERTAIN_HIGH = 0.95;
export const CLASSIFIER_CERTAIN_LOW = 0.02;
export const CLASSIFIER_MAX_CHARS = 4000;
/** The lab answered but the layer cannot score this input: degraded, never a breaker failure. */
const SKIP_CODES = new Set(['admission_refused', 'invalid_input']);
const NO_MODEL_WARN_INTERVAL_MS = 10 * 60 * 1000;
const round = (x) => Math.round(x * 1e4) / 1e4;

/** Exactly what the classifier sees, in training (Task 10), golden scoring (Task 11) and serving. */
export function classifierInputText(content, { maxChars = CLASSIFIER_MAX_CHARS } = {}) {
  return headTail(toText(content, Infinity), maxChars);
}

/** sha256 (first 16 hex) of a constitution; each trained model stores one per label so drift is visible. */
export function constitutionHash(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

/** Policies routed to the classifier whose constitution changed since training, or that the model lacks. */
export function classifierStaleness(classifier, policies = []) {
  const routed = policies.filter(p => Array.isArray(p.layers) && p.layers.includes('classifier'));
  if (!classifier) return { changed: [], untrained: routed.map(p => p.policyId).sort() };
  const labels = new Set(classifier.labels || []);
  const hashes = classifier.constitutionHashes || {};
  const changed = [];
  const untrained = [];
  for (const p of routed) {
    if (!labels.has(p.policyId)) untrained.push(p.policyId);
    else if (hashes[p.policyId] !== constitutionHash(p.constitution)) changed.push(p.policyId);
  }
  return { changed: changed.sort(), untrained: untrained.sort() };
}

const empty = () => ({ scores: {}, certain: {}, evidence: {}, latencyMs: 0, costUsd: 0 });

export class ClassifierLayer {
  constructor({
    client,
    certainHigh = CLASSIFIER_CERTAIN_HIGH,
    certainLow = CLASSIFIER_CERTAIN_LOW,
    maxChars = CLASSIFIER_MAX_CHARS,
    modelId = null,
    modelVersion = null,
    earlyExitFingerprint = null,
    warn = (msg) => console.warn(msg),
    clock = () => Date.now(),
    noModelWarnIntervalMs = NO_MODEL_WARN_INTERVAL_MS
  }) {
    this.name = 'classifier';
    this.expensive = false;
    this.client = client;
    this.certainHigh = certainHigh;
    this.certainLow = certainLow;
    this.maxChars = maxChars;
    this.warn = warn;
    this.clock = clock;
    this.noModelWarnIntervalMs = noModelWarnIntervalMs;
    this._lastNoModelWarnAt = null;
    this.modelId = null;
    this.modelVersion = null;
    this.earlyExitFingerprint = null;
    this.seedModelId(modelId);
    this.seedVersion(modelVersion);
    this.seedEarlyExit(earlyExitFingerprint);
  }

  supports(_checkpoint, contentType) {
    return contentType === 'text' || contentType === 'json';
  }

  /** Sets the cache tag before the first call (bootstrap seeds it from safety-lab /health classifier.modelId). */
  seedModelId(modelId) {
    this.modelId = modelId === null || modelId === undefined || modelId === '' ? null : String(modelId);
  }

  /** The served version, recorded in evidence as provenance (minute resolution, so never the cache tag). */
  seedVersion(version) {
    this.modelVersion = version === null || version === undefined || version === '' ? null : String(version);
  }

  /** Seeds the served early-exit allowlist fingerprint (from /health classifier.earlyExit.fingerprint). */
  seedEarlyExit(fingerprint) {
    this.earlyExitFingerprint = fingerprint === null || fingerprint === undefined || fingerprint === '' ? null : String(fingerprint);
  }

  /** Verdict-cache discriminator: a promoted model (its unique modelId; two versions trained in the same minute share
   *  a version string), or a new early-exit allowlist for it (FI2 backfill), invalidates cached verdicts (see header
   *  for the lag). */
  cacheTag() {
    if (this.modelId === null) return null;
    return this.earlyExitFingerprint ? `${this.modelId}+ee:${this.earlyExitFingerprint}` : this.modelId;
  }

  /** Startup already warned that no model is active (bootstrap): the first per-request warning waits one interval. */
  markNoModelWarned() {
    this._lastNoModelWarnAt = this.clock();
  }

  _warnNoModel(err) {
    const now = this.clock();
    if (this._lastNoModelWarnAt !== null && now - this._lastNoModelWarnAt < this.noModelWarnIntervalMs) return;
    this._lastNoModelWarnAt = now;
    this.warn(`[safety] classifier layer disabled: safety-lab has no active classifier model (${err?.message ?? 'no_model'})`);
  }

  async evaluate(content, { policies, priorScores = {} }) {
    const started = performance.now();
    const full = toText(content, Infinity);
    const clipped = full.length > this.maxChars;
    const text = headTail(full, this.maxChars);
    if (!text.trim() || !policies?.length) return empty();

    let res;
    try {
      res = await this.client.classify({ text, labels: policies.map(p => p.policyId) });
    } catch (err) {
      if (isNoModel(err)) {
        // Layer disabled, not degraded: no model is active, so nothing is cached under a stale version.
        this.modelId = null;
        this.modelVersion = null;
        this.earlyExitFingerprint = null;
        this._warnNoModel(err);
        return empty();
      }
      if (SKIP_CODES.has(err?.code)) throw new LayerSkippedError('classifier', err.code);
      throw err;
    }
    if (res?.modelId) {
      this.seedModelId(res.modelId);
      this.seedEarlyExit(res.earlyExitFingerprint);
    }
    if (res?.modelVersion) this.modelVersion = String(res.modelVersion);
    // FI1: certainty only on fully-seen content. Clipped here (head+tail) or truncated by the lab's tokenizer, the
    // model did not read everything, so its score is a signal only and the later layers (judge in the band) run.
    const truncated = clipped || res?.truncated === true;

    const scores = {};
    const certain = {};
    const evidence = {};
    const noDowngrade = {};
    for (const p of policies) {
      const prob = res?.scores?.[p.policyId];
      if (typeof prob !== 'number' || !Number.isFinite(prob)) continue; // label unknown to the model: no-op
      const v = Math.min(1, Math.max(0, prob));
      const prior = Number(priorScores[p.policyId]) || 0;
      // FI2: a direction is certain only where the served model card's allowlist allows it for this label.
      const allow = res?.earlyExit?.[p.policyId];
      const wouldHigh = !truncated && v >= this.certainHigh;
      const wouldLow = !truncated && !wouldHigh && v <= this.certainLow && prior < bandFloor(p.thresholds);
      const high = wouldHigh && allow?.positive === true;
      const low = wouldLow && allow?.negative === true;
      scores[p.policyId] = v;
      certain[p.policyId] = high || low;
      // Both certain directions fuse as max(probability, prior): a certain negative never lowers a sub-band prior
      // (e.g. a rules 0.25 stays 0.25), and a certain violation never lowers a higher earlier score.
      if (high || low) noDowngrade[p.policyId] = true;
      evidence[p.policyId] = [{
        reason: high ? 'classifier_certain_violation' : low ? 'classifier_certain_benign' : 'classifier',
        probability: round(v),
        modelId: this.modelId,
        modelVersion: this.modelVersion,
        ...(truncated ? { truncated: true } : {}),
        ...((wouldHigh && !high) || (wouldLow && !low) ? { earlyExit: 'not_allowed' } : {})
      }];
    }
    return { scores, certain, evidence, noDowngrade, latencyMs: performance.now() - started, costUsd: 0 };
  }
}
