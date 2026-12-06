/**
 * Moderation layer — OpenAI Moderation API (free). Policies opt in by listing
 * moderationCategories; the policy score is the max over those categories.
 */
import OpenAI from 'openai';
import { toText, headTail } from '../constants.js';

export class ModerationLayer {
  constructor({ client, model = process.env.SAFETY_MODERATION_MODEL || 'omni-moderation-latest' }) {
    this.name = 'moderation';
    this.expensive = false;
    this.client = client;
    this.model = model;
  }

  supports(_checkpoint, contentType) {
    return contentType === 'text' || contentType === 'json';
  }

  async evaluate(content, { policies }) {
    const started = performance.now();
    const relevant = policies.filter(p => Array.isArray(p.moderationCategories) && p.moderationCategories.length > 0);
    const scores = {};
    const certain = {};
    const evidence = {};
    if (relevant.length === 0) return { scores, certain, evidence, latencyMs: 0, costUsd: 0 };

    const response = await this.client.moderations.create({ model: this.model, input: headTail(toText(content, Infinity), 32000) });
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
    return { scores, certain, evidence, latencyMs: performance.now() - started, costUsd: 0 };
  }
}

export function createModerationLayer() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || apiKey === 'your_openai_key') return null;
  return new ModerationLayer({ client: new OpenAI({ apiKey }) });
}
