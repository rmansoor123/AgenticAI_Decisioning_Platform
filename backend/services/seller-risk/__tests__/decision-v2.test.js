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
const v2 = (blocked, groupPartial = false, checks = GOOD) => honestDecisionV2({ checks, isCompany: true, links: { blocked, groupPartial } });
const note = (reason) => ({ check: 'links', reason });

describe('honestDecisionV2', () => {
  it('a link to a blocked seller asks a person and never rejects', () => {
    expect(honestDecision({ checks: GOOD, isCompany: true }).action).toBe('APPROVE');
    const d = v2('linked_to_blocked');
    expect(d).toMatchObject({ version: 'seller-honest-v2', action: 'REVIEW', reasons: ['linked_to_blocked'], notes: [], links: { blocked: 'linked_to_blocked', groupPartial: false } });
    expect(describeDecision(d)).toEqual([expect.stringMatching(/not proof, a person must check it/)]);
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
    for (const input of [undefined, null, {}]) expect(honestDecisionV2(input)).toMatchObject({ action: 'REVIEW', links: { blocked: 'unavailable', groupPartial: true } });
  });
  it('without a finding it is v1, for every simulated seller; v1 knows no links', () => {
    for (const seed of [3, 7]) {
      const plan = planSellers({ seed, count: 100 });
      const provider = createSimulatedProvider({ plan, seed });
      for (const { sellerData, truth } of plan.sellers) {
        const input = { checks: CHECKS.map(c => provider.check(c, sellerData.sellerId, plan.runId)), isCompany: truth.isCompany };
        const first = honestDecision(input);
        expect(first.version).toBe('seller-honest-v1');
        expect(honestDecision({ ...input, links: { blocked: 'linked_to_blocked', groupPartial: true } })).toEqual(first);
        expect(honestDecisionV2({ ...input, links: { blocked: 'none', groupPartial: false } })).toEqual({ ...first, version: 'seller-honest-v2', links: { blocked: 'none', groupPartial: false } });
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
    for (const x of [null, undefined, 'x', { status: 'unavailable', blocked: null }]) expect(linkAnswerOf(x)).toEqual({ blocked: 'unavailable', groupPartial: true });
  });
});

describe('assessSeller with links', () => {
  const run = (over) => assessSeller({ sellerData: { sellerId: 'S' }, evidence: [], screenPerson: async () => null, findDuplicates: async () => [], now: () => 0, limitMs: 40, ...over });
  const done = { status: 'done', blocked: 'linked_to_blocked', groupPartial: false, links: [{ sellerId: 'OTHER' }] };
  it('takes the answer, not the assessment; without links it is v1', async () => {
    expect(await run({ links: Promise.resolve(done) })).toMatchObject({ version: 'seller-honest-v2', reasons: ['linked_to_blocked', 'required_check_missing'], links: { blocked: 'linked_to_blocked', groupPartial: false } });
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
