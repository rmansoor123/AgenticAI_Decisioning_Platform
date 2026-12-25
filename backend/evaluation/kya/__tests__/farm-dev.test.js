// plan K3 Task 2b: what the development measurements count, on hand-made farms, and the seeds they refuse.
import { describe, it, expect } from 'vitest';
import { DEVELOPMENT_SEEDS, CONFIRMATION_SEEDS, assertDevelopmentSeeds, farmsOverTime, judge, labelOf, labelledRowsOf, loadRuleConfigs, main, neighboursOf, summaryOf, tableOf } from '../farm-dev.js';
import { KYA_EVAL_ANCHOR } from '../seeds.js';
import { farmConfigOf } from '../../../agents/core/agent-identity/farm-detect.js';
import { keyOf, rowsOf } from '../../../agents/core/agent-identity/__tests__/behaviour-helpers.js';

const at = (hours) => new Date(Date.parse(KYA_EVAL_ANCHOR) + hours * 3600e3).toISOString();
/** `n` people of one group with one checkout each, at hour 10. */
const labelled = (kind, groupId, n, tag = groupId ?? kind) => rowsOf(tag, n, i => ({ principal: `${tag}${i}` })).map(row => ({ row: { ...row, ts: at(10) }, kind, groupId }));
const farmOf = (...members) => ({ operatorId: 'KOP-A', members: new Set(members.map(m => keyOf('principal', m))), families: new Set(['testing']), firstFoundMs: Date.parse(at(12)) });
const people = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i}`);

describe('the seeds', () => {
  it('only the development seeds, or exactly for the confirmation those of it', () => {
    expect([DEVELOPMENT_SEEDS[0], DEVELOPMENT_SEEDS.at(-1), CONFIRMATION_SEEDS[0], CONFIRMATION_SEEDS.at(-1)]).toEqual([2200, 2239, 2300, 2339]);
    expect(assertDevelopmentSeeds([2200, 2239])).toEqual([2200, 2239]);
    for (const seeds of [[], [2200, 2200], [2300], [2199], [3101], [3301], [3501]]) expect(() => assertDevelopmentSeeds(seeds)).toThrow('seed_not_for_development');
    expect(() => assertDevelopmentSeeds([2200], { confirm: true })).toThrow('seed_not_for_development');
  });
  it('the command refuses them too, and takes no options for the confirmation', async () => {
    await expect(main(['--seeds', '3101-3106'])).rejects.toThrow('seed_not_for_development');
    await expect(main(['--seeds', '2300-2339'])).rejects.toThrow('seed_not_for_development');
    await expect(main(['--confirm', '--sensitivity'])).rejects.toThrow('confirm_takes_no_options');
  });
});

describe('what is counted', () => {
  const rows = [...labelled('farm_scalping', 'g1', 5), ...labelled('farm_reselling', 'g2', 4), ...labelled('office', 'g3', 6), ...labelled('normal', null, 2), ...labelled('base', null, 3)];
  const of = (...farms) => summaryOf([judge(rows, farms)]);
  it('a farm is right when at least 80 % of its members belong to one malicious group', () => {
    const s = of(farmOf(...people('g1', 4), 'g30'));
    expect(s).toMatchObject({ farms: 1, right: 1, precision: 1, malicious: 2, found: 1, recall: 0.5, memberPrecision: 0.8, honestFlagged: 1 });
    expect(s.perKind.farm_scalping).toMatchObject({ groups: 1, found: 1, memberRecall: 0.8, hoursP50: 2, touched: 1 });
    expect(of(farmOf(...people('g1', 3), 'g30'))).toMatchObject({ farms: 1, right: 0, precision: 0, found: 0 });
  });
  it('a farm of two malicious groups finds neither when they are mixed', () =>
    expect(of(farmOf(...people('g1', 3), ...people('g2', 3)))).toMatchObject({ right: 0, found: 0, memberPrecision: 1 }));
  it('honest groups are charged with all their flagged people, by kind', () => {
    const s = of(farmOf(...people('g1', 5)), farmOf(...people('g3', 3)));
    expect(s).toMatchObject({ farms: 2, right: 1, precision: 0.5, honestCheckouts: 8, honestFlagged: 3, honestTouched: 6, honestTouchedShare: 0.75 });   // the whole group of a flagged person: its other checkouts are linked to a farm
    expect(tableOf(s)).toContain('checkouts of touched honest groups 6/8 (0.75)');
    expect(s.perKind.office).toEqual({ groups: 1, touched: 1, checkouts: 6, flaggedCheckouts: 3 });
    expect(tableOf(s)).toContain('| office | 1 | - |');
  });
  it('rows of the plan below are apart, and nothing found is no precision', () => {
    expect(of(farmOf(...people('base', 3)))).toMatchObject({ farms: 0, baseFarms: 1, precision: null, honestFlagged: 0, recall: 0 });
  });
});

describe('the farms of successive ticks', () => {
  it('are one farm when they share a member, with every member ever named and the first time it was found', () => {
    const { farm, behaviour } = loadRuleConfigs();
    const buy = (from, hours) => rowsOf(`t${from}`, 12, i => ({ principal: `p${from + (i % 4)}`, instrument: `i${from}-${i}`, device: 'd', declined: i % 2 === 0 })).map((r, i) => ({ ...r, ts: new Date(Date.parse(at(hours)) + i * 60000).toISOString() }));
    const farms = farmsOverTime([...buy(0, 2), ...buy(2, 30)], farmConfigOf(farm, behaviour));
    expect(farms).toHaveLength(1);
    expect(farms[0].members.size).toBe(6);
    expect(new Date(farms[0].firstFoundMs).toISOString()).toBe(at(3));
  });
});

describe('the neighbours of a rule', () => {
  it('move every value alone, by a fifth or by one, and each is a rule', () => {
    const rule = loadRuleConfigs();
    const all = [...neighboursOf(rule)];
    const values = Object.values(rule.behaviour.families).flat().reduce((n, p) => n + Object.keys(p).length, 0);
    expect(all).toHaveLength(2 * values + 5);
    for (const n of all) { expect(n.to, n.name).not.toBe(n.from); expect(() => farmConfigOf(n.farm, n.behaviour)).not.toThrow(); }
    expect(all.filter(n => n.name === 'testing[0].instruments_per_device').map(n => n.to)).toEqual([4, 6]);
    expect(all.filter(n => n.name === 'minPrincipals').map(n => n.to)).toEqual([4]);
    expect(all.filter(n => n.name === 'minInstrumentsTried').map(n => n.to)).toEqual([1, 3]);
  });
});

describe('one seed', () => {
  it('a checkout without an answer of the issuer is neither declined nor approved', () => {
    const plan = { labels: [{ stepId: 's1', kind: 'office', groupId: 'g1' }, { stepId: 's2', kind: 'x' }] };
    const outcomes = [{ requestId: 'r1', stepId: 's1' }, { requestId: 'r2', stepId: 's2' }];
    const stored = (n) => ({ requestId: `r${n}`, checkoutId: `c${n}`, features: {}, families: {}, decision: {} });
    const of = (payCheckouts) => labelOf(plan, { outcomes, payCheckouts, behaviour: [stored(1), stored(2)] });
    expect(of([{ checkoutId: 'c1', issuer: { decision: 'declined' } }, { checkoutId: 'c2', issuer: { decision: 'approved' } }])).toEqual([
      { row: { requestId: 'r1', checkoutId: 'c1', declined: true }, kind: 'office', groupId: 'g1' }, { row: { requestId: 'r2', checkoutId: 'c2', declined: false }, kind: 'base', groupId: null }]);
    expect(of([{ checkoutId: 'c1' }, { checkoutId: 'c2', issuer: { decision: null } }]).map(l => l.row.declined)).toEqual([null, null]);
    expect(of([]).map(l => l.row.declined)).toEqual([null, null]);
  });
  it('gives the stored rows with the issuer\'s answers, and tells the base plan from the commerce plan', async () => {
    const rows = await labelledRowsOf(DEVELOPMENT_SEEDS[0]);
    expect(rows.length).toBeGreaterThan(500);
    expect(rows.every(r => typeof r.row.declined === 'boolean' && !('features' in r.row) && !('families' in r.row) && !('label' in r.row))).toBe(true);
    expect(rows.filter(r => r.kind === 'base').length).toBeGreaterThan(50);
    expect(rows.filter(r => r.kind.startsWith('farm_')).every(r => r.groupId)).toBe(true);
  }, 60000);
});
