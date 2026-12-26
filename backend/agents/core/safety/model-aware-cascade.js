// backend/agents/core/safety/model-aware-cascade.js
/**
 * The cascade of the platform, for layers whose model can change while it runs (OpenAI <-> local model). safety-cascade.js itself is
 * pinned by the KYA held-out report and stays as it is.
 *  - the stored layer entry names the model that answered (`model` of the layer's output);
 *  - a layer that could judge only a part (`unavailable`: a reason) counts as degraded, so the gap is seen and nothing is cached;
 *  - a verdict is cached only if the model named in the key is the one that answered;
 *  - layers that finish in the background get more time while the local model answers.
 */
import { SafetyCascade } from './safety-cascade.js';

export const LOCAL_CONTINUATION_TIMEOUT_MS = 300000;

export class ModelAwareCascade extends SafetyCascade {
  constructor({ answersLocally = () => false, ...options } = {}) {
    super(options);
    this.answersLocally = answersLocally;
  }

  get continuationTimeoutMs() { return this.answersLocally() ? Math.max(this._continuationMs, LOCAL_CONTINUATION_TIMEOUT_MS) : this._continuationMs; }
  set continuationTimeoutMs(ms) { this._continuationMs = ms; }

  _applyOutput(state, layer, pending, out, started) {
    super._applyOutput(state, layer, pending, out, started);
    const entry = state.layers.at(-1);
    if (out.model) entry.model = out.model;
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
