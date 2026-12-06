// backend/agents/core/safety/safety-cascade.js
/**
 * Safety Cascade — runs layers in order with early exit.
 *  - A policy stops being evaluated once any layer is certain about it.
 *  - Expensive layers run only for policies in the uncertainty band
 *    [flag - 0.2, block).
 *  - Score fusion: a certain layer wins; otherwise the LLM judge overrides;
 *    otherwise the max score across layers.
 *  - Budget overrun returns a partial result plus a continuation that
 *    finishes the remaining layers (the in-flight layer is awaited, not re-run).
 */
import { toText } from './constants.js';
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

function inUncertaintyBand(score, thresholds) {
  return score >= Math.max(0, thresholds.flag - 0.2) && score < thresholds.block;
}

export class SafetyCascade {
  constructor({ layers = [], cache = null, breakerFor = (name) => getCircuitBreaker(`safety:${name}`), clock = () => Date.now() } = {}) {
    this.layers = layers;
    this.cache = cache;
    this.breakerFor = breakerFor;
    this.clock = clock;
  }

  installedLayerNames() {
    return this.layers.map(layer => layer.name);
  }

  async run({ checkpoint, contentType = 'text', content, context = {}, policies, budgetMs = 2000 }) {
    const cacheKey = this.cache
      ? VerdictCache.key([checkpoint, contentType, toText(content, Infinity), policies.map(p => `${p.policyId}@${p.version}`).sort().join(','), this.installedLayerNames().join(',')])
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
      costUsd: 0
    };
    const args = { checkpoint, contentType, content, context, policies };
    const first = await this._execute(this.layers, state, args, this.clock() + budgetMs);
    const result = this._snapshot(state, first.partial);

    let continuation = null;
    if (first.partial) {
      continuation = (async () => {
        try {
          if (first.inflight) await this._settleInflight(state, first.inflight);
          await this._execute(first.remaining, state, args, Infinity);
        } catch (err) {
          if (!state.degraded.includes('cascade')) state.degraded.push('cascade');
        }
        return { ...this._snapshot(state, false), cacheHit: false, continuation: null };
      })();
    } else if (cacheKey && state.degraded.length === 0) {
      await this.cache.set(cacheKey, result);
    }
    return { ...result, cacheHit: false, continuation };
  }

  _pendingFor(layer, state, policies) {
    let pending = policies.filter(p => p.layers.includes(layer.name) && !state.perPolicy[p.policyId].certain);
    if (layer.expensive) pending = pending.filter(p => inUncertaintyBand(state.perPolicy[p.policyId].score, p.thresholds));
    return pending;
  }

  async _execute(layers, state, args, deadline) {
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (!layer.supports(args.checkpoint, args.contentType)) continue;
      const pending = this._pendingFor(layer, state, args.policies);
      if (pending.length === 0) continue;

      const breaker = this.breakerFor(layer.name);
      if (!breaker.canExecute()) {
        this._markDegraded(state, layer.name, 'circuit_open');
        continue;
      }

      const remaining = deadline - this.clock();
      if (remaining <= 0) return { partial: true, remaining: layers.slice(i), inflight: null };

      const started = this.clock();
      const evaluation = Promise.resolve().then(() => layer.evaluate(args.content, { ...args, policies: pending }));
      try {
        const out = deadline === Infinity ? await evaluation : await withTimeout(evaluation, remaining, layer.name);
        breaker.recordSuccess();
        this._applyOutput(state, layer, pending, out, started);
      } catch (err) {
        if (err instanceof LayerTimeoutError) {
          return { partial: true, remaining: layers.slice(i + 1), inflight: { layer, pending, promise: evaluation, started, breaker } };
        }
        breaker.recordFailure();
        this._markDegraded(state, layer.name, err.message);
      }
    }
    return { partial: false, remaining: [], inflight: null };
  }

  async _settleInflight(state, { layer, pending, promise, started, breaker }) {
    try {
      const out = await promise;
      breaker.recordSuccess();
      this._applyOutput(state, layer, pending, out, started);
    } catch (err) {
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
        st.score = score;
        st.certain = true;
      } else if (layerName === 'llm_judge') {
        st.score = score;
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
