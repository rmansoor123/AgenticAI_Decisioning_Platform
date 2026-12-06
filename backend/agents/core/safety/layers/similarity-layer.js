// backend/agents/core/safety/layers/similarity-layer.js
/**
 * Similarity layer — nearest labeled exemplar in the Qdrant `safety_exemplars`
 * collection (cosine, all-MiniLM-L6-v2 via the eval service). One search per
 * check, shared by every pending policy. Exemplar payload: { policyId, label:
 * 'violation' | 'benign', exemplarId }. A benign exemplar closer than any
 * violation and above certainAt is a certain negative (hard-negative memory).
 */
import { toText, headTail } from '../constants.js';

export const SAFETY_EXEMPLAR_COLLECTION = 'safety_exemplars';

const clamp01 = (n) => Math.min(1, Math.max(0, Number(n) || 0));

export class SimilarityLayer {
  constructor({ vectorClient, collection = SAFETY_EXEMPLAR_COLLECTION, topK = 20, certainAt = 0.92 }) {
    this.name = 'similarity';
    this.expensive = false;
    this.vectorClient = vectorClient;
    this.collection = collection;
    this.topK = topK;
    this.certainAt = certainAt;
  }

  supports(_checkpoint, contentType) {
    return contentType === 'text' || contentType === 'json';
  }

  async evaluate(content, { policies }) {
    const started = performance.now();
    const scores = {};
    const certain = {};
    const evidence = {};
    const text = headTail(toText(content, Infinity), 4000);
    if (!text.trim()) return { scores, certain, evidence, latencyMs: 0, costUsd: 0 };

    const hits = await this.vectorClient.search(this.collection, text, this.topK);
    for (const policy of policies) {
      const mine = hits.filter(h => h?.metadata?.policyId === policy.policyId);
      const best = (label) => mine.filter(h => h.metadata.label === label).sort((a, b) => b.score - a.score)[0] || null;
      const violation = best('violation');
      const benign = best('benign');
      const v = clamp01(violation?.score);
      const b = clamp01(benign?.score);
      if (benign && b >= this.certainAt && b > v) {
        scores[policy.policyId] = 0;
        certain[policy.policyId] = true;
        evidence[policy.policyId] = [{ reason: `similar_benign_exemplar:${benign.id}`, similarity: b }];
        continue;
      }
      scores[policy.policyId] = v;
      certain[policy.policyId] = v >= this.certainAt;
      evidence[policy.policyId] = violation ? [{ reason: `similar_exemplar:${violation.id}`, similarity: v }] : [];
    }
    return { scores, certain, evidence, latencyMs: performance.now() - started, costUsd: 0 };
  }
}
