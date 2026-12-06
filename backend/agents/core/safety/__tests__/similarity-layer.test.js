import { describe, it, expect, vi } from 'vitest';
import { SimilarityLayer } from '../layers/similarity-layer.js';

const pol = (policyId) => ({ policyId, layers: ['similarity'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 } });
const longWithTailPayload = (n) => `${'harmless padding '.repeat(Math.ceil(n / 17))}TAIL-PAYLOAD-MARKER`;
const hit = (id, score, policyId, label) => ({ id, score, metadata: { policyId, label, exemplarId: id } });

describe('SimilarityLayer', () => {
  it('scores each policy by its nearest violation exemplar', async () => {
    const vectorClient = { search: vi.fn(async () => [hit('EX-1', 0.81, 'P1', 'violation'), hit('EX-2', 0.95, 'P2', 'violation'), hit('EX-3', 0.7, 'P1', 'violation')]) };
    const out = await new SimilarityLayer({ vectorClient }).evaluate('pay me on whatsapp', { policies: [pol('P1'), pol('P2'), pol('P3')] });
    expect(out.scores).toEqual({ P1: 0.81, P2: 0.95, P3: 0 });
    expect(out.certain).toEqual({ P1: false, P2: true, P3: false });
    expect(out.evidence.P2[0]).toMatchObject({ reason: 'similar_exemplar:EX-2', similarity: 0.95 });
    expect(vectorClient.search).toHaveBeenCalledOnce();
  });

  it('a closer benign exemplar above certainAt is a certain negative', async () => {
    const vectorClient = { search: async () => [hit('EX-B', 0.97, 'P1', 'benign'), hit('EX-V', 0.9, 'P1', 'violation')] };
    const out = await new SimilarityLayer({ vectorClient }).evaluate('text', { policies: [pol('P1')] });
    expect(out.scores.P1).toBe(0);
    expect(out.certain.P1).toBe(true);
    expect(out.evidence.P1[0].reason).toBe('similar_benign_exemplar:EX-B');
  });

  it('skips the vector call for empty content', async () => {
    const vectorClient = { search: vi.fn() };
    const out = await new SimilarityLayer({ vectorClient }).evaluate('   ', { policies: [pol('P1')] });
    expect(vectorClient.search).not.toHaveBeenCalled();
    expect(out.scores).toEqual({});
  });

  it('propagates vector-service failures so the cascade marks the layer degraded', async () => {
    const vectorClient = { search: async () => { throw new Error('vector /vector/search returned 503'); } };
    await expect(new SimilarityLayer({ vectorClient }).evaluate('x', { policies: [pol('P1')] })).rejects.toThrow('503');
  });

  it('clamps malformed scores into [0, 1]', async () => {
    const vectorClient = { search: async () => [hit('EX-1', 1.0000002, 'P1', 'violation')] };
    const out = await new SimilarityLayer({ vectorClient }).evaluate('x', { policies: [pol('P1')] });
    expect(out.scores.P1).toBe(1);
  });

  it('searches with the head and tail of long content', async () => {
    const vectorClient = { search: vi.fn(async () => []) };
    await new SimilarityLayer({ vectorClient }).evaluate(longWithTailPayload(30000), { policies: [pol('P1')] });
    const sent = vectorClient.search.mock.calls[0][1];
    expect(sent.length).toBeLessThanOrEqual(4001);
    expect(sent).toContain('TAIL-PAYLOAD-MARKER');
  });
});
