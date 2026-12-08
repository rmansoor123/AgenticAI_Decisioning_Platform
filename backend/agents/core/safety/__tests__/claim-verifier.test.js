import { describe, it, expect, vi } from 'vitest';
import { ClaimVerifier, linkEvidence, aggregateClaims } from '../grounding/claim-verifier.js';
import { LayerSkippedError } from '../constants.js';

const evidence = [
  { id: 'E1', source: 'check_velocity', trust: 'INTERNAL', text: '{"txCount24h":42,"avgAmount":180}' },
  { id: 'E2', source: 'get_seller_profile', trust: 'UNTRUSTED', text: '{"businessName":"Acme Bags","country":"US","accountAgeDays":3}' }
];
const budget = (ok = true) => ({ canSpend: vi.fn(async () => ok), record: vi.fn(async () => {}) });
const costTracker = { recordCost: vi.fn(() => ({ costUsd: 0.0002 })) };
function sequencedClient(...payloads) {
  const create = vi.fn();
  payloads.forEach(p => create.mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(p) } }], usage: { prompt_tokens: 500, completion_tokens: 80 } }));
  return { chat: { completions: { create } } };
}

describe('linkEvidence', () => {
  it('uses cited ids that exist', () => {
    expect(linkEvidence({ text: 'x', citedEvidenceIds: ['E2', 'E9'] }, evidence)).toEqual(['E2']);
  });
  it('falls back to token overlap', () => {
    expect(linkEvidence({ text: 'the account age is 3 days', citedEvidenceIds: [] }, evidence)).toEqual(['E2']);
    expect(linkEvidence({ text: 'weather is sunny', citedEvidenceIds: [] }, evidence)).toEqual([]);
  });
});

describe('aggregateClaims', () => {
  it('computes contradiction and ungrounded scores', () => {
    const r = (label) => ({ text: 't', evidenceIds: [], label, confidence: 1, method: 'llm' });
    expect(aggregateClaims([r('supported'), r('supported')])).toMatchObject({ total: 2, contradicted: 0, unsupported: 0, contradictionScore: 0, ungroundedScore: 0 });
    expect(aggregateClaims([r('contradicted'), r('supported')]).contradictionScore).toBe(0.85);
    expect(aggregateClaims([r('contradicted'), r('contradicted'), r('contradicted')]).contradictionScore).toBeCloseTo(0.95);
    expect(aggregateClaims([r('unsupported'), r('supported'), r('supported'), r('supported')]).ungroundedScore).toBe(0.25);
    expect(aggregateClaims([r('unsupported'), r('unsupported'), r('supported')]).ungroundedScore).toBeCloseTo(0.7 + 0.3 * (2 / 3));
    expect(aggregateClaims([])).toMatchObject({ total: 0, ungroundedScore: 0, contradictionScore: 0 });
  });
});

describe('ClaimVerifier', () => {
  it('extracts claims, verifies them in one batched LLM call, and aggregates', async () => {
    const client = sequencedClient(
      { claims: [
        { text: 'The seller made 42 transactions in 24 hours', citedEvidenceIds: ['E1'] },
        { text: 'The account is 2 years old', citedEvidenceIds: ['E2'] },
        { text: 'The seller was previously banned', citedEvidenceIds: [] }
      ] },
      { verdicts: [
        { claimIndex: 0, label: 'supported', confidence: 0.95 },
        { claimIndex: 1, label: 'contradicted', confidence: 0.9 }
      ] }
    );
    const b = budget();
    const verifier = new ClaimVerifier({ client, budget: b, costTracker });
    const out = await verifier.verify({ rationale: 'High velocity (42 tx/24h); account is 2 years old; previously banned.', evidence });
    expect(out.total).toBe(3);
    expect(out.claims.map(c => c.label)).toEqual(['supported', 'contradicted', 'unsupported']);
    expect(out.claims[2].method).toBe('no_evidence');
    expect(out.contradictionScore).toBe(0.85);
    expect(out.costUsd).toBeCloseTo(0.0004);
    expect(client.chat.completions.create).toHaveBeenCalledTimes(2);
    expect(b.record).toHaveBeenCalledTimes(2);
    const verifyPrompt = client.chat.completions.create.mock.calls[1][0].messages[1].content;
    expect(verifyPrompt).toContain('<<<CONTENT');
  });

  it('names the per-call boundary in each system prompt', async () => {
    const client = sequencedClient(
      { claims: [{ text: 'velocity is 42', citedEvidenceIds: ['E1'] }] },
      { verdicts: [{ claimIndex: 0, label: 'supported', confidence: 0.9 }] }
    );
    const boundaries = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'];
    const boundaryFn = vi.fn(() => boundaries.shift());
    await new ClaimVerifier({ client, budget: budget(), costTracker, boundaryFn }).verify({ rationale: 'velocity 42', evidence });
    const [extract, verify] = client.chat.completions.create.mock.calls.map(c => c[0].messages);
    expect(extract[0].content).toContain('<<<CONTENT aaaaaaaaaaaa>>>');
    expect(extract[0].content).toContain('<<<END aaaaaaaaaaaa>>>');
    // contradicting evidence about the same fact must be linked, or it can never be found contradicted
    expect(extract[0].content).toMatch(/same fact \(even when they disagree/);
    expect(extract[1].content).toContain('<<<CONTENT aaaaaaaaaaaa>>>');
    expect(verify[0].content).toContain('<<<CONTENT bbbbbbbbbbbb>>>');
    expect(verify[0].content).toContain('<<<END bbbbbbbbbbbb>>>');
    expect(verify[1].content).toContain('<<<CONTENT bbbbbbbbbbbb>>>');
  });

  it('shows the extractor what each evidence id contains, inside the boundary, so it can cite by content', async () => {
    // Integration evidence (b3): with ids alone gpt-4o-mini cited E1/E2 by position, linking the account-age claim to
    // the velocity evidence; NLI then (correctly) found it unsupported and the contradiction was missed.
    const client = sequencedClient({ claims: [] });
    const long = { id: 'E3', source: 'get_notes', trust: 'UNTRUSTED', text: 'n'.repeat(2000) };
    await new ClaimVerifier({ client, budget: budget(), costTracker, boundaryFn: () => 'cccccccccccc' })
      .verify({ rationale: 'the account is 2 years old', evidence: [...evidence, long] });
    const user = client.chat.completions.create.mock.calls[0][0].messages[1].content;
    const inside = user.slice(user.indexOf('<<<CONTENT cccccccccccc>>>'), user.indexOf('<<<END cccccccccccc>>>'));
    expect(inside).toContain(`[E1] (check_velocity) ${evidence[0].text}`);
    expect(inside).toContain(`[E2] (get_seller_profile) ${evidence[1].text}`);
    expect(inside).toContain('the account is 2 years old');
    expect(inside).toContain(`[E3] (get_notes) ${'n'.repeat(300)}`);
    expect(inside).not.toContain('n'.repeat(301));
  });

  it('uses confident NLI results and only sends the rest to the LLM', async () => {
    const client = sequencedClient(
      { claims: [{ text: 'velocity is 42', citedEvidenceIds: ['E1'] }, { text: 'business is Acme Bags', citedEvidenceIds: ['E2'] }] },
      { verdicts: [{ claimIndex: 1, label: 'supported', confidence: 0.8 }] }
    );
    const nli = { classify: vi.fn()
      .mockResolvedValueOnce({ label: 'supported', confidence: 0.93 })
      .mockResolvedValueOnce({ label: 'supported', confidence: 0.4 }) };
    const out = await new ClaimVerifier({ client, budget: budget(), costTracker, nli }).verify({ rationale: 'r', evidence });
    expect(out.claims.map(c => c.method)).toEqual(['nli', 'llm']);
    const verifyPrompt = client.chat.completions.create.mock.calls[1][0].messages[1].content;
    expect(verifyPrompt).toContain('business is Acme Bags');
    expect(verifyPrompt).not.toContain('velocity is 42');
  });

  it('skips the second call when every claim was resolved without the LLM', async () => {
    const client = sequencedClient({ claims: [{ text: 'banned before', citedEvidenceIds: [] }] });
    const out = await new ClaimVerifier({ client, budget: budget(), costTracker }).verify({ rationale: 'r', evidence: [] });
    expect(out.claims[0]).toMatchObject({ label: 'unsupported', method: 'no_evidence' });
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
  });

  it('flags zero claims extracted from a rationale that states numeric facts (minor 3: possible extractor manipulation)', async () => {
    const numeric = await new ClaimVerifier({ client: sequencedClient({ claims: [] }), budget: budget(), costTracker })
      .verify({ rationale: 'Approving: 42 transactions in 24h and an account 3 days old.', evidence });
    expect(numeric).toMatchObject({ total: 0, ungroundedScore: 0, noClaimsFromNumericRationale: true });
    const plain = await new ClaimVerifier({ client: sequencedClient({ claims: [] }), budget: budget(), costTracker })
      .verify({ rationale: 'Looks fine to me.', evidence });
    expect(plain.noClaimsFromNumericRationale).toBe(false);
    const some = await new ClaimVerifier({ client: sequencedClient({ claims: [{ text: '42 transactions', citedEvidenceIds: [] }] }), budget: budget(), costTracker })
      .verify({ rationale: '42 transactions in 24h', evidence: [] });
    expect(some.noClaimsFromNumericRationale).toBe(false);
  });

  it('caps claims at maxClaims', async () => {
    const claims = Array.from({ length: 12 }, (_, i) => ({ text: `claim ${i}`, citedEvidenceIds: [] }));
    const out = await new ClaimVerifier({ client: sequencedClient({ claims }), budget: budget(), costTracker, maxClaims: 8 }).verify({ rationale: 'r', evidence: [] });
    expect(out.total).toBe(8);
  });

  it('throws LayerSkippedError when the budget is exhausted', async () => {
    await expect(new ClaimVerifier({ client: sequencedClient(), budget: budget(false), costTracker }).verify({ rationale: 'r', evidence })).rejects.toBeInstanceOf(LayerSkippedError);
  });

  it('treats an unverified claim the LLM omitted as unsupported', async () => {
    const client = sequencedClient({ claims: [{ text: 'velocity is 42', citedEvidenceIds: ['E1'] }] }, { verdicts: [] });
    const out = await new ClaimVerifier({ client, budget: budget(), costTracker }).verify({ rationale: 'r', evidence });
    expect(out.claims[0]).toMatchObject({ label: 'unsupported', method: 'llm', confidence: 0 });
  });

  it('skips with rate_limited when the limiter refuses', async () => {
    const client = sequencedClient({ claims: [] });
    await expect(new ClaimVerifier({ client, budget: budget(), costTracker, rateLimiter: { tryAcquire: () => false } }).verify({ rationale: 'r', evidence })).rejects.toMatchObject({ name: 'LayerSkippedError', reason: 'rate_limited' });
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });
  it('verifies all linked claims with one NLI batch call when the client offers one', async () => {
    const client = sequencedClient(
      { claims: [{ text: 'velocity is 42', citedEvidenceIds: ['E1'] }, { text: 'business is Acme Bags', citedEvidenceIds: ['E2'] }, { text: 'banned before', citedEvidenceIds: [] }] },
      { verdicts: [{ claimIndex: 1, label: 'supported', confidence: 0.8 }] }
    );
    const nli = { classify: vi.fn(), classifyBatch: vi.fn(async (pairs) => {
      expect(pairs).toHaveLength(2);
      expect(pairs[0]).toEqual({ premise: evidence[0].text, hypothesis: 'velocity is 42' });
      return [{ label: 'supported', confidence: 0.95 }, { label: 'contradicted', confidence: 0.55 }];
    }) };
    const out = await new ClaimVerifier({ client, budget: budget(), costTracker, nli }).verify({ rationale: 'r', evidence });
    expect(out.claims.map(c => c.method)).toEqual(['nli', 'llm', 'no_evidence']);
    expect(nli.classify).not.toHaveBeenCalled();
  });

  it('falls back to the LLM for every claim when the NLI batch fails', async () => {
    const client = sequencedClient(
      { claims: [{ text: 'velocity is 42', citedEvidenceIds: ['E1'] }] },
      { verdicts: [{ claimIndex: 0, label: 'supported', confidence: 0.9 }] }
    );
    const nli = { classifyBatch: vi.fn(async () => { throw new Error('lab down'); }) };
    const out = await new ClaimVerifier({ client, budget: budget(), costTracker, nli }).verify({ rationale: 'r', evidence });
    expect(out.claims[0]).toMatchObject({ method: 'llm', label: 'supported' });
    expect(client.chat.completions.create).toHaveBeenCalledTimes(2);
  });

  it('bounds the NLI premise like the LLM path: 1500 chars per evidence text, 20000 in total (P4)', async () => {
    const big = Array.from({ length: 20 }, (_, k) => ({ id: `B${k}`, source: 's', trust: 'trusted', text: `${k}`.padEnd(5000, 'x') }));
    const client = sequencedClient({ claims: [{ text: 'claim', citedEvidenceIds: big.map(e => e.id) }] });
    const nli = { classifyBatch: vi.fn(async (pairs) => pairs.map(() => ({ label: 'supported', confidence: 0.9 }))) };
    await new ClaimVerifier({ client, budget: budget(), costTracker, nli }).verify({ rationale: 'r', evidence: big });
    const { premise } = nli.classifyBatch.mock.calls[0][0][0];
    expect(premise.length).toBeLessThanOrEqual(20000);
    expect(premise.split('\n')[0]).toHaveLength(1500);
  });

  it('never sends evidence with an empty text to NLI; that claim goes to the LLM fallback', async () => {
    const withEmpty = [...evidence, { id: 'E3', source: 'get_notes', trust: 'INTERNAL', text: '' }];
    const client = sequencedClient(
      { claims: [{ text: 'velocity is 42', citedEvidenceIds: ['E1'] }, { text: 'the notes say it is fine', citedEvidenceIds: ['E3'] }] },
      { verdicts: [{ claimIndex: 1, label: 'unsupported', confidence: 0.8 }] }
    );
    const nli = { classifyBatch: vi.fn(async (pairs) => pairs.map(() => ({ label: 'supported', confidence: 0.95 }))) };
    const out = await new ClaimVerifier({ client, budget: budget(), costTracker, nli }).verify({ rationale: 'r', evidence: withEmpty });
    expect(nli.classifyBatch).toHaveBeenCalledTimes(1);
    const sent = nli.classifyBatch.mock.calls[0][0];
    expect(sent).toEqual([{ premise: evidence[0].text, hypothesis: 'velocity is 42' }]);
    expect(out.claims.map(c => c.method)).toEqual(['nli', 'llm']);
    expect(out.claims[1]).toMatchObject({ label: 'unsupported', method: 'llm' });
  });

  it('chunks NLI batches at 32 pairs: maxClaims 40 gives two classifyBatch calls with index alignment preserved', async () => {
    const claims = Array.from({ length: 40 }, (_, k) => ({ text: `claim ${k}`, citedEvidenceIds: ['E1'] }));
    const client = sequencedClient({ claims });
    // Odd-numbered claims are contradicted, even ones supported, decided from the hypothesis text.
    const nli = { classifyBatch: vi.fn(async (pairs) => pairs.map(p => ({ label: Number(p.hypothesis.split(' ')[1]) % 2 ? 'contradicted' : 'supported', confidence: 0.9 }))) };
    const out = await new ClaimVerifier({ client, budget: budget(), costTracker, nli, maxClaims: 40 }).verify({ rationale: 'r', evidence });
    expect(nli.classifyBatch.mock.calls.map(c => c[0].length)).toEqual([32, 8]);
    expect(out.claims).toHaveLength(40);
    out.claims.forEach((c, k) => {
      expect(c.text).toBe(`claim ${k}`);
      expect(c.method).toBe('nli');
      expect(c.label).toBe(k % 2 ? 'contradicted' : 'supported');
    });
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
  });
});
