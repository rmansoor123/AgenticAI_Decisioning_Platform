// seller plan S1 Task 5: the tables, on decisions written by hand.
import { describe, it, expect } from 'vitest';
import { decisionTable, duplicatesNoted, honestDetails, presentDetails, spreadOf } from '../score.js';

const seller = (cls, kind, country = 'US', bannedBefore = false) => ({ class: cls, kind, country, attributes: { bannedBefore } });
const TRUTHS = [seller('fraud', 'returning_banned'), seller('fraud', 'returning_banned', 'US', true), seller('fraud', 'shell_company', 'DE'),
  seller('honest', 'ordinary'), seller('honest', 'ordinary', 'DE'), seller('honest', 'typing_error', 'DE')];
const ACTIONS = ['APPROVE', 'REVIEW', 'REJECT', 'APPROVE', 'REVIEW', 'APPROVE'];
const results = ACTIONS.map(action => ({ action }));

describe('decisionTable', () => {
  const t = decisionTable(TRUTHS, results);
  it('counts every decision by class, with intervals', () => {
    expect(t.byClass.fraud).toMatchObject({ sellers: 3, approved: { count: 1, of: 3 }, toPerson: { count: 1 }, rejected: { count: 1 } });
    expect(t.byClass.honest).toMatchObject({ sellers: 3, approved: { count: 2 }, toPerson: { count: 1 }, rejected: { count: 0 } });
    const [low, high] = t.byClass.honest.approved.ci95;
    expect(low).toBeGreaterThan(0.2);
    expect(high).toBeLessThan(0.95);
  });
  it('shows US and other countries apart, for both classes', () => {
    expect(t.usAndOther).toMatchObject({ us: { fraud: { sellers: 2, approved: { count: 1 } }, honest: { sellers: 1, approved: { count: 1 } } }, other: { fraud: { sellers: 1, rejected: { count: 1 } }, honest: { sellers: 2, approved: { count: 1 } } } });
  });
  it('keeps the two sellers of a returning pair apart', () => {
    expect(t.byKind.returning_banned_earlier).toMatchObject({ sellers: 1, approved: { count: 1 } });
    expect(t.byKind.returning_banned_later).toMatchObject({ sellers: 1, toPerson: { count: 1 } });
    expect(t.byKind).not.toHaveProperty('returning_banned');
    expect(Object.values(t.byKind).reduce((n, k) => n + k.sellers, 0)).toBe(TRUTHS.length);
  });
  it('lists honest sellers only by country', () => {
    expect(t.honestNotApprovedByCountry).toMatchObject({ DE: { count: 1, of: 2 }, US: { count: 0, of: 1 } });
  });
  it('refuses lists of different length', () => {
    expect(() => decisionTable(TRUTHS, results.slice(1))).toThrow('differ in length');
  });
});

it('presentDetails: what approvals rest on, and what the match with itself changed', () => {
  const truths = ['US', 'DE', 'DE', 'US'].map(country => seller('honest', 'ordinary', country));
  const d = presentDetails(truths, [
    { action: 'APPROVE', withoutSelf: 'APPROVE', withoutDoubtful: 'REVIEW', intensity: 'COMPREHENSIVE', modelPoints: 10, bankPoints: -10, restsOn: ['format_only', 'looked_up'], loweredBy: ['format_only'] },
    { action: 'APPROVE', withoutSelf: 'APPROVE', withoutDoubtful: 'APPROVE', intensity: 'COMPREHENSIVE', modelPoints: 10, bankPoints: 15, restsOn: ['invented'], loweredBy: [] },
    { action: 'APPROVE', withoutSelf: 'APPROVE', withoutDoubtful: 'APPROVE', intensity: 'STANDARD', modelPoints: 16, bankPoints: -10, restsOn: ['claim', 'untrained_model'], loweredBy: ['claim'] },
    { action: 'REVIEW', withoutSelf: 'APPROVE', withoutDoubtful: 'REVIEW', intensity: 'COMPREHENSIVE', modelPoints: 10, bankPoints: 15, restsOn: ['invented'], loweredBy: ['invented'] },
  ]);
  expect(d.approvals).toMatchObject({ restOnInventedOrFormatOnly: { count: 2, of: 3 }, riskLoweredByInventedOrFormatOnly: { count: 1, of: 3 }, notApprovedWithoutThem: { count: 1, of: 3 }, byBasis: { claim: { count: 1 }, untrained_model: { count: 1 } } });
  expect(d.plansChosen).toEqual({ COMPREHENSIVE: 3, STANDARD: 1 });
  expect(d.riskModelPoints).toEqual({ lowest: 10, highest: 16 });
  expect(d.bankPoints).toEqual({ lowest: -10, highest: 15 });
  expect(d.bankLowersRisk).toMatchObject({ us: { count: 1, of: 2 }, other: { count: 1, of: 2 } });
  expect(d.selfMatch).toMatchObject({ changed: { count: 1, of: 4 }, withoutItToWithIt: { 'APPROVE -> REVIEW': 1 }, approvedWithoutIt: { count: 4, of: 4 } });
});

it('spreadOf: approvals per repetition, and sellers whose decision is not always the same', () => {
  const other = [...ACTIONS];
  other[0] = 'REVIEW';
  other[4] = 'APPROVE';
  expect(spreadOf(TRUTHS, [ACTIONS, ACTIONS, other, other])).toMatchObject({
    repetitions: 4, approved: { fraud: { min: 0, max: 1, mean: 0.5, of: 3 }, honest: { min: 2, max: 3, mean: 2.5, of: 3 } }, decisionChanges: { count: 2, of: 6 },
  });
});

it('honestDetails: share of sellers for each missing or contradicted check', () => {
  expect(honestDetails([{ missing: ['bank', 'identity'], contradicted: [] }, { missing: ['bank'], contradicted: ['sanctions'] }]))
    .toMatchObject({ missing: { bank: { count: 2, of: 2 }, identity: { count: 1, of: 2 } }, contradicted: { sanctions: { count: 1, of: 2 } } });
});

it('duplicatesNoted: by kind', () => {
  const noted = duplicatesNoted(TRUTHS, TRUTHS.map(t => ({ duplicateFound: t.attributes.bannedBefore })));
  expect(noted).toMatchObject({ returning_banned_later: { count: 1, of: 1 }, returning_banned_earlier: { count: 0, of: 1 }, ordinary: { count: 0, of: 2 } });
});
