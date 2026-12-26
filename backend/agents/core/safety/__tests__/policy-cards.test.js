import { describe, it, expect } from 'vitest';
import { buildPolicyCard, policyLimitations } from '../governance/policy-cards.js';

const POLICY = {
  policyId: 'TS-MSG-PHISHING-LINK', name: 'Phishing links', version: 4, mode: 'shadow', category: 'phishing', severity: 'high', owner: 'trust-safety',
  description: 'Links to credential-phishing pages.', constitution: 'Violation: …', scope: { checkpoints: ['message'], contentTypes: ['text'] },
  layers: ['rules', 'similarity', 'llm_judge'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, failMode: 'open',
  promotionGates: { minSamples: 50, minPrecision: 0.9, minRecall: 0.7, minProductionPositives: 20 },
  metrics: { precision: 0.93, recall: 0.81, sampleSize: 120, source: 'golden-set:RUN-1', production: { samples: 6, positives: 4, precision: 0.75 } },
  versions: [{ version: 1 }, { version: 2 }, { version: 3 }], updatedAt: '2026-12-10T00:00:00Z', updatedBy: 'alice'
};

describe('policy cards (plan e ruling 21)', () => {
  it('builds purpose, data, metrics, limitations from the registry record and the shared appeal metrics (no recomputation)', () => {
    const appeals = { policyId: POLICY.policyId, filed: 2, decided: 1, overturned: 1, precisionAppealAdjusted: 0.5 };
    const card = buildPolicyCard(POLICY, {
      appeals, latestEval: { runId: 'RUN-1', finishedAt: '2026-12-09T00:00:00Z', perPolicy: { all: { precision: 0.93 } } },
      fairnessAlerts: [{ dimension: 'country', group: 'DE', kind: 'disparity', basis: 'wouldBe', rate: 'block', ratio: 3.2, size: '50-99', referenceSize: '500+', contributingPolicies: [{ policyId: 'TS-MSG-PHISHING-LINK' }] }, { dimension: 'country', group: 'FR', contributingPolicies: [{ policyId: 'OTHER' }] }],
      coverage: [{ framework: 'mitre_atlas', id: 'AML.T0052', level: 'covers', note: 'phishing links' }]
    });
    expect(card).toMatchObject({ kind: 'policy', policyId: 'TS-MSG-PHISHING-LINK', purpose: 'Links to credential-phishing pages.', versions: 4, metrics: { golden: { precision: 0.93, recall: 0.81, sampleSize: 120, source: 'golden-set:RUN-1' }, production: { samples: 6, positives: 4, precision: 0.75 }, appeals } });
    expect(card.metrics.appeals).toBe(appeals);
    expect(card.fairness.alerts).toEqual([{ dimension: 'country', group: 'DE', kind: 'disparity', basis: 'wouldBe', rate: 'block', ratio: 3.2, size: '50-99', referenceSize: '500+' }]);
    expect(card.evaluation).toEqual({ latestRunId: 'RUN-1', finishedAt: '2026-12-09T00:00:00Z', perPolicy: { all: { precision: 0.93 } } });
    expect(card.missing).toEqual([]);
  });

  it('derives limitations deterministically and records missing pieces instead of throwing', () => {
    expect(policyLimitations(POLICY)).toEqual([
      'Shadow mode: verdicts are recorded, never enforced.',
      'Fewer than 20 labelled production positives (4): production precision is not established.',
      'Uses the LLM judge in the uncertainty band (cost; non-deterministic; calibrated with gpt-4o-mini, not with a local model).',
      'Fails open: when a required layer is degraded the policy does not escalate.'
    ]);
    const bare = buildPolicyCard({ policyId: 'P', name: 'P', version: 1, mode: 'draft', layers: ['rules'], scope: { checkpoints: ['message'] } }, {});
    expect(bare.missing).toEqual(['description', 'golden metrics', 'production evidence', 'appeal metrics', 'evaluation run']);
    expect(bare.purpose).toBe(null);
  });

  it('F2: restricted appeals are labelled "(admin token)" in missing and metrics.appeals stays null', () => {
    const card = buildPolicyCard(POLICY, { appeals: null, appealsRestricted: true, latestEval: { runId: 'R' } });
    expect(card.metrics.appeals).toBe(null);
    expect(card.missing).toEqual(['appeal metrics (admin token)']);
  });

  it('L10: an empty description falls back to the constitution first sentence, and stays listed in missing', () => {
    const card = buildPolicyCard({ ...POLICY, description: '', constitution: 'Violation: links to phishing pages. Not a violation: legit links.' }, { appeals: {}, latestEval: { runId: 'R' } });
    expect(card.purpose).toBe('Violation: links to phishing pages.');
    expect(card.missing).toEqual(['description']);
  });
});
