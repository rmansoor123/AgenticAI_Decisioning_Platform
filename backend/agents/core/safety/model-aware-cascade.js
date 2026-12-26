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
 *  - while a local model answers, model layers that only shadow policies want are put off too: they are slow and would use up the time of
 *    the enforcing ones. Such a policy then gets its later expensive layers in the background as well, because those look at its score
 *    so far. With OpenAI the order and the requests are those of safety-cascade.js;
 *  - then `decided` says that only shadow policies are open;
 *  - a model layer that failed while the local model answered names the policies left without a judgement (`unjudged`);
 *  - each layer learns whether somebody waits for its answer (`priorityFor`), for the line in front of the local model.
 */
import { BACKGROUND_MODES, SafetyCascade } from './safety-cascade.js';
import { MODEL_LAYERS } from './verdict-facts.js';

const LOCAL_FAILURE = /^(local_|local model|the local )/;
export const LOCAL_CONTINUATION_TIMEOUT_MS = 300000;

export class ModelAwareCascade extends SafetyCascade {
  constructor({ answersLocally = () => false, ...options } = {}) {
    super(options);
    this.answersLocally = answersLocally;
  }

  get continuationTimeoutMs() { return this.answersLocally() ? Math.max(this._continuationMs, LOCAL_CONTINUATION_TIMEOUT_MS) : this._continuationMs; }
  set continuationTimeoutMs(ms) { this._continuationMs = ms; }

  _local(layer) { return MODEL_LAYERS.has(layer.name) && Boolean(this.answersLocally() || layer.answersLocally?.()); }

  async _execute(layers, state, args, deadline, options) {
    state.asked ??= new Map();     // layer name -> ids of the policies it was asked for
    state.pending ??= new Map();   // layer name -> ids of its last call
    state.waiting ??= new Set();   // shadow policies with a layer put off because it is slow
    const putOff = new Set();
    const own = { ...args, state, putOff, priorityFor: (policies) => (this._waited(state, args, policies) ? 'waited' : 'background') };
    const out = await super._execute(layers, state, own, deadline, options);
    if (!out.partial) return out;
    const left = out.remaining.filter(l => !putOff.has(l));
    if (!out.inflight) for (const l of left.slice(0, 1)) this._forget(state, l);   // the time was over before it was asked
    const unfinished = {};
    const add = (layer, policies) => {
      for (const p of policies) if (!BACKGROUND_MODES.has(p.mode)) (unfinished[p.policyId] ??= []).push(layer.name);
    };
    if (out.inflight) add(out.inflight.layer, out.inflight.pending);
    for (const layer of left) {
      if (!layer.supports(args.checkpoint, args.contentType) || layer.needed?.(args) === false) continue;
      add(layer, this._pendingFor(layer, state, args.policies, args.forceAllLayers));
    }
    // In the background only the local model changes the outcome: with OpenAI a late failure stays what it was.
    state.unfinished = !state.answered || layers.some(l => this._local(l)) ? unfinished : {};
    if (!state.answered) {
      state.decided = Object.keys(unfinished).length === 0 && [...putOff].some(l => this._local(l));
      const again = (l) => args.policies.some(p => state.waiting.has(p.policyId) && p.layers.includes(l.name));
      if (state.waiting.size) out.remaining = layers.filter(l => out.remaining.includes(l) || (l.expensive && again(l)));
    }
    return out;
  }

  /** Somebody waits for the first answer, and for the rest of a message that is held until then. */
  _waited(state, args, policies) {
    if (state.answered && (args.checkpoint !== 'message' || state.decided)) return false;
    return (state.answered ? args.policies : policies).some(p => !BACKGROUND_MODES.has(p.mode));
  }

  _forget(state, layer) {
    const asked = state.asked.get(layer.name);
    for (const id of state.pending.get(layer.name) ?? []) asked?.delete(id);
  }

  _pendingFor(layer, state, policies, force) {
    const asked = state.asked?.get(layer.name);
    return super._pendingFor(layer, state, policies, force)
      .filter(p => !asked?.has(p.policyId) && !(layer.expensive && !state.answered && state.waiting?.has(p.policyId)));
  }

  _shouldDefer(layer, pending, args, allowDefer) {
    const { state, putOff } = args;
    const slow = allowDefer && !args.forceAllLayers && pending.every(p => BACKGROUND_MODES.has(p.mode)) && this._local(layer);
    if (slow) for (const p of pending) state.waiting.add(p.policyId);
    if (slow || super._shouldDefer(layer, pending, args, allowDefer)) {
      putOff.add(layer);
      return true;
    }
    const ids = pending.map(p => p.policyId);
    state.pending.set(layer.name, ids);
    state.asked.set(layer.name, new Set([...(state.asked.get(layer.name) ?? []), ...ids]));
    return false;
  }

  _markDegraded(state, name, reason) {
    super._markDegraded(state, name, reason);
    const layer = this.layers.find(l => l.name === name);
    // By the error too: OpenAI may answer again by the time the local call has failed.
    if (layer && (this._local(layer) || LOCAL_FAILURE.test(reason))) state.layers.at(-1).unjudged = [...(state.pending?.get(name) ?? [])];
  }

  /** The first snapshot is the answer; what runs after it is late. */
  _snapshot(state, partial) {
    const first = !state.answered;
    state.answered = true;
    const result = super._snapshot(state, partial);
    if ((partial || !first) && Object.keys(state.unfinished ?? {}).length) result.unfinished = { ...state.unfinished };
    if (first && partial && state.decided) result.decided = true;
    state.unfinished = {};   // the background starts anew
    return result;
  }

  _applyOutput(state, layer, pending, out, started) {
    super._applyOutput(state, layer, pending, out, started);
    const entry = state.layers.at(-1);
    if (out.model) entry.model = out.model;
    if (out.uncalibrated) entry.uncalibrated = true;
    if (out.unavailable) {
      Object.assign(entry, { degraded: true, reason: out.unavailable, unjudged: out.unjudged ?? pending.map(p => p.policyId) });
      if (!state.degraded.includes(layer.name)) state.degraded.push(layer.name);
    }
  }

  async _cacheSet(key, value) {
    const tags = new Map(this.layers.map(l => [l.name, typeof l.cacheTag === 'function' ? l.cacheTag() : null]));
    if (value.layers.some(l => l.model && l.model !== tags.get(l.name))) return;
    await super._cacheSet(key, value);
  }
}
