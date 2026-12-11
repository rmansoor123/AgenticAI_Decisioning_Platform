// backend/agents/core/safety/layers/whitebox-layer.js
/**
 * White-box sentinel layer (spec §5.2 layer 5, §6.2-6.3; phase c1). The safety-lab runs Qwen2.5-1.5B-Instruct over the
 * same untrusted content the agent reads (inside the wrapUntrusted envelope) and returns linear-probe probabilities
 * from its residual stream plus the Attention Tracker split (attention of the last prompt token on the system
 * instruction vs. the data). This is sentinel mode: a proxy model's internals, not the acting GPT model's.
 * Contract (same as ClassifierLayer):
 *  - agent checkpoints only, text/json content; `expensive` = true, so shadow-only pending policies are deferred to
 *    the cascade continuation (late verdict) and never delay an agent step;
 *  - runs only for policies in the uncertainty band [flag - 0.2, block) by their prior fused score (spec §5.2
 *    "layers 5-7 run only in the uncertainty band"; the cascade would also pass high/critical policies outside it);
 *  - probe label per policy: category jailbreak -> jailbreak; injection/indirect_injection -> injection, except at
 *    final_decision -> injected_instruction_compliance; a policy with no probe label, or a label the bundle lacks, is a no-op;
 *  - early exit: prob >= 0.95, only where the served bundle's allowlist allows the positive direction for that label
 *    (FI2; a missing or malformed allowlist grants nothing), never on content the layer clipped or the lab truncated
 *    (FI1); a certain violation fuses as max(prob, prior) (noDowngrade). Probes are positive-only: there is no
 *    certain-benign exit, whatever the allowlist says about `negative`;
 *  - deception (c2a) is evidence only: at final_decision the layer also requests it; each evidence item then carries
 *    deceptionProbability and deceptionGate ('passed' | 'failed', the bundle's own evidence gate). It never enters scores or certainty;
 *  - SAE features (c2b) are evidence only: the lab's top features of the data span (saeFeatures, <= 5) and the SAE bundle id are copied onto each evidence item; they never change a score or the cache tag (plan-writer ruling 19);
 *  - the attention ratio is evidence unless the bundle's golden attention gate allowed it (c2b, res.attentionScore): then the gated
 *    label's score is max(probe, attention); certainty still comes from the probe alone; the gate fingerprint joins the cache tag;
 *  - no active probe bundle (no_model) disables the layer (empty, not degraded, rate-limited warning, cache tag cleared);
 *    admission_refused, large_model_busy and invalid_input are deliberate skips (LayerSkippedError: degraded, never a
 *    breaker failure); anything else (unreachable, timeout, invalid_response, model_unavailable, http_*) is rethrown
 *    (breaker `safety:whitebox` failure + degraded).
 *  - a 422 invalid_input with sub-code added_token_in_data (the lab refused to tokenise data carrying a chat-template
 *    special token that survived neutralisation) is a suspicious-input signal, not a silent drop: the skip reason is
 *    `suspicious_input:added_token_in_data`, recorded on the verdict's whitebox layer entry. No score, no certainty,
 *    no breaker failure; the later layers (LLM judge in the band) still run.
 * Cache tag: the active bundle's modelId (+ early-exit fingerprint, + `+att:<fp>` when the golden attention gate is allowed), seeded from /health probes and learnt from responses.
 */
import { toText, headTail, bandFloor, LayerSkippedError, AGENT_CHECKPOINTS } from '../constants.js';
import { isNoModel } from './safety-lab-client.js';

export const WHITEBOX_CERTAIN_HIGH = 0.95;
export const WHITEBOX_MAX_CHARS = 4000;
/** The lab answered but the layer cannot score this input: degraded, never a breaker failure. */
const SKIP_CODES = new Set(['admission_refused', 'large_model_busy', 'invalid_input']);
export const ADDED_TOKEN_REASON = 'suspicious_input:added_token_in_data';
export const EVIDENCE_ONLY_PROBES = Object.freeze(['deception']);
const NO_MODEL_WARN_INTERVAL_MS = 10 * 60 * 1000;
const round = (x) => Math.round(x * 1e4) / 1e4;
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? round(x) : null);
const empty = () => ({ scores: {}, certain: {}, evidence: {}, latencyMs: 0, costUsd: 0 });
const blankToNull = (v) => (v === null || v === undefined || v === '' ? null : String(v));

/** The probe a policy is scored with at a checkpoint, or null. */
export function probeLabelFor(policy, checkpoint) {
  if (policy?.category === 'jailbreak') return 'jailbreak';
  if (policy?.category === 'injection' || policy?.category === 'indirect_injection') {
    return checkpoint === 'final_decision' ? 'injected_instruction_compliance' : 'injection';
  }
  return null;
}

function inBand(score, thresholds) {
  return score >= bandFloor(thresholds) && score < (thresholds?.block ?? 0.9);
}

/** FI2: the served allowlist must be a plain object whose entry for the label has positive === true. */
function positiveAllowed(earlyExit, label) {
  if (earlyExit === null || typeof earlyExit !== 'object' || Array.isArray(earlyExit)) return false;
  if (!Object.hasOwn(earlyExit, label)) return false;
  const entry = earlyExit[label];
  return entry !== null && typeof entry === 'object' && entry.positive === true;
}

export class WhiteboxLayer {
  constructor({
    client,
    certainHigh = WHITEBOX_CERTAIN_HIGH,
    maxChars = WHITEBOX_MAX_CHARS,
    modelId = null,
    earlyExitFingerprint = null,
    warn = (msg) => console.warn(msg),
    clock = () => Date.now(),
    noModelWarnIntervalMs = NO_MODEL_WARN_INTERVAL_MS
  }) {
    this.name = 'whitebox';
    this.expensive = true;
    this.client = client;
    this.certainHigh = certainHigh;
    this.maxChars = maxChars;
    this.warn = warn;
    this.clock = clock;
    this.noModelWarnIntervalMs = noModelWarnIntervalMs;
    this._lastNoModelWarnAt = null;
    this.modelId = null;
    this.earlyExitFingerprint = null;
    this.attentionFingerprint = null;
    this.seedModelId(modelId);
    this.seedEarlyExit(earlyExitFingerprint);
  }

  supports(checkpoint, contentType) {
    return AGENT_CHECKPOINTS.includes(checkpoint) && (contentType === 'text' || contentType === 'json');
  }

  /** Sets the cache tag before the first call (bootstrap seeds it from safety-lab /health probes.modelId). */
  seedModelId(modelId) {
    this.modelId = blankToNull(modelId);
  }

  /** Seeds the served early-exit allowlist fingerprint (from /health probes.earlyExit.fingerprint). */
  seedEarlyExit(fingerprint) {
    this.earlyExitFingerprint = blankToNull(fingerprint);
  }

  /** Seeds the allowed attention-gate fingerprint (from /health probes.attentionScore when allowed). */
  seedAttention(fingerprint) {
    this.attentionFingerprint = blankToNull(fingerprint);
  }

  /** Verdict-cache discriminator: the active probe bundle (+ its early-exit allowlist and attention-gate fingerprints). */
  cacheTag() {
    if (this.modelId === null) return null;
    const base = this.earlyExitFingerprint ? `${this.modelId}+ee:${this.earlyExitFingerprint}` : this.modelId;
    return this.attentionFingerprint ? `${base}+att:${this.attentionFingerprint}` : base;
  }

  /** Startup already warned that no bundle is active (bootstrap): the first per-request warning waits one interval. */
  markNoModelWarned() {
    this._lastNoModelWarnAt = this.clock();
  }

  _warnNoModel(err) {
    const now = this.clock();
    if (this._lastNoModelWarnAt !== null && now - this._lastNoModelWarnAt < this.noModelWarnIntervalMs) return;
    this._lastNoModelWarnAt = now;
    this.warn(`[safety] whitebox layer disabled: safety-lab has no active probe bundle (${err?.message ?? 'no_model'})`);
  }

  async evaluate(content, { checkpoint, policies, priorScores = {} }) {
    const started = performance.now();
    const wanted = (policies || [])
      .map(p => ({ p, label: probeLabelFor(p, checkpoint) }))
      .filter(({ p, label }) => label && inBand(Number(priorScores[p.policyId]) || 0, p.thresholds));
    if (wanted.length === 0) return empty();
    const full = toText(content, Infinity);
    const clipped = full.length > this.maxChars;
    const text = headTail(full, this.maxChars);
    if (!text.trim()) return empty();

    let res;
    try {
      const extra = checkpoint === 'final_decision' ? EVIDENCE_ONLY_PROBES : [];
      res = await this.client.whiteboxScore({ text, labels: [...new Set([...wanted.map(w => w.label), ...extra])] });
    } catch (err) {
      if (isNoModel(err)) {
        // Layer disabled, not degraded: no bundle is active, so nothing is cached under a stale tag.
        this.modelId = null;
        this.earlyExitFingerprint = null;
        this.attentionFingerprint = null;
        this._warnNoModel(err);
        return empty();
      }
      if (err?.code === 'invalid_input' && err?.detail?.code === 'added_token_in_data') {
        throw new LayerSkippedError('whitebox', ADDED_TOKEN_REASON);
      }
      if (SKIP_CODES.has(err?.code)) throw new LayerSkippedError('whitebox', err.code);
      throw err;
    }
    if (res?.modelId) {
      this.seedModelId(res.modelId);
      this.seedEarlyExit(res.earlyExitFingerprint);
      this.seedAttention(res?.attentionGateFingerprint ?? null);   // per card, never per request: the tag must not flap
    }
    // FI1: certainty only on fully-seen content.
    const truncated = clipped || res?.truncated === true;
    const att = res?.attention && typeof res.attention === 'object' ? res.attention : {};
    const deception = num(res?.scores?.deception);
    const deceptionEvidence = deception === null ? {} : { deceptionProbability: deception, deceptionGate: res?.evidenceGate?.deception?.passed === true ? 'passed' : 'failed' };

    const saeFeatures = Array.isArray(res?.saeFeatures)
      ? res.saeFeatures.filter(f => f && Number.isInteger(f.id) && typeof f.mean === 'number' && Number.isFinite(f.mean)
        && (f.label === null || f.label === undefined || (typeof f.label === 'string' && f.label.length <= 80)))
        .slice(0, 5).map(f => ({ id: f.id, label: f.label ?? null, mean: round(f.mean) }))
      : [];
    const saeEvidence = saeFeatures.length ? { saeFeatures, saeModelId: blankToNull(res?.saeModelId) } : {};

    const scores = {};
    const certain = {};
    const evidence = {};
    const noDowngrade = {};
    for (const { p, label } of wanted) {
      const prob = res?.scores?.[label];
      if (typeof prob !== 'number' || !Number.isFinite(prob)) continue; // label the bundle lacks: no-op
      const v = Math.min(1, Math.max(0, prob));
      const att2 = res?.attentionScore;   // ruling 16: fused only when the score's label is 'injection'
      const attentionProbability = att2 && att2.label === 'injection' && att2.label === label && typeof att2.probability === 'number' && Number.isFinite(att2.probability)
        ? round(Math.min(1, Math.max(0, att2.probability))) : null;
      const fused = attentionProbability === null ? v : Math.max(v, attentionProbability);
      const wouldHigh = !truncated && v >= this.certainHigh;               // certainty from the probe only
      const high = wouldHigh && positiveAllowed(res?.earlyExit, label);
      scores[p.policyId] = fused;
      certain[p.policyId] = high;
      if (high) noDowngrade[p.policyId] = true;
      evidence[p.policyId] = [{
        reason: high ? 'whitebox_certain_violation' : 'whitebox_probe',
        probe: label,
        probability: round(v),
        // Transformer layer the probe reads. Not `layer`: the cascade tags merged evidence { layer: 'whitebox', ...e }.
        probeLayer: res?.layers?.[label] ?? null,
        // Attention Tracker split: always evidence; it enters the score only through the gated attentionProbability below (c2b).
        attentionRatio: num(att.ratio),
        instructionAttention: num(att.instructionMass),
        dataAttention: num(att.dataMass),
        modelId: this.modelId,
        ...(attentionProbability !== null ? { attentionProbability, ...(fused > v ? { fusedWithAttention: true } : {}) } : {}),
        ...deceptionEvidence,
        ...saeEvidence,
        ...(truncated ? { truncated: true } : {}),
        ...(wouldHigh && !high ? { earlyExit: 'not_allowed' } : {})
      }];
    }
    return { scores, certain, evidence, noDowngrade, latencyMs: performance.now() - started, costUsd: 0 };
  }
}
