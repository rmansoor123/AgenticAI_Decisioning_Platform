// seller plan S2 Task 4: v2 of the honest decision, v1 plus the answer about links; and how assessSeller takes that answer.
import { describe, it, expect } from 'vitest';
import { assessSeller } from '../assess.js';
import { checkResult } from '../checks/result.js';
import { describeDecision, honestDecision, honestDecisionV2, linkAnswerOf } from '../decision.js';
import { planSellers } from '../simulator/plan.js';
import { createSimulatedProvider } from '../simulator/provider.js';
import { CHECKS } from '../checks/result.js';

const ok = (check, reason) => checkResult({ check, outcome: 'confirmed', reason, basis: 'provider', source: 'x', simulated: false, checkedAt: '2026-12-25T12:00:00.000Z', facts: { ownershipMatch: true, listLoaded: true, personScreened: true, statusKnown: true } });
const GOOD = [ok('identity', 'verified'), ok('business', 'registered'), ok('sanctions', 'not_listed'), ok('bank', 'verified')];
const AT = '2026-12-25T12:00:00.000Z';
const v2 = (blocked, groupPartial = false, over = {}) => honestDecisionV2({ checks: GOOD, isCompany: true, links: { blocked, groupPartial, notCompared: false, missing: false, at: AT, ...over } });
const note = (reason) => ({ check: 'links', reason });

describe('honestDecisionV2', () => {
  it('a link to a blocked seller asks a person and never rejects', () => {
    expect(honestDecision({ checks: GOOD, isCompany: true }).action).toBe('APPROVE');
    const d = v2('linked_to_blocked');
    expect(d).toMatchObject({ version: 'seller-honest-v2', action: 'REVIEW', reasons: ['linked_to_blocked'], notes: [], links: { blocked: 'linked_to_blocked', groupPartial: false, notCompared: false, missing: false, at: AT } });
    expect(describeDecision(d)).toEqual([expect.stringMatching(/not proof, a person must check it\. It holds for the time when the links were read\.$/)]);
    expect(v2('linked_to_blocked', true).notes).toEqual([note('group_partial')]);
  });
  it('anything else is a note and changes nothing', () => {
    const notes = [['none', false, []], ['none', true, ['group_partial']], ['near_blocked', false, ['near_blocked']], ['near_blocked', true, ['near_blocked', 'group_partial']], ['unavailable', true, ['unavailable']], ['off', true, ['off']], ['odd', false, ['unavailable']], [undefined, undefined, ['unavailable']]];
    for (const [blocked, part, reasons] of notes) {
      const d = v2(blocked, part);
      expect([blocked, d.action, d.reasons, d.notes]).toEqual([blocked, 'APPROVE', [], reasons.map(note)]);
      expect(describeDecision(d)).toEqual(reasons.map(() => expect.stringMatching(/^Noted, not decisive: (?!.*undefined).+\.$/)));
      expect(Object.isFrozen(d) && Object.isFrozen(d.notes) && Object.isFrozen(d.links)).toBe(true);
    }
    expect(describeDecision(v2('none', true))).toEqual(['Noted, not decisive: the wider circle of linked sellers could not be read completely.']);
    for (const input of [undefined, null, {}]) expect(honestDecisionV2(input)).toMatchObject({ action: 'REVIEW', links: { blocked: 'unavailable', groupPartial: true, notCompared: true, missing: true, at: null } });
  });
  it('sellers that were not read or are gone are noted, unless the whole answer is missing', () => {
    expect(v2('none', false, { notCompared: true }).notes).toEqual([note('not_all_compared')]);
    expect(v2('none', false, { missing: true }).notes).toEqual([note('sellers_missing')]);
    expect(v2('linked_to_blocked', true, { notCompared: true, missing: true }).notes).toEqual(['not_all_compared', 'group_partial', 'sellers_missing'].map(note));
    expect(v2('off', true, { notCompared: true, missing: true }).notes).toEqual([note('off')]);
    expect(v2('none', false, { notCompared: undefined }).notes).toEqual([note('not_all_compared')]);
    expect(describeDecision(v2('none', false, { notCompared: true, missing: true })).join()).toMatch(/not been read for comparison yet.*no longer stored/);
    const d = v2('none', false, { notCompared: true });
    expect(honestDecisionV2({ checks: GOOD, isCompany: true, links: JSON.parse(JSON.stringify(d.links)) })).toEqual(d);
  });
  it('without a finding it is v1, for every simulated seller; v1 knows no links', () => {
    const none = { blocked: 'none', groupPartial: false, notCompared: false, missing: false, at: AT };
    for (const seed of [3, 7]) {
      const plan = planSellers({ seed, count: 100 });
      const provider = createSimulatedProvider({ plan, seed });
      for (const { sellerData, truth } of plan.sellers) {
        const input = { checks: CHECKS.map(c => provider.check(c, sellerData.sellerId, plan.runId)), isCompany: truth.isCompany };
        const first = honestDecision(input);
        expect(first.version).toBe('seller-honest-v1');
        expect(honestDecision({ ...input, links: { blocked: 'linked_to_blocked', groupPartial: true } })).toEqual(first);
        expect(honestDecisionV2({ ...input, links: none })).toEqual({ ...first, version: 'seller-honest-v2', links: none });
      }
    }
  });
  it('what a link assessment says', () => {
    const of = (over) => { const { blocked, groupPartial } = linkAnswerOf({ status: 'done', blocked: null, groupPartial: false, ...over }); return [blocked, groupPartial]; };
    expect(of({})).toEqual(['none', false]);
    expect(of({ groupPartial: undefined })).toEqual(['none', true]);
    expect(of({ blocked: 'near_blocked' })).toEqual(['near_blocked', false]);
    expect(of({ blocked: undefined })).toEqual(['unavailable', false]);
    expect(of({ status: 'off', groupPartial: true })).toEqual(['off', true]);
    for (const x of [null, undefined, 'x']) expect(linkAnswerOf(x)).toEqual({ blocked: 'unavailable', groupPartial: true, notCompared: true, missing: true, at: null });
    const rest = (over) => { const { notCompared, missing, at } = linkAnswerOf({ status: 'done', blocked: null, groupPartial: false, notCompared: 0, notComparedMore: false, missing: 0, at: AT, ...over }); return [notCompared, missing, at]; };
    expect(rest({})).toEqual([false, false, AT]);
    for (const over of [{ notCompared: 1 }, { notComparedMore: true }, { notCompared: null }, { notComparedMore: undefined }]) expect(rest(over)[0]).toBe(true);
    expect(rest({ missing: 1 })[1]).toBe(true);
  });
});

describe('assessSeller with links', () => {
  const run = (over) => assessSeller({ sellerData: { sellerId: 'S' }, evidence: [], screenPerson: async () => null, findDuplicates: async () => [], now: () => 0, limitMs: 40, ...over });
  const done = { status: 'done', at: AT, blocked: 'linked_to_blocked', groupPartial: false, links: [{ sellerId: 'OTHER' }] };
  it('takes the answer, not the assessment; without links it is v1', async () => {
    expect(await run({ links: Promise.resolve(done) })).toMatchObject({ version: 'seller-honest-v2', reasons: ['linked_to_blocked', 'required_check_missing'], links: { blocked: 'linked_to_blocked', groupPartial: false, at: AT } });
    expect(JSON.stringify(await run({ links: done }))).not.toContain('OTHER');
    const v1 = await run({});
    expect(v1.version).toBe('seller-honest-v1');
    expect(v1).not.toHaveProperty('links');
  });
  it('links that come too late, fail or are missing are unavailable, and the limit stays what it was', async () => {
    const never = () => new Promise(() => {});
    const start = performance.now();
    // everything hangs at once: one limit, not two
    expect((await run({ links: never(), findDuplicates: never, screenPerson: never })).links.blocked).toBe('unavailable');
    expect(performance.now() - start).toBeLessThan(75);
    for (const links of [Promise.reject(new Error('x')), null]) expect((await run({ links })).notes).toContainEqual(note('unavailable'));
  });
});
