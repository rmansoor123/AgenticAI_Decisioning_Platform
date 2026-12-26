// backend/agents/core/safety/model-aware-cascade.js
/**
 * The cascade of the platform, for layers whose model can change while it runs (OpenAI <-> local model). safety-cascade.js itself is
 * pinned by the KYA held-out report and stays as it is.
 *  - the stored layer entry names the model that answered (`model` of the layer's output);
 *  - a layer that could judge only a part (`unavailable`: a reason) counts as degraded, so the gap is seen and nothing is cached;
 *  - a verdict is cached only if the model named in the key is the one that answered;
 *  - layers that finish in the background get more time while the local model answers;
 *  - a result that did not wait for every layer names, for each policy, the layers that decision still needed (`unfinished`), so a
 *    fail-closed policy is not passed by a judge that is late. Layers put off because only shadow policies wanted them do not count;
 *  - each layer learns whether somebody waits for its answer (`priorityFor`), for the line in front of the local model.
 */
import { BACKGROUND_MODES, SafetyCascade } from './safety-cascade.js';

export const LOCAL_CONTINUATION_TIMEOUT_MS = 300000;

export class ModelAwareCascade extends SafetyCascade {
  constructor({ answersLocally = () => false, ...options } = {}) {
    super(options);
    this.answersLocally = answersLocally;
  }

  get continuationTimeoutMs() { return this.answersLocally() ? Math.max(this._continuationMs, LOCAL_CONTINUATION_TIMEOUT_MS) : this._continuationMs; }
  set continuationTimeoutMs(ms) { this._continuationMs = ms; }

  async _execute(layers, state, args, deadline, options) {
    const putOff = new Set();
    const own = { ...args, putOff, priorityFor: (policies) => (state.answered || policies.every(p => BACKGROUND_MODES.has(p.mode)) ? 'background' : 'waited') };
    const out = await super._execute(layers, state, own, deadline, options);
    if (out.partial && !state.answered) {
      const unfinished = {};
      const add = (layer, policies) => {
        for (const p of policies) if (!BACKGROUND_MODES.has(p.mode)) (unfinished[p.policyId] ??= []).push(layer.name);
      };
      if (out.inflight) add(out.inflight.layer, out.inflight.pending);
      for (const layer of out.remaining) {
        if (putOff.has(layer) || !layer.supports(args.checkpoint, args.contentType) || layer.needed?.(args) === false) continue;
        add(layer, this._pendingFor(layer, state, args.policies, args.forceAllLayers));
      }
      state.unfinished = unfinished;
    }
    return out;
  }

  _shouldDefer(layer, pending, args, allowDefer) {
    const defer = super._shouldDefer(layer, pending, args, allowDefer);
    if (defer) args.putOff?.add(layer);
    return defer;
  }

  /** The first snapshot is the answer; what runs after it is late. */
  _snapshot(state, partial) {
    const first = !state.answered;
    state.answered = true;
    const result = super._snapshot(state, partial);
    if (first && partial && Object.keys(state.unfinished ?? {}).length) result.unfinished = state.unfinished;
    return result;
  }

  _applyOutput(state, layer, pending, out, started) {
    super._applyOutput(state, layer, pending, out, started);
    const entry = state.layers.at(-1);
    if (out.model) entry.model = out.model;
    if (out.uncalibrated) entry.uncalibrated = true;
    if (out.unavailable) {
      Object.assign(entry, { degraded: true, reason: out.unavailable });
      if (!state.degraded.includes(layer.name)) state.degraded.push(layer.name);
    }
  }

  async _cacheSet(key, value) {
    const tags = new Map(this.layers.map(l => [l.name, typeof l.cacheTag === 'function' ? l.cacheTag() : null]));
    if (value.layers.some(l => l.model && l.model !== tags.get(l.name))) return;
    await super._cacheSet(key, value);
  }
}
