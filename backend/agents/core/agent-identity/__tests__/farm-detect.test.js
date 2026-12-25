// plan K3 Task 2, rulings R4, R5, S8: a farm needs shared infrastructure and abuse behaviour of the same principals.
import { describe, it, expect } from 'vitest';
import { detectFarms, familiesOf, farmConfigOf, FARM_ID_PREFIX } from '../farm-detect.js';
import { letterIdRe } from '../ids.js';
import { BEHAVIOUR, FARM, NOW, keyOf, minutesBefore, principalsOf, rawConfig, rowsOf, shuffled } from './behaviour-helpers.js';

const detect = (rows, nowIso = NOW) => detectFarms({ rows, config: FARM, nowIso });
const names = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`);
const NONE = { farms: [], structureOnly: 0, codes: [] };

const testing = (o) => rowsOf('t', 20, i => ({ principal: `t${i % 4}`, instrument: `ti${i % 12}`, device: 'td', range: 'tr', counterparty: `x${i % 5}`, cents: i % 10 === 0 ? 2000 : 199, declined: i % 2 === 0 }), o);
/** 8 principals, 2 instruments that everybody uses, one counterparty. */
const scalping = (o) => rowsOf('s', 16, i => ({ principal: `s${i % 8}`, instrument: `si${Math.floor(i / 8)}`, device: `sd${i % 8}`, destination: `sa${i % 8}`, counterparty: 'sx', resale: true }), o);
/** 6 new principals with 2 instruments, 2 devices and 2 destinations. */
const promoAbuse = (o) => rowsOf('p', 12, i => ({ principal: `p${i % 6}`, instrument: `pi${Math.floor(i / 6)}`, device: `pd${i % 2}`, destination: `pa${Math.floor((i % 6) / 3)}`, promo: 'pc', counterparty: `x${i}`, isNew: true }), o);
/** 5 principals with their own instruments on one device; 3 of them send what sells on to one address, 2 other things to another. */
const network = (o) => rowsOf('w', 15, i => ({ principal: `w${i % 5}`, instrument: `wi${i % 5}`, device: 'wd', destination: `wa${i % 5 < 3 ? 0 : 1}`, counterparty: `x${i}`, resale: i % 5 < 3 }), o);
const reselling = (o) => rowsOf('r', 6, i => ({ principal: `r${i}`, instrument: `ri${i % 2}`, device: `rd${i}`, destination: 'ra', counterparty: `x${i}`, resale: true }), o);
/** Which pattern of its family each of them meets. */
const PATTERN_OF = new Map([[testing, 0], [scalping, 1], [promoAbuse, 0], [reselling, 1], [network, 0]]);
const household = (n, o) => rowsOf(`h${n}`, 3 * n, i => ({ principal: `h${n}-${i % n}`, instrument: `hi${n}`, device: `hd${n}`, destination: `ha${n}`, counterparty: `x${i}`, range: 'hr', resale: i % 6 === 0 }), { stepMin: 300, ...o });

describe('farms that must be found', () => {
  it.each([
    ['testing', testing, names(4, 't')], ['scalping', scalping, names(8, 's')],
    ['promo_abuse', promoAbuse, names(6, 'p')], ['reselling', reselling, names(6, 'r')], ['reselling', network, names(3, 'w')]
  ])('%s', (family, make, members) => {
    const { farms, structureOnly } = detect(make());
    expect(structureOnly).toBe(0);
    expect(farms).toHaveLength(1);
    expect(farms[0].families).toEqual([family]);
    expect(farms[0].members).toEqual(principalsOf(...members));
    // the pattern that was met, with its conditions as they were at one checkout
    expect(Object.keys(farms[0].evidence.families)).toEqual([family]);
    const { pattern, values } = farms[0].evidence.families[family];
    expect(pattern).toBe(PATTERN_OF.get(make));
    expect(Object.keys(values)).toEqual(Object.keys(BEHAVIOUR.families[family][pattern]));
    for (const [id, min] of Object.entries(BEHAVIOUR.families[family][pattern])) expect(values[id], id).toBeGreaterThanOrEqual(min);
  });
  it('a farm row holds what the store keeps, sorted', () => {
    const rows = testing({ runId: 'KSIM-1_a' });
    const [farm] = detect(rows).farms;
    expect(farm).toMatchObject({
      operatorId: 'KOP-A', agentIds: ['KAG-KOP-A'], infrastructure: expect.arrayContaining([{ kind: 'device', key: keyOf('device', 'td') }]), crossOperatorLinks: 0,
      checkoutCount: 20, firstSeenAt: rows[0].ts, lastSeenAt: rows[19].ts, version: 'kya-farm-v2', runId: 'KSIM-1_a', runIds: ['KSIM-1_a'], simulated: true
    });
    expect(farm.campaignId).toMatch(letterIdRe(FARM_ID_PREFIX));
    expect(farm.evidence.families).toEqual({ testing: { pattern: 0, values: { instruments_per_device: 12, declined_share: 0.5, principals_per_device: 4 } } });   // at the last checkout that met it
    expect(farm.evidence).toMatchObject({ memberCount: 4, features: { instruments_per_device: 12, declined_share: 0.6 } });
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
    expect(r.farms.map(f => [f.families, f.members, Object.keys(f.evidence.families)])).toEqual([[['scalping'], principalsOf(...names(8, 's')), ['scalping']]]);
    expect(r.farms[0].infrastructure.map(x => x.key)).not.toContain(keyOf('device', 'kd'));
    expect(r.farms[0].evidence.features.principals_per_destination).toBe(1);   // of the checkouts that met the family, not of the household's
  });
  const linkedTo = (value, o) => rowsOf('n', 3, i => ({ principal: `n${i}`, instrument: `ni${i}`, destination: `na${i}`, counterparty: `nx${i}`, ...value }), { endMin: 0, stepMin: 0, ...o });
  it.each([
    ['ordinary purchases at the focus counterparty of', 'scalping', scalping, 8, { device: 'sd0', counterparty: 'sx' }, { endMin: 5 }],
    ['resale purchases at another counterparty than', 'scalping', scalping, 8, { device: 'sd0', resale: true }],
    ['small purchases in another issuer range than', 'testing', testing, 4, { device: 'td', range: 'other', cents: 199 }],
    ['resale purchases to other destinations than', 'reselling', reselling, 6, { instrument: 'ri0', resale: true }]
  ])('linked principals with %s a %s farm are no members', (_, family, farm, size, value, when) => {
    const r = detect([...farm(), ...linkedTo(value, when)]);
    expect(r.structureOnly).toBe(0);
    expect(r.farms.map(f => [f.families, f.members])).toEqual([[[family], principalsOf(...names(size, family[0]))]]);
  });
  it('two supporters of one family and one of another are no farm', () => {
    // v1 and v2 buy what sells on, for the address of three others too; v0 alone tries instruments
    const resale = rowsOf('va', 12, i => ({ principal: i < 4 ? `v${3 + (i % 2)}` : `v${1 + (i % 2)}`, instrument: `vo${i % 2}`, device: 'vd', destination: i % 4 < 2 ? 'va' : 'vb', resale: i >= 4 }), { endMin: 30 });
    const small = rowsOf('vt', 10, i => ({ principal: 'v0', instrument: `vi${i}`, device: 'vd', range: 'vr', cents: 199, declined: true }));
    const families = familiesOf([...resale, ...small], FARM);
    expect(Object.keys(families).filter(f => families[f].met).sort()).toEqual(['reselling', 'testing']);
    expect(detect([...resale, ...small])).toEqual({ ...NONE, structureOnly: 1 });
  });
  it('a farm split into halves that share nothing but the code is judged half by half', () => {
    // each half: 3 people, one device, two addresses that they share; everything promo_abuse asks for but the fourth person on the code
    const halves = rowsOf('u', 12, i => ({ principal: `u${i % 6}`, instrument: `ui${i % 6}`, device: `ud${i % 2}`, destination: `ua${i % 2}${i < 6 ? 0 : 1}`, promo: 'uc', counterparty: `x${i}`, isNew: true }));
    expect(detect(halves)).toEqual({ ...NONE, structureOnly: 2 });
    for (const half of [0, 1]) expect(familiesOf(halves.filter((_, i) => i % 2 === half), FARM).promo_abuse).toEqual({ value: 0.75, met: false });
    const joined = halves.map(r => ({ ...r, deviceKey: keyOf('device', 'ud0') }));
    expect(detect(joined).farms.map(f => [f.families, f.members])).toEqual([[['promo_abuse'], principalsOf(...names(6, 'u'))]]);
  });
  it('two promo codes do not add up to one abused code', () => {
    const codes = (o) => rowsOf('e', 6, i => ({ principal: `e${i}`, instrument: `ei${i}`, device: 'ed', destination: `ea${i % 2}`, promo: i < 3 ? 'a' : 'b', isNew: true }), o);
    expect(detect(codes())).toEqual({ ...NONE, structureOnly: 1 });
    expect(detect(codes().map(r => ({ ...r, promoKey: keyOf('promo', 'a') }))).farms.map(f => f.families)).toEqual([['promo_abuse']]);
    // on the device of a testing farm, with one purchase each, they add neither members nor a family
    const onDevice = codes().map(r => ({ ...r, agentId: 'KAG-E', deviceKey: keyOf('device', 'td') }));
    expect(detect([...testing(), ...onDevice]).farms.map(f => [f.families, f.members, Object.keys(f.evidence.families)])).toEqual([[['testing'], principalsOf(...names(4, 't')), ['testing']]]);
  });
  // what honest groups share: one home or one office, or a device of the public
  const group = (n, count, make, o) => detect(rowsOf('z', count, i => ({ principal: `z${i % n}`, instrument: 'zi', device: 'zd', destination: 'za', counterparty: `x${i}`, ...make(i) }), o));
  it.each([
    ['a household of 5 that buys only what sells on, in one hour', 5, 15, () => ({ resale: true })],
    ['an office of 15 buying one new article for one address within 15 minutes, own instruments and devices', 15, 15, i => ({ instrument: `zi${i}`, device: `zd${i}`, counterparty: 'zx', resale: true })],
    ['a group order: 8 new people, one public code, one instrument, one address', 8, 12, i => ({ device: `zd${i % 8}`, counterparty: 'zx', promo: 'public', isNew: true })],
    ['the same group order from two devices of the office', 8, 12, i => ({ device: `zd${i % 2}`, counterparty: 'zx', promo: 'public', isNew: true })],
    ['an office with company instruments and shared devices, 3 of 5 purchases of what sells on', 10, 20, i => ({ instrument: `zi${i % 3}`, device: `zd${i % 3}`, resale: i % 5 < 3 })],
    ['a public device: 12 people with their own instruments, one of six declined', 12, 18, i => ({ instrument: `zi${i % 12}`, destination: `za${i % 12}`, declined: i % 6 === 0 })]
  ])('%s', (_, n, count, make) => expect(group(n, count, make)).toEqual({ ...NONE, structureOnly: 1 }));
  it('values of different moments do not add up: resale goods to one address first, a second address two days later', () => {
    const first = rowsOf('ya', 8, i => ({ principal: `y${i % 4}`, instrument: `yi${i % 4}`, device: 'yd', destination: 'ya', counterparty: `x${i}`, resale: true }), { endMin: 2 * 1440 });
    const later = (resale) => rowsOf('yb', 12, i => ({ principal: `y${i % 4}`, instrument: `yi${i % 4}`, device: 'yd', destination: i % 6 < 3 ? 'ya' : 'yb', counterparty: `x${i}`, resale }));
    expect(detect([...first, ...later(false)])).toEqual({ ...NONE, structureOnly: 1 });
    expect(detect([...first, ...later(true)]).farms.map(f => f.families)).toEqual([['reselling']]);
  });
  it('who bought the same goods at the same counterparty the day before is linked, but no member', () => {
    const before = (min) => rowsOf('q', 2, () => ({ principal: 'q', instrument: 'qi', device: 'sd0', destination: 'qa', counterparty: 'sx', resale: true }), { endMin: min });
    expect(detect([...scalping(), ...before(30 * 60)]).farms.map(f => f.members)).toEqual([principalsOf(...names(8, 's'))]);
    expect(detect([...scalping(), ...before(60)]).farms.map(f => f.members)).toEqual([principalsOf(...names(8, 's'), 'q')]);
  });
});

/** A farm whose checkouts all happen at one instant, the only one at which the family is met (`size` people carry it); q buys the same as the farm,
 *  with a device of q's own where the family is not about the device, so that q's checkout never meets it. `later`: what makes q's
 *  checkout a minute after them miss it too. */
describe('how long a checkout that met a family speaks for the others there', () => {
  const T = 3 * 1440;
  const at = { endMin: T, stepMin: 0 };
  const CASES = [
    ['testing', 1440, 4, () => rowsOf('t', 12, i => ({ principal: `t${i % 4}`, instrument: `ti${i}`, device: 'td', declined: i % 2 === 0 }), at),
      { instrument: 'qi', device: 'td', declined: true }, () => rowsOf('tl', 40, () => ({ principal: 't0', instrument: 'ti0', device: 'own', declined: false }), { endMin: T - 1, stepMin: 0 })],
    ['scalping', 180, 8, () => rowsOf('s', 8, i => ({ principal: `s${i}`, instrument: `si${i}`, device: 'sd', destination: `sa${i % 4}`, counterparty: 'sx', resale: true }), at),
      { instrument: 'si0', device: 'qd', destination: 'qa', counterparty: 'sx', resale: true }],
    ['promo_abuse', 1440, 6, () => rowsOf('p', 6, i => ({ principal: `p${i}`, instrument: `pi${i}`, device: 'pd', destination: `pa${i % 2}`, counterparty: `x${i}`, promo: 'pc' }), at),
      { instrument: 'pi0', device: 'qd', destination: 'qa', counterparty: 'qx', promo: 'pc' }],
    ['reselling', 1440, 4, () => rowsOf('r', 6, i => ({ principal: `r${i}`, instrument: `ri${i}`, device: 'rd', destination: i < 4 ? 'ra' : 'rb', counterparty: `x${i}`, resale: true }), at),
      { instrument: 'ri0', device: 'qd', destination: 'ra', counterparty: 'qx', resale: true }]
  ];
  it.each(CASES)('%s: %i minutes back, and never forward', (family, minutes, size, farm, bought, later = () => []) => {
    const own = principalsOf(...names(size, family[0]));
    const withQ = [...own, keyOf('principal', 'q')].sort();
    const members = (min, more = []) => {
      const { farms, structureOnly } = detect([...farm(), ...more, ...rowsOf('q', 1, () => ({ principal: 'q', ...bought, min }))]);
      expect(structureOnly).toBe(0);   // q is linked, member or not
      expect(farms.map(f => f.families)).toEqual([[family]]);
      return farms[0].members;
    };
    expect(members(T)).toEqual(withQ);
    expect(members(T + minutes)).toEqual(withQ);
    expect(members(T + minutes + 1 / 60)).toEqual(own);
    expect(members(T - 1, later())).toEqual(own);
  });
  it('several instruments of one buyer count on the hot device without a declined answer, as many as the config says', () => {
    // t0 and t1 were declined; t2 tried two instruments, all approved; t3 bought twice with one
    const rows = rowsOf('t', 12, i => ({ principal: `t${i % 4}`, instrument: i % 4 === 3 ? 'ti3' : `ti${i % 8}`, device: 'td', declined: i % 4 < 2 }), at);
    const of = (minInstrumentsTried) => detectFarms({ rows, config: farmConfigOf({ ...rawConfig('kya-farm-v2'), minInstrumentsTried }, rawConfig('kya-behaviour-v2')), nowIso: NOW });
    expect(rawConfig('kya-farm-v2').minInstrumentsTried).toBe(2);
    expect(of(2).farms.map(f => f.members)).toEqual([principalsOf('t0', 't1', 't2')]);
    expect(of(3)).toEqual({ ...NONE, structureOnly: 1 });
    expect(of(1).farms.map(f => f.members)).toEqual([principalsOf('t0', 't1', 't2', 't3')]);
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
  it('destinations are shared from the instant their second principal uses them', () => {
    const same = network().map(r => ({ ...r, ts: minutesBefore(3) }));
    expect(detect(same).farms[0].evidence.features).toMatchObject({ shared_destinations: 2, principals_per_device: 5 });
    // three send to one address, and the two others to a second one, all at once
    const once = rowsOf('i', 5, i => ({ principal: `i${i}`, instrument: `ii${i}`, device: 'id', destination: i < 3 ? 'ia' : 'ib', counterparty: `x${i}`, resale: i < 3 }), { stepMin: 0 });
    expect(detect(once).farms.map(f => f.members)).toEqual([principalsOf('i0', 'i1', 'i2')]);
    const oneEach = network().map((r, i) => ({ ...r, destinationKey: keyOf('destination', i % 5 < 3 ? 'wa0' : `own${i % 5}`) }));
    expect(detect(oneEach).farms).toEqual([]);
  });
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
  const broken = (change) => { const c = rawConfig('kya-farm-v2'); change(c); return () => farmConfigOf(c, rawConfig('kya-behaviour-v2')); };
  it.each([
    ['no version', c => { c.version = ''; }], ['an IP link', c => { c.linkKinds.push('ip'); }], ['no links', c => { c.linkKinds = []; }], ['a repeated link', c => { c.linkKinds.push('device'); }],
    ['two principals', c => { c.minPrincipals = 2; }], ['a cap below the minimum', c => { c.maxMembers = 2; }],
    ['no number of tried instruments', c => { delete c.minInstrumentsTried; }], ['none tried', c => { c.minInstrumentsTried = 0; }], ['half an instrument', c => { c.minInstrumentsTried = 1.5; }]
  ])('throws for %s', (_, change) => expect(broken(change)).toThrow('farm_config_invalid'));
  it('throws for a bad behaviour config, or none', () => {
    expect(() => farmConfigOf(rawConfig('kya-farm-v2'), {})).toThrow('behaviour_config_invalid');
  });
  it('throws when a family has no condition on the value it is about', () => {
    const b = rawConfig('kya-behaviour-v2');
    delete b.families.scalping[1].counterparty_focus;
    expect(() => farmConfigOf(rawConfig('kya-farm-v2'), b)).toThrow('farm_config_invalid');
  });
  it('detectFarms takes only what farmConfigOf made', () => {
    for (const config of [undefined, rawConfig('kya-farm-v2'), { ...FARM }]) expect(() => detectFarms({ rows: [], config, nowIso: NOW })).toThrow('farm_config_invalid');
  });
});
