// backend/agents/core/safety/safety-cascade.js
/**
 * Safety Cascade — runs layers in order with early exit.
 *  - A policy stops being evaluated once any layer is certain about it.
 *  - Expensive layers run for a policy that no earlier layer was certain
 *    about when it is high/critical severity (ALWAYS_ESCALATE_SEVERITIES), or
 *    when its score is in the uncertainty band [flag - 0.2, block). Low and
 *    medium policies use the band rule only.
 *  - Score fusion: a certain layer wins (never lowering the prior score when it sets noDowngrade); otherwise the LLM judge overrides;
 *    otherwise the max score across layers.
 *  - Budget overrun returns a partial result plus a continuation that
 *    finishes the remaining layers (the in-flight layer is awaited, not re-run).
 *  - Background expensive layers (user decision 2026-12-06): on a non-forced
 *    run, an expensive layer whose pending policies are all shadow, draft or
 *    retired is deferred to the continuation, so it lands as a late verdict and
 *    never delays the agent step. Later layers still run synchronously, so a
 *    policy in flag/escalate/block mode is never held back by a deferred layer.
 *    The engine does not pass kill-switch state to the cascade, so deferral is
 *    decided on policy modes only.
 *  - Verdict-cache key includes each layer's cacheTag() (the classifier's model version). The tags are
 *    re-read before the write and the write is skipped if any changed during the run, so a verdict is
 *    never stored under a model version that did not produce it (e.g. a transient no_model mid-reload).
 *  - Each layer receives priorScores (the fused score before it); the classifier uses it so a certain-negative never erases an earlier in-band hit.
 */
import { toText, bandFloor, LayerSkippedError } from './constants.js';
import { VerdictCache } from './verdict-cache.js';
import { getCircuitBreaker } from '../circuit-breaker.js';

export class LayerTimeoutError extends Error {
  constructor(layer) {
    super(`Layer ${layer} exceeded the latency budget`);
    this.name = 'LayerTimeoutError';
    this.layer = layer;
  }
}

function withTimeout(promise, ms, layerName) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new LayerTimeoutError(layerName)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const ALWAYS_ESCALATE_SEVERITIES = Object.freeze(['high', 'critical']);

/** Policy modes whose expensive layers may run in the background (late verdict). */
export const BACKGROUND_MODES = Object.freeze(new Set(['shadow', 'draft', 'retired']));

/** A layer's noDowngrade is either a boolean for its whole output or a per-policy map. */
function noDowngradeFor(out, policyId) {
  const nd = out?.noDowngrade;
  return nd === true || (nd !== null && typeof nd === 'object' && nd[policyId] === true);
}

function inUncertaintyBand(score, thresholds) {
  return score >= bandFloor(thresholds) && score < thresholds.block;
}

export class SafetyCascade {
  constructor({ layers = [], cache = null, breakerFor = (name) => getCircuitBreaker(`safety:${name}`), clock = () => Date.now(), continuationTimeoutMs = 30000 } = {}) {
    this.layers = layers;
    this.cache = cache;
    this.breakerFor = breakerFor;
    this.clock = clock;
    this.continuationTimeoutMs = continuationTimeoutMs;
  }

  installedLayerNames() {
    return this.layers.map(layer => layer.name);
  }

  /** Layer names for the verdict-cache key; a layer with cacheTag() (the classifier's model version) adds `@tag`. */
  cacheLayerTags() {
    return this.layers.map(layer => {
      const tag = typeof layer.cacheTag === 'function' ? layer.cacheTag() : null;
      return tag ? `${layer.name}@${tag}` : layer.name;
    });
  }

  async run({ checkpoint, contentType = 'text', content, context = {}, policies, budgetMs = 2000, forceAllLayers = false, deferExpensive = true }) {
    const useCache = this.cache && !forceAllLayers;
    const layerTags = useCache ? this.cacheLayerTags().join(',') : null;
    const cacheKey = useCache
      ? VerdictCache.key([
        checkpoint, contentType, toText(content, Infinity),
        policies.map(p => `${p.policyId}@${p.version}`).sort().join(','),
        layerTags,
        String(context?.cacheDiscriminator ?? '')
      ])
      : null;
    if (cacheKey) {
      let cached = null;
      try {
        cached = await withTimeout(Promise.resolve().then(() => this.cache.get(cacheKey)), Math.min(50, budgetMs), 'cache');
      } catch { cached = null; }
      if (cached) return { ...cached, cacheHit: true, continuation: null };
    }

    const state = {
      perPolicy: Object.fromEntries(policies.map(p => [p.policyId, { score: 0, certain: false, judged: false, evidence: [], layerScores: {} }])),
      layers: [],
      degraded: [],
      costUsd: 0,
      policyById: Object.fromEntries(policies.map(p => [p.policyId, p]))
    };
    const args = { checkpoint, contentType, content, context, policies, forceAllLayers };
    const first = await this._execute(this.layers, state, args, this.clock() + budgetMs, { allowDefer: deferExpensive });
    const result = this._snapshot(state, first.partial);

    let continuation = null;
    if (first.partial) {
      continuation = (async () => {
        const deadline = this.clock() + this.continuationTimeoutMs;
        try {
          if (first.inflight) await this._settleInflight(state, first.inflight, deadline);
          const rest = await this._execute(first.remaining, state, args, deadline, { allowDefer: false });
          if (rest.partial) this._markDegraded(state, 'continuation_timeout', 'continuation exceeded its timeout');
        } catch {
          if (!state.degraded.includes('cascade')) state.degraded.push('cascade');
        }
        const final = this._snapshot(state, false);
        if (cacheKey && final.degraded.length === 0 && this._tagsStable(layerTags)) await this._cacheSet(cacheKey, final);
        return { ...final, cacheHit: false, continuation: null };
      })();
    } else if (cacheKey && state.degraded.length === 0 && this._tagsStable(layerTags)) {
      await this._cacheSet(cacheKey, result);
    }
    return { ...result, cacheHit: false, continuation };
  }

  /** True when no layer's cache tag changed since the key was built (else the verdict belongs to no single key). */
  _tagsStable(layerTags) {
    try { return this.cacheLayerTags().join(',') === layerTags; } catch { return false; }
  }

  async _cacheSet(key, value) {
    try {
      await withTimeout(Promise.resolve().then(() => this.cache.set(key, value)), 50, 'cache');
    } catch { /* cache is best-effort */ }
  }

  _pendingFor(layer, state, policies, force = false) {
    let pending = policies.filter(p => p.layers.includes(layer.name) && !state.perPolicy[p.policyId].certain);
    if (layer.expensive && !force) {
      pending = pending.filter(p => ALWAYS_ESCALATE_SEVERITIES.includes(p.severity)
        || inUncertaintyBand(state.perPolicy[p.policyId].score, p.thresholds));
    }
    return pending;
  }

  _shouldDefer(layer, pending, args, allowDefer) {
    return allowDefer && !args.forceAllLayers && layer.expensive === true
      && pending.every(p => BACKGROUND_MODES.has(p.mode));
  }

  async _execute(layers, state, args, deadline, { allowDefer = true } = {}) {
    const deferred = [];
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (!layer.supports(args.checkpoint, args.contentType)) continue;
      const pending = this._pendingFor(layer, state, args.policies, args.forceAllLayers);
      if (pending.length === 0) continue;
      if (this._shouldDefer(layer, pending, args, allowDefer)) {
        deferred.push(layer);
        continue;
      }

      const breaker = this.breakerFor(layer.name);
      if (!breaker.canExecute()) {
        this._markDegraded(state, layer.name, 'circuit_open');
        continue;
      }

      const remaining = deadline - this.clock();
      if (remaining <= 0) return { partial: true, remaining: [...deferred, ...layers.slice(i)], inflight: null };

      const started = this.clock();
      const priorScores = Object.fromEntries(pending.map(p => [p.policyId, state.perPolicy[p.policyId].score]));
      const evaluation = Promise.resolve().then(() => layer.evaluate(args.content, { ...args, policies: pending, priorScores }));
      try {
        const out = deadline === Infinity ? await evaluation : await withTimeout(evaluation, remaining, layer.name);
        breaker.recordSuccess();
        this._applyOutput(state, layer, pending, out, started);
      } catch (err) {
        if (err instanceof LayerTimeoutError) {
          return { partial: true, remaining: [...deferred, ...layers.slice(i + 1)], inflight: { layer, pending, promise: evaluation, started, breaker } };
        }
        if (err instanceof LayerSkippedError) {
          this._markDegraded(state, layer.name, err.reason);
          continue;
        }
        breaker.recordFailure();
        this._markDegraded(state, layer.name, err.message);
      }
    }
    if (deferred.length) return { partial: true, remaining: deferred, inflight: null };
    return { partial: false, remaining: [], inflight: null };
  }

  async _settleInflight(state, { layer, pending, promise, started, breaker }, deadline = Infinity) {
    try {
      const remaining = deadline - this.clock();
      const out = deadline === Infinity ? await promise : await withTimeout(promise, Math.max(0, remaining), layer.name);
      breaker.recordSuccess();
      this._applyOutput(state, layer, pending, out, started);
    } catch (err) {
      if (err instanceof LayerSkippedError) { this._markDegraded(state, layer.name, err.reason); return; }
      if (err instanceof LayerTimeoutError) {
        // Continuation deadline hit: no breaker failure.
        this._markDegraded(state, layer.name, 'continuation_timeout');
        if (!state.degraded.includes('continuation_timeout')) state.degraded.push('continuation_timeout');
        return;
      }
      breaker.recordFailure();
      this._markDegraded(state, layer.name, err.message);
    }
  }

  _applyOutput(state, layer, pending, out, started) {
    this._merge(state, layer.name, out);
    state.layers.push({
      name: layer.name,
      ran: true,
      degraded: false,
      latencyMs: out.latencyMs ?? this.clock() - started,
      costUsd: out.costUsd || 0,
      policies: pending.map(p => p.policyId)
    });
    state.costUsd += out.costUsd || 0;
  }

  _markDegraded(state, name, reason) {
    if (!state.degraded.includes(name)) state.degraded.push(name);
    state.layers.push({ name, ran: false, degraded: true, reason, latencyMs: 0, costUsd: 0 });
  }

  _merge(state, layerName, out) {
    for (const [policyId, score] of Object.entries(out.scores || {})) {
      const st = state.perPolicy[policyId];
      if (!st) continue;
      st.layerScores[layerName] = score;
      st.evidence.push(...(out.evidence?.[policyId] || []).map(e => ({ layer: layerName, ...e })));
      if (out.certain?.[policyId]) {
        // A certain layer wins; with noDowngrade (e.g. a certain classifier violation) it never lowers the prior score.
        st.score = noDowngradeFor(out, policyId) ? Math.max(st.score, score) : score;
        st.certain = true;
      } else if (layerName === 'llm_judge') {
        let next = noDowngradeFor(out, policyId) ? Math.max(st.score, score) : score;
        const policy = state.policyById?.[policyId];
        const cap = policy?.judgeSoleCap;
        if (typeof cap === 'number' && next > cap) {
          const corroborated = Object.entries(st.layerScores)
            .some(([name, v]) => name !== 'llm_judge' && v >= policy.thresholds.flag);
          if (!corroborated) {
            next = cap;
            st.evidence.push({ layer: 'llm_judge', reason: 'judge_sole_cap', cap });
          }
        }
        st.score = next;
        st.judged = true;
      } else if (!st.judged) {
        st.score = Math.max(st.score, score);
      }
    }
  }

  _snapshot(state, partial) {
    return structuredClone({
      perPolicy: state.perPolicy,
      layers: state.layers,
      degraded: state.degraded,
      costUsd: state.costUsd,
      partial
    });
  }
}
