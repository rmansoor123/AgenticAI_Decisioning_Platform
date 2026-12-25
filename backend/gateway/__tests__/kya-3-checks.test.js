// The conclusions of kya-3.integration.js, tried without a stack: missing rows are excused only as far as the services counted them, and a
// farm record or index entry that the rule does not give on the same rows is found, for an honest person as for any other.
import { describe, it, expect } from 'vitest';
import { accountForRows, farmContradictions } from './helpers/kya-3-checks.js';
import { farmWorld, testingRows, householdRows, principal, RUN } from '../../services/kya/farms/__tests__/farm-world.js';

const rowsFor = (...ids) => ids.map(checkoutId => ({ checkoutId }));
const observer = (over = {}) => ({ overloaded: 0, failed: 0, codes: {}, ...over });
const payments = (n = 0) => ({ agentTrustUnavailable: n });

describe('verified checkouts without a behaviour row', () => {
  it('none missing: nothing to explain; a row nobody expected is said', () => {
    expect(accountForRows({ taken: ['a', 'b'], rows: rowsFor('b', 'a'), observer: observer(), payments: payments() })).toMatchObject({ missing: 0, unexplained: 0, foreign: 0 });
    expect(accountForRows({ taken: ['a'], rows: rowsFor('a', 'x'), observer: observer(), payments: payments() })).toMatchObject({ missing: 0, foreign: 1 });
  });
  it('missing ones are explained as far as the observer and the guard counted, and no further', () => {
    const taken = ['a', 'b', 'c', 'd', 'e', 'f'];
    const counted = { observer: observer({ overloaded: 1, failed: 1, codes: { skipped_no_budget: 1, stream_catching_up: 50 } }), payments: payments(1) };
    expect(accountForRows({ taken, rows: rowsFor('a', 'b'), ...counted })).toEqual({ missing: 4, explained: 4, unexplained: 0, foreign: 0, reasons: { observer_overloaded: 1, skipped_no_budget: 1, observer_failed: 1, trust_unavailable: 1 } });
    expect(accountForRows({ taken, rows: rowsFor('a'), ...counted })).toMatchObject({ missing: 5, unexplained: 1 });
    expect(accountForRows({ taken, rows: [], observer: observer({ codes: { run_before_k3: 6 } }), payments: payments() })).toMatchObject({ unexplained: 6 });
  });
});

describe('farm records against the rule', () => {
  async function world() {
    const w = await farmWorld(); await w.store([...testingRows('bad'), ...householdRows('home')]); await w.farms.decide();
    const kindsOf = new Map([['bad', 'farm_card_testing'], ['home', 'household']].flatMap(([tag, kind]) => [0, 1, 2, 3].map(i => [principal(`${tag}-p${i}`), new Set([kind])])));
    const check = (over = {}) => farmContradictions({
      rows: w.rows('kya_behaviour'), declinedOf: new Map(w.rows('pay_checkouts').map(c => [c.checkoutId, c.issuer?.decision === 'declined'])), campaigns: w.campaigns(),
      activeFarmOf: (q) => w.farms.activeFarmOf(q), config: w.farms.config, nowIso: w.farms.status().lastTickAt, kindsOf, ...over
    });
    return { w, check };
  }
  it('what the job stored and indexed agrees', async () => {
    const { w, check } = await world();
    expect(w.campaigns()).toHaveLength(1);
    expect(check()).toEqual({ expected: 1, contradictions: [] });
  });
  it('an honest person in a record or in the index without the rule is found; so are a missing record and a missing entry', async () => {
    const { w, check } = await world(); const [farm] = w.campaigns(); const honest = principal('home-p0');
    const added = check({ campaigns: [{ ...farm, members: [...farm.members, honest] }] }).contradictions;
    expect(added).toContainEqual({ what: 'record', kinds: ['household'] });
    expect(added).toContainEqual({ what: 'index', kinds: ['household'] });
    expect(check({ activeFarmOf: () => ({ campaignId: farm.campaignId }) }).contradictions).toEqual(Array(4).fill({ what: 'index', kinds: ['household'] }));
    expect(check({ activeFarmOf: () => null }).contradictions).toEqual(Array(4).fill({ what: 'index', kinds: ['farm_card_testing'] }));
    expect(check({ campaigns: [], activeFarmOf: () => null })).toEqual({ expected: 1, contradictions: Array(4).fill({ what: 'record', kinds: ['farm_card_testing'] }) });
    expect(check({ campaigns: [farm, { ...farm, operatorId: 'KOP-CCCCCCCCCCCCCCCC' }] }).contradictions).toEqual([{ what: 'operator', kinds: [] }]);
    expect(JSON.stringify(added)).not.toContain('kpr_');
    expect(w.rows('kya_behaviour')[0].runId).toBe(RUN);
  });
});
