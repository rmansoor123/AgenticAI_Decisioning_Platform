// seller verification Task 3: answers of outside checks in the honest assessment, made at onboarding, and what the page is told of them.
import { describe, it, expect } from 'vitest';
import { assessSeller } from '../../assess.js';
import { checkResult, unknownResult } from '../../checks/result.js';
import { honestAssessmentView } from '../../view.js';

const KEY = 'ab'.repeat(32), AT = '2026-12-26T12:00:00.000Z';
const SELLER = Object.freeze({ sellerId: 'SLR-1', name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', routingNumber: '110000000', accountNumber: '1111222233', country: 'US' });
const provider = (check, outcome = 'confirmed', reason = 'verified', over = {}) => checkResult({ check, outcome, reason, basis: 'provider', source: check === 'bank' ? 'plaid' : 'stripe-identity', simulated: false, checkedAt: AT, facts: check === 'bank' ? { ownershipMatch: true } : { nameMatch: true }, ...over });
const NOT_RUN = ['identity', 'bank'].map(c => unknownResult(c, 'not_run'));
const TOOL = { identity: 'verify_identity', bank: 'verify_bank_account' };
const said = (check, data) => ({ source: TOOL[check], success: true, data });
const EVIDENCE = {
  none: [], failed: [{ source: 'verify_identity', success: false }],
  'only the format': [said('identity', { documentNumber: SELLER.documentNumber, verified: true, source: 'format-validation' })],
};
const assess = (over = {}) => assessSeller({ sellerData: SELLER, evidence: [], screenPerson: async () => null, findDuplicates: async () => [], now: () => Date.parse(AT), ...over });
const of = (a, check) => a.checks.filter(c => c.check === check).map(c => `${c.outcome}/${c.reason}`);
const stored = (a) => JSON.parse(JSON.stringify(a));
const view = (a, seller = SELLER, key = KEY) => honestAssessmentView({ ...seller, honestAssessment: stored(a) }, { key });

describe('assessSeller with verified', () => {
  it.each(Object.entries(EVIDENCE))('%s: nothing, not_run and every unknown answer leave it byte for byte as it was', async (_name, evidence) => {
    for (const links of [undefined, null]) {
      const today = JSON.stringify(await assess({ evidence, links }));
      const others = [undefined, null, 'x', [], NOT_RUN, [unknownResult('bank', 'simulated_source', { source: 'plaid', checkedAt: AT })], [unknownResult('identity', 'unavailable')], Promise.reject(new Error('x'))];
      for (const verified of others) expect(JSON.stringify(await assess({ evidence, links, verified, hashKey: KEY }))).toBe(today);
    }
  });
  it('a confirmed or contradicted answer takes the place of the unknown one', async () => {
    const evidence = EVIDENCE['only the format'];
    const a = await assess({ evidence, verified: [provider('identity'), provider('bank', 'contradicted', 'mismatch', { facts: {} })], hashKey: KEY });
    expect([of(a, 'identity'), of(a, 'bank')]).toEqual([['confirmed/verified'], ['contradicted/mismatch']]);
    expect(a.contradicted).toEqual([{ check: 'bank', reason: 'mismatch' }]);
    expect(a.missing.map(m => m.check)).not.toContain('identity');
    expect(a.verification.checksBefore).toEqual((await assess({ evidence })).checks);
    expect(JSON.stringify(a)).not.toMatch(/Ann|Invented|P94837201|1111222233|110000000/);
    expect(view(a).honest).toMatchObject({ action: 'REVIEW', contradicted: a.contradicted });
  });
  it('a contradiction found otherwise is never hidden by a confirmation', async () => {
    const sellerData = { ...SELLER, routingNumber: '110000001' };
    const evidence = [said('bank', { routingNumber: sellerData.routingNumber, accountNumber: SELLER.accountNumber, country: 'US', source: 'aba-checksum' })];
    const before = await assess({ sellerData, evidence });
    const own = { ...before.checks.find(c => c.check === 'bank') };
    expect(own).toMatchObject({ outcome: 'contradicted', reason: 'malformed' });
    const a = await assess({ sellerData, evidence, verified: [provider('bank')], hashKey: KEY });
    expect(of(a, 'bank')).toEqual(['contradicted/malformed', 'confirmed/verified']);
    expect(a.contradicted).toEqual([{ check: 'bank', reason: 'malformed' }]);
    expect(view(a, sellerData).honest.contradicted).toEqual(a.contradicted);
  });
  it('takes only a real provider and only the two checks that one can answer', async () => {
    const today = JSON.stringify(await assess());
    const simulated = provider('bank', 'confirmed', 'verified', { source: 'seller-simulator', simulated: true });
    const other = checkResult({ check: 'business', outcome: 'confirmed', reason: 'registered', basis: 'provider', source: 'plaid', simulated: false, checkedAt: AT, facts: { statusKnown: true } });
    expect(JSON.stringify(await assess({ verified: [simulated, other, { check: 'bank', outcome: 'confirmed' }, null], hashKey: KEY }))).toBe(today);
  });
});

describe('an answer counts on the page only for the details stated now', () => {
  const both = () => assess({ verified: [provider('identity'), provider('bank')], hashKey: KEY });
  const shown = (v, check) => v.honest.checks.filter(c => c.check === check).map(c => `${c.outcome}/${c.reason}`);
  it('the same details: shown as stored', async () => {
    const v = view(await both());
    expect([shown(v, 'identity'), shown(v, 'bank')]).toEqual([['confirmed/verified'], ['confirmed/verified']]);
    expect(v.honest).not.toHaveProperty('verificationDropped');
    expect(JSON.stringify(v)).not.toMatch(/slv_|checksBefore/);
  });
  it('another account: the bank answer is gone, the identity stays, and the decision is made again', async () => {
    const v = view(await both(), { ...SELLER, accountNumber: '9999222233' });
    expect([shown(v, 'identity'), shown(v, 'bank')]).toEqual([['confirmed/verified'], ['unknown/not_run']]);
    expect(v.honest).toMatchObject({ action: 'REVIEW', verificationDropped: [{ check: 'bank', finding: 'confirmed' }] });
    expect(v.honest.missing).toContainEqual({ check: 'bank', reason: 'not_run' });
  });
  it('a contradiction about other details is gone too', async () => {
    const a = await assess({ verified: [provider('bank', 'contradicted', 'mismatch', { facts: {} })], hashKey: KEY });
    expect(view(a, { ...SELLER, accountNumber: '9999222233' }).honest.contradicted).toEqual([]);
  });
  it.each([
    ['another name', { ...SELLER, name: 'Bea Invented' }, KEY], ['marked as simulated', { ...SELLER, simulated: true }, KEY], ['another seller', { ...SELLER, sellerId: 'SLR-2' }, KEY],
    ['no key', SELLER, null], ['another key', SELLER, 'cd'.repeat(32)],
  ])('%s: none counts', async (_name, seller, key) => {
    const v = view(await both(), seller, key);
    expect([shown(v, 'identity'), shown(v, 'bank'), v.honest.verificationDropped?.map(d => d.check)]).toEqual([['unknown/not_run'], ['unknown/not_run'], ['identity', 'bank']]);
  });
  it('made without a key it never counts', async () => {
    expect(view(await assess({ verified: [provider('bank')] })).honest.verificationDropped).toEqual([{ check: 'bank', finding: 'confirmed' }]);
  });
  it('a stored row whose parts do not fit each other is unreadable', async () => {
    const a = stored(await both());
    for (const verification of [{}, null, 'x', { ...a.verification, results: [] }, { ...a.verification, checksBefore: [] }]) expect(view({ ...a, verification })).toMatchObject({ honest: null, unreadable: true });
    expect(view({ ...a, renewedAt: 'yesterday' })).toMatchObject({ honest: null, unreadable: true });
  });
});
