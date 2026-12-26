// API_MODE=real: a provider is asked about every person, and never when there is no person whom it could screen. The provider is a mock.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const provider = vi.hoisted(() => { process.env.API_MODE = 'real'; return { asked: [], answer: () => ({}) }; });
vi.mock('../../tools/real-apis.js', async (original) => ({ ...(await original()), screenWatchlistReal: async (params) => { provider.asked.push(params); return provider.answer(params); } }));
const { SellerOnboardingAgent } = await import('../seller-onboarding-agent.js');
for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});

const clean = () => ({ success: true, data: { sanctionsMatch: false, pepMatch: false, watchlistMatch: false, matches: [] } });
const agent = new SellerOnboardingAgent();
async function screen(params) {
  const result = await agent.tools.get('screen_watchlist').handler(params);
  const factors = agent.analyzeOnboardingEvidence([{ source: 'screen_watchlist', success: result.success !== false, data: result.data, provenance: result.provenance }]);
  return { result, factor: factors[0].factor, asked: provider.asked.map(p => p.name) };
}
beforeEach(() => { provider.asked = []; provider.answer = clean; });

describe('a paid provider', () => {
  it('is not asked without a person that it could screen', async () => {
    for (const params of [{}, { businessName: 'Bluebird' }, { name: ' ', businessName: 'Bluebird' }, { name: { a: 1 }, businessName: 'Bluebird' }, { name: 'Bluebird', businessName: 'Bluebird' }, { name: '$U-af7bdfe1' }, { name: 'Ann', businessName: '$U-af7bdfe1' }, { name: 'Ann', otherNames: [['Zoran']] }, { name: 'Ann', businessName: { a: 1 } }]) {
      expect(await screen(params)).toMatchObject({ factor: 'WATCHLIST_NOT_SCREENED', asked: [] });
    }
  });

  it('gets one name and answers for it, unchanged; it may know other scripts', async () => {
    for (const name of ['Ann Example', 'Зоран Малдович']) {
      provider.asked = [];
      expect(await screen({ name, businessName: 'Bluebird', country: 'GB' })).toMatchObject({ factor: 'WATCHLIST_CLEAR', asked: [name], result: clean() });
    }
  });

  it('is asked about each person; a match of one counts, also beside a failure, and a failure is not clear', async () => {
    const params = { name: 'Ann Example', otherNames: ['Bob Other'], businessName: 'Bluebird' };
    expect(await screen(params)).toMatchObject({ factor: 'WATCHLIST_CLEAR', asked: ['Ann Example', 'Bob Other'] });
    const forBob = (answer) => (p) => (p.name === 'Bob Other' ? answer : clean());
    for (const flag of ['sanctionsMatch', 'pepMatch']) {
      provider.answer = forBob({ success: true, data: { ...clean().data, [flag]: true, matches: [{ name: 'B' }] } });
      expect(await screen(params)).toMatchObject({ factor: 'WATCHLIST_MATCH', result: { data: { [flag]: true, matches: [{ name: 'B' }] } } });
    }
    provider.answer = forBob({ success: false, error: 'down' });
    expect((await screen(params)).factor).toBe('WATCHLIST_NOT_SCREENED');
    provider.answer = (p) => (p.name === 'Bob Other' ? { success: false, error: 'down' } : { success: true, data: { ...clean().data, sanctionsMatch: true } });
    expect((await screen(params)).factor).toBe('WATCHLIST_MATCH');
  });
});
