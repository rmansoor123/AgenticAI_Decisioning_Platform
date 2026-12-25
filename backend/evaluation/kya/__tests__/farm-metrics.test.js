// plan K3 Task 7: what the farm evaluation counts, on hand-made episodes.
import { describe, it, expect } from 'vitest';
import { averagePrecisionOf, aucOf, farmMetrics, intervals, pickGrey, targetsOf } from '../farm-metrics.js';
import { KYA_BENCHMARK } from '../benchmark-config.js';
import { atHour, buys, episode, farm, goodEpisode, operator, people } from './helpers/farm-episodes.js';

const of = (episodes, config = 'all') => farmMetrics(Array.isArray(episodes) ? episodes : [episodes], { config });
const FARM = buys('farm_card_testing', 'g1', 5);
const HOME = buys('household', 'g2', 4);

describe('farms', () => {
  it('a false household farm lowers precision and is listed by its kind', () => {
    const m = of(episode(1, [...FARM, ...HOME], { farms: [farm(people('g1', 5)), farm(people('g2', 4))] }));
    expect(m.farms.precision).toMatchObject({ count: 1, of: 2, rate: 0.5 });
    expect(m.farms.wrong).toEqual({ false: { household: 1 }, mixed: {} });
    expect(m.farms.recall).toMatchObject({ count: 1, of: 1, rate: 1 });
  });
  it('at least 80 % of the members are of one malicious group, or the farm is mixed; two farms in one are mixed too', () => {
    const second = buys('farm_scalping', 'g3', 5);
    const farms = [farm([...people('g1', 4), 'g2-0'])];
    expect(of(episode(1, [...FARM, ...HOME], { farms })).farms.precision).toMatchObject({ count: 1, of: 1 });
    expect(of(episode(1, [...FARM, ...HOME], { farms: [farm([...people('g1', 3), 'g2-0'])] })).farms).toMatchObject({ precision: { count: 0, of: 1 }, recall: { count: 0, of: 1 }, wrong: { false: {}, mixed: { household: 1 } } });
    expect(of(episode(1, [...FARM, ...second], { farms: [farm([...people('g1', 3), ...people('g3', 3)])] })).farms.wrong).toEqual({ false: {}, mixed: { several_farms: 1 } });
  });
  it('nothing found is no precision, not a perfect one; no malicious group is no recall', () => {
    expect(of(episode(1, FARM)).farms).toMatchObject({ precision: { count: 0, of: 0, rate: null, ci95: null }, recall: { count: 0, of: 1, rate: 0 } });
    expect(of(episode(1, HOME)).farms.recall).toMatchObject({ count: 0, of: 0, rate: null });
  });
  it('the time to detection runs from the group\'s first purchase to the tick that first named one of its people', () => {
    const checkouts = [...buys('farm_card_testing', 'g1', 5, i => ({ ts: new Date(atHour(10 + i)).toISOString() })), ...HOME];
    const f = farm(people('g1', 5), { hour: 14 });
    f.members.add('g2-0'); f.namedAt.set('g2-0', atHour(11)); f.firstFoundMs = atHour(11);
    expect(of(episode(1, checkouts, { farms: [f] })).farms.perKind.farm_card_testing).toMatchObject({ recall: { count: 1, of: 1 }, minutesToDetection: { p50: 240, p90: 240, max: 240, n: 1 } });
  });
  it('the traffic of the plan below is apart: its farms count in no rate', () => {
    const m = of(episode(1, [...FARM, ...buys('base', null, 3, i => ({ base: i ? 'allow' : 'refuse' }))], { farms: [farm(people('base', 3))] }));
    expect(m.farms.precision.of).toBe(0);
    expect(m.base).toMatchObject({ checkouts: 3, farms: 1, actions: { refuse: 1, allow: 2 } });
    expect(m.lookalikes.honest.checkouts).toBe(0);
  });
});

describe('honest people', () => {
  const rows = [...buys('office', 'g2', 6, i => ({ farm: i === 0, band: i < 2 ? 'grey' : 'low' })), ...buys('busy_agent', 'g4', 4, i => (i ? {} : { base: 'review', band: 'grey' })), ...buys('normal', null, 10), ...FARM];
  const m = () => of(episode(1, rows, { farms: [farm(people('g2', 3))], operators: [operator({ score: 60, charges: { rep_farm_active: 1 } })] }));
  it('are counted two ways: checkouts of the people named, and of every group that has one', () => {
    expect(m().lookalikes.perKind.office).toMatchObject({ checkouts: 6, groups: 1, ofFlaggedPeople: { count: 3, of: 6, rate: 0.5 }, ofTouchedGroups: { count: 6, of: 6, rate: 1 } });
    expect(m().lookalikes.honest.ofTouchedGroups).toMatchObject({ count: 6, of: 20 });
  });
  it('raised by the farm, by the model and by either; a checkout that is under review already is not raised', () => {
    expect(m().lookalikes.perKind.office).toMatchObject({ raisedByFarm: { count: 1 }, raisedByModel: { count: 2 }, raised: { count: 2, of: 6 } });
    expect(m().lookalikes.perKind.busy_agent.raised.count).toBe(0);
    expect(m().lookalikes.all.raised).toMatchObject({ count: 2, of: 10 });      // ordinary shoppers are no lookalikes
    expect(of(episode(1, rows), 'rules').lookalikes.all).toMatchObject({ raisedByFarm: null, raisedByModel: null, raised: { count: 0, of: 10 } });
  });
  it('the points their operators lost, of operators without a farm', () => {
    const honest = buys('office', 'g2', 6, { operatorId: 'KOP-B' });
    const m2 = of(episode(1, [...FARM, ...buys('office', 'g5', 3), ...honest], { operators: [operator({ class: 'malicious_farm_and_honest', score: 20 }), operator({ operatorId: 'KOP-B', score: 60 })] }));
    expect(m2.lookalikes.perKind.office.operators).toEqual({ withoutFarm: 1, losingPoints: 1, pointsLost: 40 });
  });
});

describe('money', () => {
  const mixed = buys('farm_scalping', 'g1', 5, i => [{ base: 'refuse' }, { base: 'review' }, { farm: true }, {}, { approved: false }][i]);
  it('fraud is refused, reviewed, stepped up or untouched; what the issuer declined is apart; a step-up stops the simulated share', () => {
    const m = of(episode(1, [...mixed, ...buys('office', 'g2', 4, i => ({ farm: i === 0 }))])).money;
    expect(m.fraud).toMatchObject({ approvedUsd: 40, declinedByIssuer: { checkouts: 1, usd: 10 }, refused: { checkouts: 1, usd: 10 }, reviewed: { checkouts: 1, usd: 10 }, steppedUp: { checkouts: 1, usd: 10 }, untouched: { checkouts: 1, usd: 10 } });
    expect(m.fraud.stoppedUpperEstimate).toMatchObject({ count: 18, of: 40, rate: 0.45 });
    expect(m.honest).toMatchObject({ approvedUsd: 40, steppedUp: { checkouts: 1, usd: 10 }, lostToStepUpUsd: 0.5 });
    expect(m.basis).toContain('simulated');
  });
  it('without the farm and the model only the rules act', () => {
    expect(of(episode(1, mixed), 'rules').money.fraud).toMatchObject({ steppedUp: { checkouts: 0 }, stoppedUpperEstimate: { count: 10, of: 40 }, stoppedLowerEstimate: { count: 10, of: 40 } });
  });
});

describe('two estimates of what a step-up stops', () => {
  it('a buyer with a card of their own passes most confirmations; only card testing uses stolen cards; split by kind', () => {
    const rows = [...buys('farm_card_testing', 'g1', 2, { farm: true }), ...buys('farm_reselling', 'g2', 2, { farm: true }), ...buys('farm_scalping', 'g3', 1, { base: 'refuse' }), ...buys('farm_promo_abuse', 'g4', 1)];
    const { fraud } = of(episode(1, rows)).money;
    expect(fraud.stoppedUpperEstimate).toMatchObject({ count: 42, of: 60 });       // 4 x 8 + 10
    expect(fraud.stoppedLowerEstimate).toMatchObject({ count: 27, of: 60 });       // 2 x 8 + 2 x 0.5 + 10
    expect(fraud.perKind.farm_card_testing).toMatchObject({ stoppedUpperEstimate: { count: 16, of: 20 }, stoppedLowerEstimate: { count: 16, of: 20 } });
    expect(fraud.perKind.farm_reselling).toMatchObject({ stoppedUpperEstimate: { count: 16, of: 20 }, stoppedLowerEstimate: { count: 1, of: 20 } });
    expect(fraud.perKind.farm_scalping).toMatchObject({ stoppedUpperEstimate: { count: 10 }, stoppedLowerEstimate: { count: 10 } });
    expect(fraud.perKind.farm_promo_abuse.stoppedUpperEstimate).toMatchObject({ count: 0, of: 10 });
  });
});

describe('the model', () => {
  it('is measured per checkout and per kind; a configuration without it has none', () => {
    const e = episode(1, [...buys('farm_reselling', 'g1', 4, i => ({ score: 0.6 + i / 10, band: i > 1 ? 'grey' : 'low' })), ...buys('office', 'g2', 4, { score: 0.2 })]);
    expect(of(e).model).toMatchObject({ auc: { value: 1, ci95: null }, averagePrecision: { value: 1, ci95: null }, recall: { count: 2, of: 4 }, precision: { count: 2, of: 2 }, perFarmKind: { farm_reselling: { count: 2, of: 4 } } });
    expect(of(e, 'rules_farms').model).toBeNull();
  });
  it('AUC and average precision have intervals by seed, the same every time', () => {
    const e = (seed, good) => episode(seed, [...buys('farm_reselling', 'g1', 4, i => ({ score: i < good ? 0.9 : 0.1 })), ...buys('office', 'g2', 6, i => ({ score: i / 10 }))]);
    const { auc, averagePrecision } = of([e(1, 4), e(2, 2), e(3, 3)]).model;
    for (const m of [auc, averagePrecision]) { expect(m.ci95[0]).toBeLessThan(m.value); expect(m.ci95[1]).toBeGreaterThan(m.value); }
    expect(auc.value).toBe(aucOf([...Array(9).fill(0.9), ...Array(3).fill(0.1)], [1, 2, 3].flatMap(() => [0, 0.1, 0.2, 0.3, 0.4, 0.5])));
    expect(of([e(1, 4), e(2, 2), e(3, 3)]).model.auc).toEqual(auc);
  });
  it('AUC and average precision with ties, and none without both classes', () => {
    expect([aucOf([1, 2], [0, 1]), aucOf([1], [])]).toEqual([0.875, null]);
    expect([averagePrecisionOf([3, 1], [2]), averagePrecisionOf([], [1])]).toEqual([0.8333, null]);
  });
  it('the band is the smallest score within both limits, as the trainer picks it', () => {
    const many = Array.from({ length: 1000 }, (_, i) => i / 10000);
    expect(pickGrey([...many, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95], [0.2])).toBe(0.5001);
    expect(pickGrey(many, [0.7])).toBe(0.7001);
    expect(pickGrey([1], [1])).toBe(1.0001);
  });
});

describe('reputation', () => {
  it('scores by class, wrong recommendations and charges as events', () => {
    const operators = [operator({ score: 30, recommended: true, charges: { rep_farm_active: 2 } }), operator({ class: 'sloppy', state: 'unrated', score: null }), operator({ class: 'malicious_farm_only', score: 20, recommended: true, charges: { rep_farm_active: 1 } }), operator({ class: 'malicious_farm_and_honest', score: 60 })];
    const r = of(episode(1, FARM, { operators })).reputation;
    expect(r.perClass.benign).toMatchObject({ operators: 1, rated: 1, scores: [30], recommended: 1 });
    expect(r.perClass.sloppy).toMatchObject({ operators: 1, rated: 0, unrated: 1, scores: [], recommended: 0 });
    expect(Object.keys(r.perClass)).toEqual(expect.arrayContaining(['malicious_farm_only', 'malicious_farm_and_honest', 'malicious_base']));
    expect(r.wrongRecommendations).toMatchObject({ count: 1, of: 1 });   // class benign alone: the others would water it down
    expect(r.recommendationsBeside).toMatchObject({ benign_base: { count: 0, of: 0, rate: null }, sloppy: { count: 0, of: 1 } });
    expect(r.farmCharges).toEqual({ events: 3, onMalicious: 1, onOthers: 2 });
  });
});

describe('a count of 0', () => {
  it('has the exact upper bound beside it: 0 of 30 still allows about 1 in 10; an amount of money has none', () => {
    const operators = Array.from({ length: 30 }, () => operator());
    const m = of(episode(1, FARM, { operators }));
    expect(m.reputation.wrongRecommendations).toMatchObject({ count: 0, of: 30, upper95: 0.095 });
    expect(m.farms.precision).not.toHaveProperty('upper95');
    expect(m.farms.recall).toMatchObject({ count: 0, of: 1, upper95: 0.95 });
    expect(m.money.fraud.stoppedUpperEstimate).not.toHaveProperty('upper95');
  });
});

describe('intervals and targets', () => {
  it('seeds are drawn again, the same way every time; one seed has no interval', () => {
    const ci = intervals(6);
    const counts = [[8, 8], [7, 8], [4, 8], [6, 8], [5, 8], [8, 8]];
    const [lo, hi] = ci(counts);
    expect(ci(counts)).toEqual(intervals(6)(counts));
    expect(lo).toBeGreaterThan(0.5); expect(lo).toBeLessThan(38 / 48); expect(hi).toBeGreaterThan(38 / 48); expect(hi).toBeLessThan(1);
    expect(ci(counts.map(() => [8, 8]))).toEqual([1, 1]);
    expect(ci(counts.map(() => [0, 0]))).toBeNull();
    expect(intervals(1)([[1, 2]])).toBeNull();
  });
  it('four targets, each against the point value; a missing value is not met', () => {
    const good = of([goodEpisode(1), goodEpisode(2)]);
    expect(targetsOf(good).map(t => [t.id, t.met])).toEqual([['farm_precision', true], ['farm_recall', true], ['lookalikes_raised', true], ['fraud_money_stopped', true]]);
    expect(targetsOf(good)[3]).toMatchObject({ value: good.money.fraud.stoppedUpperEstimate.count, target: 0, comparedWith: 'rules', estimate: 'upper', trivial: true, reason: expect.stringContaining('nothing') });
    const refused = of(episode(1, buys('farm_scalping', 'g1', 5, { base: 'refuse' })));
    expect(targetsOf(refused)[3]).toMatchObject({ value: 50, target: 50, met: true, trivial: false });
    const none = targetsOf(of(episode(1, HOME)));
    expect(none.map(t => t.met)).toEqual([false, false, true, true]);
    expect(targetsOf(of(episode(1, [...FARM, ...HOME], { farms: [farm(people('g1', 5)), farm(people('g2', 4))] })))[0]).toMatchObject({ value: 0.5, target: 0.9, met: false });
  });
  it('every seed is listed with its counts, and no key of a person or an operator is in the result', () => {
    const m = of([goodEpisode(1), goodEpisode(2)]);
    expect(m.perSeed).toEqual([1, 2].map(seed => ({ seed, farms: 1, right: 1, maliciousGroups: 1, found: 1, lookalikeCheckouts: 6, lookalikesRaised: 0, fraudUsd: 50, stoppedUpperUsd: 40, stoppedLowerUsd: 40 })));
    expect(JSON.stringify(m)).not.toMatch(/g1-|KOP-/);
  });
});

describe('the configuration', () => {
  it('names four free configurations and the plan\'s seeds, and cannot be changed', () => {
    expect(Object.keys(KYA_BENCHMARK.configurations)).toEqual(['rules', 'rules_farms', 'rules_model', 'all']);
    expect(Object.isFrozen(KYA_BENCHMARK.configurations.all)).toBe(true);
  });
});
