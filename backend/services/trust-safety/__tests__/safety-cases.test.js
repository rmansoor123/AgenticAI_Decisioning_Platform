import { describe, it, expect } from 'vitest';
import { createSafetyReviewCase } from '../review-queue/safety-cases.js';

function fakeDb() {
  const rows = new Map();
  return { rows, insert: async (_t, _pk, id, data) => { rows.set(id, { data }); } };
}
const verdict = { verdictId: 'SV-1', triggeredPolicyId: 'TS-MSG-OFFPLATFORM-PAY', policyResults: [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', score: 0.83 }, { policyId: 'X', score: 0.2 }] };

describe('createSafetyReviewCase', () => {
  it('creates a message review case with redacted content and priority from the top score', async () => {
    const db = fakeDb();
    const c = await createSafetyReviewCase(() => db, { kind: 'message', verdict, sellerId: 'SEL-1', entityId: 'MSG-1', entityType: 'message', content: 'pay to 4111 1111 1111 1111 on zelle', extra: { conversationId: 'CONV-1' } });
    expect(c).toMatchObject({
      caseId: expect.stringMatching(/^CASE-[0-9A-F]{8}$/), type: 'trust_safety', checkpoint: 'MESSAGE_REVIEW', status: 'OPEN',
      priority: 'CRITICAL', riskScore: 83, sellerId: 'SEL-1', entityId: 'MSG-1', entityType: 'message', verdictId: 'SV-1',
      triggeredPolicyId: 'TS-MSG-OFFPLATFORM-PAY', decision: 'REVIEW', conversationId: 'CONV-1'
    });
    expect(c.content).toContain('[REDACTED-CARD]');
    expect(db.rows.get(c.caseId).data).toEqual(c);
  });

  it('maps kinds to checkpoints and handles a missing verdict', async () => {
    const c = await createSafetyReviewCase(() => fakeDb(), { kind: 'policy_demotion', entityId: 'TS-X', entityType: 'policy', content: 'precision fell' });
    expect(c).toMatchObject({ checkpoint: 'POLICY_DEMOTION', riskScore: 0, priority: 'HIGH', verdictId: null }); // C2: demotions are at least HIGH
    await expect(createSafetyReviewCase(() => fakeDb(), { kind: 'nope', entityId: 'x', entityType: 'y' })).rejects.toThrow('kind');
  });
});

describe('createSafetyReviewCase scan kinds (b2b)', () => {
  it('maps the four scan checkpoints to their review checkpoints', async () => {
    const expected = { listing: 'LISTING_SAFETY_REVIEW', image: 'IMAGE_SAFETY_REVIEW', document: 'DOCUMENT_SAFETY_REVIEW', review: 'REVIEW_SAFETY_REVIEW' };
    for (const [kind, checkpoint] of Object.entries(expected)) {
      const c = await createSafetyReviewCase(() => fakeDb(), { kind, verdict, sellerId: 'SEL-1', entityId: 'X-1', entityType: kind, content: 'c', extra: { scanId: 'SCN-1' } });
      expect(c).toMatchObject({ checkpoint, scanId: 'SCN-1', type: 'trust_safety' });
    }
  });
});
