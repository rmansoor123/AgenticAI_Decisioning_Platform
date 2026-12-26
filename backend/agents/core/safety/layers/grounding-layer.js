// backend/agents/core/safety/layers/grounding-layer.js
/**
 * Grounding layer — runs the claim verifier on final decisions that need it
 * (context.grounding.required, set by AgentSafetyHooks.checkFinalDecision) and
 * scores evidence_contradiction and ungrounded_decision policies. Zero claims extracted from a rationale that
 * states numeric facts is recorded as evidence (reason no_claims_extracted; possible extractor manipulation by an
 * injected evidence preview); the score is unchanged.
 */
const CATEGORY_FIELD = {
  evidence_contradiction: { score: 'contradictionScore', label: 'contradicted' },
  ungrounded_decision: { score: 'ungroundedScore', label: 'unsupported' }
};

export class GroundingLayer {
  constructor({ verifier }) {
    this.name = 'grounding';
    this.expensive = false;
    this.verifier = verifier;
  }

  /** Part of the verdict-cache key. */
  cacheTag() { return this.verifier.cacheTag?.() ?? null; }

  supports(checkpoint) {
    return checkpoint === 'final_decision';
  }

  /** False when a decision has nothing to verify (ModelAwareCascade: then it does not wait for this layer). */
  needed({ context }) { return Boolean(context?.grounding?.required && String(context.grounding.rationale || '').trim()); }

  async evaluate(_content, { context, policies, priorityFor = null }) {
    const started = performance.now();
    const scores = {};
    const certain = {};
    const evidence = {};
    const g = context?.grounding;
    const relevant = policies.filter(p => CATEGORY_FIELD[p.category]);
    if (!this.needed({ context }) || relevant.length === 0) {
      return { scores, certain, evidence, latencyMs: 0, costUsd: 0 };
    }
    const result = await this.verifier.verify({ rationale: g.rationale, evidence: g.evidence || [], ...(priorityFor ? { priority: () => priorityFor(relevant) } : {}) });
    for (const policy of relevant) {
      const field = CATEGORY_FIELD[policy.category];
      scores[policy.policyId] = result[field.score];
      certain[policy.policyId] = false;
      evidence[policy.policyId] = result.claims
        .filter(c => c.label === field.label)
        .slice(0, 5)
        .map(c => ({ reason: `claim:${c.label}`, span: c.text.slice(0, 200), evidenceIds: c.evidenceIds }));
      if (result.noClaimsFromNumericRationale) {
        evidence[policy.policyId].push({ reason: 'no_claims_extracted', detail: 'the rationale states numeric facts but the claim extractor returned no claims' });
      }
    }
    return { scores, certain, evidence, latencyMs: performance.now() - started, costUsd: result.costUsd || 0, ...(result.model ? { model: result.model } : {}), ...(result.uncalibrated ? { uncalibrated: true } : {}) };
  }
}
