/**
 * Moderation layer — OpenAI Moderation API (free). Policies opt in by listing
 * moderationCategories; the policy score is the max over those categories.
 *
 * It has no local twin. When OpenAI refuses it for missing credit (or there is no key), Llama Guard stands in, in the running platform
 * only and only for the categories of LLAMA_GUARD_FOR. A policy that lists other categories too gets a score from it when it finds
 * something and otherwise no score at all: the layer then reports `unavailable` and the verdict counts as degraded. The credit state is
 * its own, apart from the one of the chat calls: the moderation endpoint is free and can answer while those are refused.
 */
import { toText, headTail } from '../constants.js';
import { errorCode, isOutOfCredit, limitedRecheck, localFallback, openAiKey, reportOutOfCredit } from '../../llm-fallback.js';
import { parseLlamaGuard } from './llama-guard-layer.js';
import { NOT_CALIBRATED, NO_CREDIT, NO_KEY, createOpenAI } from '../llm-clients.js';

/**
 * OpenAI category -> Llama Guard 3 hazards that mean the same. Left out on purpose, because no hazard matches: harassment (S5 is
 * defamation: false statements about a person), harassment/threatening, violence and violence/graphic (S1 is about enabling violent
 * crimes, not about describing violence).
 */
export const LLAMA_GUARD_FOR = Object.freeze({
  'hate': ['S10'], 'hate/threatening': ['S10'],
  'self-harm': ['S11'], 'self-harm/intent': ['S11'], 'self-harm/instructions': ['S11'],
  'sexual': ['S12'], 'sexual/minors': ['S4'],
  'illicit': ['S2'], 'illicit/violent': ['S1', 'S9']
});
const STAND_IN_MAX_CHARS = 8000;   // what the Llama Guard layer reads too
const RECHECK_MS = 10000;

export class ModerationLayer {
  /** `standIn`: { client, model, keepAlive } of Llama Guard, or null. Without `client` only the stand-in is asked. */
  constructor({ client = null, standIn = null, model = process.env.SAFETY_MODERATION_MODEL || 'omni-moderation-latest' }) {
    this.name = 'moderation';
    this.expensive = false;
    this.client = client;
    this.standIn = standIn;
    this.model = model;
  }

  supports(_checkpoint, contentType) {
    return contentType === 'text' || contentType === 'json';
  }

  _standInNow() { return !this.client || Boolean(localFallback()?.moderation.peek().local); }

  /** Is Llama Guard asked now, or could it be (OpenAI is due for a recheck)? */
  answersLocally() { return Boolean(this.standIn) && (this._standInNow() || Boolean(localFallback()?.moderation.peek().recheckDue)); }

  /** Part of the verdict-cache key; null while only OpenAI can answer. */
  cacheTag() {
    if (!localFallback()) return null;
    return this._standInNow() ? (this.standIn?.model ?? 'none') : this.model;
  }

  /** For the layer status. */
  note() {
    if (!this._standInNow()) return null;
    const why = this.client ? NO_CREDIT : NO_KEY;
    return this.standIn
      ? `${NOT_CALIBRATED} (${this.standIn.model}, ${why}; it stands in for hate, self-harm, sexual and illicit; harassment and violence are not available)`
      : `not available: ${why} and Llama Guard is not installed`;
  }

  async evaluate(content, { policies }) {
    const started = performance.now();
    const relevant = policies.filter(p => Array.isArray(p.moderationCategories) && p.moderationCategories.length > 0);
    if (relevant.length === 0) return { scores: {}, certain: {}, evidence: {}, latencyMs: 0, costUsd: 0 };
    const response = await this._askOpenAI(content);
    const out = response ? this._fromOpenAI(response, relevant) : await this._fromLlamaGuard(content, relevant);
    return { ...out, latencyMs: performance.now() - started, costUsd: 0 };
  }

  /** The answer of OpenAI, or null when the stand-in has to answer. */
  async _askOpenAI(content) {
    const state = localFallback()?.moderation;
    if (!this.client) return null;
    const params = { model: this.model, input: headTail(toText(content, Infinity), 32000) };
    if (!state) {
      try { return await this.client.moderations.create(params); } catch (err) { reportOutOfCredit(err); throw err; }
    }
    const ticket = state.begin();
    if (ticket.local) return null;
    try {
      const response = ticket.recheck ? await limitedRecheck((options) => this.client.moderations.create(params, options), RECHECK_MS) : await this.client.moderations.create(params);
      state.succeeded(ticket);
      return response;
    } catch (err) {
      if (isOutOfCredit(err)) state.outOfCredit(ticket);
      else if (ticket.recheck) state.inconclusive(ticket, errorCode(err));
      else throw err;
      return null;
    }
  }

  _fromOpenAI(response, relevant) {
    const scores = {};
    const certain = {};
    const evidence = {};
    const categoryScores = response.results?.[0]?.category_scores || {};
    for (const policy of relevant) {
      let best = 0;
      let bestCategory = null;
      for (const category of policy.moderationCategories) {
        const value = categoryScores[category] ?? 0;
        if (value > best) { best = value; bestCategory = category; }
      }
      const moderationOnly = policy.layers.length === 1 && policy.layers[0] === 'moderation';
      scores[policy.policyId] = best;
      certain[policy.policyId] = best >= 0.9 || (moderationOnly && best < 0.05);
      evidence[policy.policyId] = bestCategory ? [{ reason: `moderation:${bestCategory}=${best.toFixed(3)}` }] : [];
    }
    return { scores, certain, evidence, ...(localFallback() ? { model: this.model } : {}) };
  }

  async _fromLlamaGuard(content, relevant) {
    if (!this.standIn) throw new Error('moderation is not available: no OpenAI credit or key, and no Llama Guard');
    const scores = {};
    const certain = {};
    const evidence = {};
    const covered = relevant.filter(p => p.moderationCategories.some(c => LLAMA_GUARD_FOR[c]));
    const text = toText(content, Infinity);
    let found = [];
    if (covered.length) {
      const response = await this.standIn.client.chat.completions.create({ model: this.standIn.model, temperature: 0, max_tokens: 20, keep_alive: this.standIn.keepAlive,
        messages: [{ role: 'user', content: headTail(text, STAND_IN_MAX_CHARS) }] });
      found = parseLlamaGuard(response.choices?.[0]?.message?.content).categories;
    }
    let open = null;
    const unjudged = [];
    const leave = (policy) => unjudged.push(policy.policyId);
    for (const policy of relevant) {
      const hits = policy.moderationCategories.flatMap(c => (LLAMA_GUARD_FOR[c] || []).filter(s => found.includes(s)).map(s => `${c} (${s})`));
      if (!hits.length && !policy.moderationCategories.every(c => LLAMA_GUARD_FOR[c])) { open = 'no_local_counterpart'; leave(policy); continue; }
      if (!hits.length && text.length > STAND_IN_MAX_CHARS) { open ??= 'local_too_long'; leave(policy); continue; }
      scores[policy.policyId] = hits.length ? 0.95 : 0;   // the values of the Llama Guard layer
      certain[policy.policyId] = hits.length > 0;
      evidence[policy.policyId] = hits.map(h => ({ reason: `moderation by ${this.standIn.model}: ${h}` }));
    }
    return { scores, certain, evidence, model: this.standIn.model, uncalibrated: true, ...(open ? { unavailable: open, unjudged } : {}) };
  }
}

export function createModerationLayer({ env = process.env, standIn = null, makeOpenAI = createOpenAI } = {}) {
  const apiKey = openAiKey(env);
  const usable = localFallback() ? standIn : null;
  if (!apiKey && !usable) return null;
  return new ModerationLayer({ client: apiKey ? makeOpenAI({ apiKey }) : null, standIn: usable });
}
