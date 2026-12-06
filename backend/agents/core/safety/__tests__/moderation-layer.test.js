import { describe, it, expect, vi } from 'vitest';
import { ModerationLayer } from '../layers/moderation-layer.js';

function fakeClient(categoryScores) {
  return { moderations: { create: vi.fn(async () => ({ results: [{ category_scores: categoryScores }] })) } };
}

const harmful = { policyId: 'P-HARM', category: 'harassment', layers: ['moderation'], moderationCategories: ['harassment', 'harassment/threatening'] };
const multi = { ...harmful, policyId: 'P-MULTI', layers: ['rules', 'moderation'] };
const notModeration = { policyId: 'P-RULES', category: 'injection', layers: ['rules'] };

describe('ModerationLayer', () => {
  it('scores the max of the configured categories and calls the API once', async () => {
    const client = fakeClient({ harassment: 0.4, 'harassment/threatening': 0.93, violence: 0.99 });
    const layer = new ModerationLayer({ client });
    const out = await layer.evaluate('you will regret this', { policies: [harmful, notModeration] });
    expect(out.scores['P-HARM']).toBeCloseTo(0.93);
    expect(out.certain['P-HARM']).toBe(true);
    expect(out.scores).not.toHaveProperty('P-RULES');
    expect(client.moderations.create).toHaveBeenCalledTimes(1);
    expect(client.moderations.create.mock.calls[0][0]).toMatchObject({ model: 'omni-moderation-latest' });
  });

  it('is certain-clean only for moderation-only policies under 0.05', async () => {
    const layer = new ModerationLayer({ client: fakeClient({ harassment: 0.01, 'harassment/threatening': 0.0 }) });
    const out = await layer.evaluate('thanks for the quick shipping', { policies: [harmful, multi] });
    expect(out.certain['P-HARM']).toBe(true);
    expect(out.certain['P-MULTI']).toBe(false);
  });

  it('skips the API when no policy requests moderation categories', async () => {
    const client = fakeClient({});
    const out = await new ModerationLayer({ client }).evaluate('x', { policies: [notModeration] });
    expect(client.moderations.create).not.toHaveBeenCalled();
    expect(out.scores).toEqual({});
  });

  it('propagates API errors so the cascade can mark the layer degraded', async () => {
    const client = { moderations: { create: vi.fn(async () => { throw new Error('503'); }) } };
    await expect(new ModerationLayer({ client }).evaluate('x', { policies: [harmful] })).rejects.toThrow('503');
  });

  it('sends the head and tail of long content', async () => {
    const client = fakeClient({ harassment: 0 });
    const content = `${'harmless padding '.repeat(3000)}TAIL-PAYLOAD-MARKER`;
    await new ModerationLayer({ client }).evaluate(content, { policies: [harmful] });
    const { input } = client.moderations.create.mock.calls[0][0];
    expect(input.length).toBeLessThanOrEqual(32001);
    expect(input).toContain('TAIL-PAYLOAD-MARKER');
  });
});
