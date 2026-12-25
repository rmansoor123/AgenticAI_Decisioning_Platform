// plan K3 Task 2, rulings R4, R5, S8: a farm needs shared infrastructure and abuse behaviour of the same principals.
import { describe, it, expect } from 'vitest';
import { detectFarms, familiesOf, farmConfigOf, FARM_ID_PREFIX } from '../farm-detect.js';
import { letterIdRe } from '../ids.js';
import { FARM, NOW, keyOf, minutesBefore, principalsOf, rawConfig, rowsOf, shuffled } from './behaviour-helpers.js';

const detect = (rows, nowIso = NOW) => detectFarms({ rows, config: FARM, nowIso });
const names = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`);
const NONE = { farms: [], structureOnly: 0, codes: [] };

const testing = (o) => rowsOf('t', 20, i => ({ principal: `t${i % 4}`, instrument: `ti${i % 12}`, device: 'td', range: 'tr', counterparty: `x${i % 5}`, cents: i % 10 === 0 ? 2000 : 199, declined: i % 2 === 0 }), o);
/** 8 principals, 2 instruments that everybody uses, one counterparty. */
const scalping = (o) => rowsOf('s', 16, i => ({ principal: `s${i % 8}`, instrument: `si${Math.floor(i / 8)}`, device: `sd${i % 8}`, destination: `sa${i % 8}`, counterparty: 'sx', resale: true }), o);
const promoAbuse = (o) => rowsOf('p', 12, i => ({ principal: `p${i % 6}`, instrument: `pi${Math.floor(i / 6)}`, device: `pd${i % 6}`, promo: 'pc', counterparty: `x${i}`, isNew: true }), o);
const reselling = (o) => rowsOf('r', 6, i => ({ principal: `r${i}`, instrument: `ri${i % 2}`, device: `rd${i}`, destination: 'ra', counterparty: `x${i}`, resale: true }), o);
const household = (n, o) => rowsOf(`h${n}`, 3 * n, i => ({ principal: `h${n}-${i % n}`, instrument: `hi${n}`, device: `hd${n}`, destination: `ha${n}`, counterparty: `x${i}`, range: 'hr', resale: i % 6 === 0 }), { stepMin: 300, ...o });

describe('farms that must be found', () => {
  it.each([
    ['testing', testing, names(4, 't')], ['scalping', scalping, names(8, 's')],
    ['promo_abuse', promoAbuse, names(6, 'p')], ['reselling', reselling, names(6, 'r')]
  ])('%s', (family, make, members) => {
    const { farms, structureOnly } = detect(make());
    expect(structureOnly).toBe(0);
    expect(farms).toHaveLength(1);
    expect(farms[0].families).toEqual([family]);
    expect(farms[0].members).toEqual(principalsOf(...members));
    expect(farms[0].evidence.families).toEqual({ [family]: 1 });
  });
  it('a farm row holds what the store keeps, sorted', () => {
    const rows = testing({ runId: 'KSIM-1_a' });
    const [farm] = detect(rows).farms;
    expect(farm).toMatchObject({
      operatorId: 'KOP-A', agentIds: ['KAG-KOP-A'], infrastructure: expect.arrayContaining([{ kind: 'device', key: keyOf('device', 'td') }]), crossOperatorLinks: 0,
      checkoutCount: 18, firstSeenAt: rows[1].ts, lastSeenAt: rows[19].ts, version: 'kya-farm-v1', runId: 'KSIM-1_a', runIds: ['KSIM-1_a'], simulated: true
    });
    expect(farm.campaignId).toMatch(letterIdRe(FARM_ID_PREFIX));
    expect(farm.evidence).toMatchObject({ memberCount: 4, features: { range_instruments: 12, declined_share: 0.6 } });
    const keys = farm.infrastructure.map(x => x.key);
    expect(keys).toEqual([...keys].sort());
  });
  it('members are capped, and the real number is kept', () => {
    const [farm] = detect(rowsOf('c', 230, i => ({ principal: `c${i}`, instrument: `ci${i % 5}`, destination: 'ca', resale: true }))).farms;
    expect(farm.members).toHaveLength(200);
    expect(farm.evidence.memberCount).toBe(230);
  });
});

describe('what must not be found', () => {
  it.each([3, 4, 5])('a household of %i sharing instrument, device and destination', (n) => expect(detect(household(n))).toEqual({ ...NONE, structureOnly: 1 }));
  it('an office of 15 sharing device and destination', () =>
    expect(detect(rowsOf('o', 45, i => ({ principal: `o${i % 15}`, instrument: `oi${i % 15}`, device: 'od', destination: 'oa', range: `or${i % 4}`, counterparty: `x${i % 9}`, resale: i % 7 === 0 }), { stepMin: 40 }))).toEqual({ ...NONE, structureOnly: 1 }));
  it('one principal sending gifts to 12 destinations', () =>
    expect(detect(rowsOf('g', 12, i => ({ principal: 'g', instrument: 'gi', device: 'gd', destination: `ga${i}`, counterparty: 'gx', resale: true })))).toEqual(NONE));
  it('an agent with 400 unrelated checkouts', () =>
    expect(detect(rowsOf('b', 400, i => ({ principal: `b${i}`, instrument: `bi${i}`, device: `bd${i}`, destination: `ba${i}`, range: 'br', cents: 300, counterparty: `x${i % 20}`, declined: i % 3 === 0 })))).toEqual(NONE));
  it('40 principals using a public promo code with their own instruments', () =>
    expect(detect(rowsOf('q', 40, i => ({ principal: `q${i}`, instrument: `qi${i}`, device: `qd${i}`, destination: `qa${i}`, promo: 'public', counterparty: 'qx', isNew: true })))).toEqual(NONE));
  it('a resale-heavy launch day with 30 unconnected principals', () =>
    expect(detect(rowsOf('l', 30, i => ({ principal: `l${i}`, instrument: `li${i}`, device: `ld${i}`, destination: `la${i}`, counterparty: 'lx', resale: true })))).toEqual(NONE));
  it.each([['testing', testing, 4], ['scalping', scalping, 8], ['promo_abuse', promoAbuse, 6], ['reselling', reselling, 6]])('a household of the operator that runs a %s farm', (family, farm, size) => {
    const r = detect([...farm(), ...household(4)]);
    expect(r.structureOnly).toBe(1);
    expect(r.farms).toEqual(detect(farm()).farms);
    expect(r.farms[0].families).toEqual([family]);
    expect(r.farms[0].members).toHaveLength(size);
  });
  it('a household linked to the farm by one destination is in the component but not a member', () => {
    const linked = rowsOf('k', 4, i => ({ principal: `k${i}`, instrument: 'ki', device: 'kd', destination: 'sa0', counterparty: `x${i}` }));
    const r = detect([...scalping(), ...linked]);
    expect(r.structureOnly).toBe(0);
    // the household makes 5 principals on that destination: reselling is met by the component, but only one member carries it
    expect(familiesOf([...scalping(), ...linked], FARM).reselling.met).toBe(true);
    expect(r.farms.map(f => [f.families, f.members, f.evidence.families])).toEqual([[['scalping'], principalsOf(...names(8, 's')), { scalping: 1 }]]);
    expect(r.farms[0].infrastructure.map(x => x.key)).not.toContain(keyOf('device', 'kd'));
  });
  const linkedTo = (value, o) => rowsOf('n', 3, i => ({ principal: `n${i}`, instrument: `ni${i}`, destination: `na${i}`, counterparty: `nx${i}`, ...value }), { endMin: 0, stepMin: 0, ...o });
  it.each([
    ['ordinary purchases at the focus counterparty of', 'scalping', scalping, 8, { device: 'sd0', counterparty: 'sx' }],
    ['resale purchases at another counterparty than', 'scalping', scalping, 8, { device: 'sd0', resale: true }],
    ['small purchases in another issuer range than', 'testing', testing, 4, { device: 'td', range: 'other', cents: 199 }],
    ['resale purchases to other destinations than', 'reselling', reselling, 6, { instrument: 'ri0', resale: true }]
  ])('linked principals with %s a %s farm are no members', (_, family, farm, size, value) => {
    const r = detect([...farm(), ...linkedTo(value)]);
    expect(r.structureOnly).toBe(0);
    expect(r.farms.map(f => [f.families, f.members])).toEqual([[[family], principalsOf(...names(size, family[0]))]]);
  });
  it('two supporters of one family and one of another are no farm', () => {
    const resale = rowsOf('va', 9, i => ({ principal: i < 6 ? `v${1 + (i % 2)}` : `v${i - 3}`, instrument: 'vi', device: 'vd', destination: 'va', resale: i < 6 }), { endMin: 30 });
    const small = rowsOf('vt', 10, i => ({ principal: 'v0', instrument: `vi${i}`, device: 'vd', range: 'vr', cents: 199, declined: true }), { operator: 'KOP-A' }).map(r => ({ ...r, agentId: 'KAG-V' }));
    const families = familiesOf([...resale, ...small], FARM);
    expect(Object.keys(families).filter(f => families[f].met).sort()).toEqual(['reselling', 'testing']);
    expect(detect([...resale, ...small])).toEqual({ ...NONE, structureOnly: 1 });
  });
  it('a farm split into halves that share nothing is judged half by half', () => {
    // 6 new principals on 2 instruments, 3 on each and nothing else shared: 3 principals per code and component, 5 are needed
    expect(detect(rowsOf('u', 6, i => ({ principal: `u${i}`, instrument: `ui${i % 2}`, promo: 'uc', isNew: true })))).toEqual({ ...NONE, structureOnly: 2 });
  });
  it('two promo codes do not add up to one abused code', () => {
    // code a: 6 principals with 6 instruments; code b: 3 of them, one instrument, 5 redemptions
    const a = rowsOf('ea', 6, i => ({ principal: `e${i}`, instrument: `ei${i}`, device: 'ed', promo: 'a', isNew: true }), { endMin: 20 });
    const b = rowsOf('eb', 5, i => ({ principal: `e${i % 3}`, instrument: 'e', device: 'ed', promo: 'b', isNew: true }));
    expect(familiesOf([...a, ...b], FARM).promo_abuse.met).toBe(true);
    expect(detect([...a, ...b])).toEqual({ ...NONE, structureOnly: 1 });
    // linked to a testing farm by its device, they add neither members nor a family
    const onDevice = [...a, ...b].map(r => ({ ...r, agentId: 'KAG-E', deviceKey: keyOf('device', 'td') }));
    expect(detect([...testing(), ...onDevice]).farms.map(f => [f.families, f.members, Object.keys(f.evidence.families)])).toEqual([[['testing'], principalsOf(...names(4, 't')), ['testing']]]);
  });
});

describe('operators and runs never join', () => {
  const half = (operator, from, o) => rowsOf(`${operator}${from}`, 3, i => ({ principal: `r${from + i}`, instrument: 'ri', destination: 'ra', resale: true }), { operator, ...o });
  it('two halves on two operators, or in two runs of one, are no farm', () => {
    expect(detect([...half('KOP-A', 0), ...half('KOP-B', 3)])).toEqual({ ...NONE, structureOnly: 2 });
    expect(detect([...half('KOP-A', 0, { runId: 'run1' }), ...half('KOP-A', 3, { runId: 'run2' })])).toEqual({ ...NONE, structureOnly: 2 });
    expect(detect([...half('KOP-A', 0), ...half('KOP-A', 3)]).farms).toHaveLength(1);
  });
  it('a device shared by two operators is one cross-operator link of each farm', () => {
    const { farms } = detect([...testing(), ...testing({ operator: 'KOP-B' }).map(r => ({ ...r, instrumentKey: keyOf('instrument', `${r.checkoutId}b`), checkoutId: `${r.checkoutId}b` }))]);
    expect(farms.map(f => [f.operatorId, f.crossOperatorLinks, f.families]).sort()).toEqual([['KOP-A', 1, ['testing']], ['KOP-B', 1, ['testing']]]);
    expect(farms[0].campaignId).not.toBe(farms[1].campaignId);
  });
  it('the same farm in two runs has two ids, each with its own run; another run is no cross-operator link', () => {
    const { farms } = detect([...reselling({ runId: 'run1' }), ...reselling({ runId: 'run2', operator: 'KOP-B' }), ...reselling()]);
    expect(farms.map(f => f.runIds).sort()).toEqual([[], ['run1'], ['run2']]);
    expect(new Set(farms.map(f => f.campaignId)).size).toBe(3);
    expect(farms.map(f => [f.crossOperatorLinks, f.families])).toEqual(Array(3).fill([0, ['reselling']]));
  });
  it('a run named live is not the live traffic', () =>
    expect(detect([...half('KOP-A', 0), ...half('KOP-A', 3, { runId: 'live' })]).farms).toEqual([]));
});

describe('input', () => {
  it('order, equal timestamps and repeated rows change nothing', () => {
    const rows = [...testing(), ...scalping(), ...promoAbuse({ operator: 'KOP-B' }), ...reselling({ operator: 'KOP-C' }), ...household(5)];
    const same = rows.map(r => ({ ...r, ts: minutesBefore(3) }));
    for (const set of [rows, same]) for (const seed of [1, 2, 3]) expect(detect(shuffled([...set, ...set.slice(0, 9)], seed))).toEqual(detect(set));
    expect(detect(rows).farms.length).toBeGreaterThanOrEqual(4);
  });
  it('the id stays the same when the farm goes on', () =>
    expect(detect([...testing(), ...rowsOf('t2', 2, i => ({ principal: `t${i}`, instrument: 'ti1', device: 'td', range: 'tr', cents: 199 }), { endMin: 0, stepMin: 0 })]).farms[0].campaignId).toBe(detect(testing()).farms[0].campaignId));
  it('rows older than the sharing window or later than now are not used', () => {
    expect(detect(reselling(), minutesBefore(-7 * 1440))).toEqual(NONE);
    expect(detect(reselling(), minutesBefore(60))).toEqual(NONE);
  });
  it('a malformed row is left out with a code, never thrown', () => {
    const bad = [null, 7, { ...reselling()[0], ts: 'x' }, { ...reselling()[0], operatorId: '' }, { ...reselling()[0], principalKey: 'BYR-ABC' }, { ...reselling()[0], deviceKey: keyOf('instrument', 'a') }];
    expect(detect([...reselling(), ...bad])).toEqual({ ...detect(reselling()), codes: ['rows_invalid'] });
    expect(detect('rows')).toEqual({ ...NONE, codes: ['rows_invalid'] });
    expect(detect(reselling(), 'today')).toEqual({ ...NONE, codes: ['now_invalid'] });
  });
});

describe('config', () => {
  const broken = (change) => { const c = rawConfig('kya-farm-v1'); change(c); return () => farmConfigOf(c, rawConfig('kya-behaviour-v1')); };
  it.each([
    ['no version', c => { c.version = ''; }], ['an IP link', c => { c.linkKinds.push('ip'); }], ['no links', c => { c.linkKinds = []; }], ['a repeated link', c => { c.linkKinds.push('device'); }],
    ['two principals', c => { c.minPrincipals = 2; }], ['a cap below the minimum', c => { c.maxMembers = 2; }]
  ])('throws for %s', (_, change) => expect(broken(change)).toThrow('farm_config_invalid'));
  it('throws for a bad behaviour config, or none', () => {
    expect(() => farmConfigOf(rawConfig('kya-farm-v1'), {})).toThrow('behaviour_config_invalid');
  });
  it('throws when a family has no condition on the value it is about', () => {
    const b = rawConfig('kya-behaviour-v1');
    delete b.families.promo_abuse.all.promo_infra_ratio;
    expect(() => farmConfigOf(rawConfig('kya-farm-v1'), b)).toThrow('farm_config_invalid');
  });
  it('detectFarms takes only what farmConfigOf made', () => {
    for (const config of [undefined, rawConfig('kya-farm-v1'), { ...FARM }]) expect(() => detectFarms({ rows: [], config, nowIso: NOW })).toThrow('farm_config_invalid');
  });
});
