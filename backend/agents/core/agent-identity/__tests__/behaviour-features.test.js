// plan K3 Task 2: the behaviour features. One definition file, one formula for live counts and stored rows.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
  BEHAVIOUR_VERSION, BEHAVIOUR_FEATURE_IDS, assertBehaviourConfig, behaviourFeatures, counterInputOf, counterPlan, countsOfRows,
  factsOfRows, familyEvidence, toVector
} from '../behaviour-features.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { BEHAVIOUR, rawConfig, rowsOf, shuffled } from './behaviour-helpers.js';

const DEFS = JSON.parse(readFileSync(new URL('../behaviour-features.json', import.meta.url), 'utf8'));
const raw = (counts, facts) => behaviourFeatures({ counts, facts }).raw;

describe('the definition file', () => {
  it('holds the version, the missing value and the ids in model order', () => {
    expect(BEHAVIOUR_VERSION).toBe('kya-behaviour-v1');
    expect(DEFS.missing).toBe(-1);
    expect(BEHAVIOUR_FEATURE_IDS).toEqual(DEFS.features.map(f => f.id));
    expect(BEHAVIOUR_FEATURE_IDS).toEqual([
      'agent_burst', 'range_instruments', 'small_share', 'declined_share', 'instruments_per_principal', 'principals_per_instrument',
      'principals_per_device', 'principals_per_destination', 'counterparty_focus', 'resale_share', 'promo_principals',
      'promo_infra_ratio', 'new_principal_share', 'mandate_headroom'
    ]);
    expect(Object.isFrozen(BEHAVIOUR_FEATURE_IDS)).toBe(true);
  });
});

describe('counterPlan', () => {
  it('gives every counter a key, a member and its window in minutes', () => {
    const plan = counterPlan(BEHAVIOUR);
    const c = (key, member, windowMinutes) => ({ key, member, windowMinutes });
    expect(plan).toEqual({
      agent_10m: c('agent', 'checkout', 10), agent_24h: c('agent', 'checkout', 1440), agent_60m: c('agent', 'checkout', 60),
      agent_small_60m: { ...c('agent', 'checkout', 60), smallAmountOnly: true },
      range_instruments: c('operatorRange', 'instrument', 60), principal_instruments: c('principal', 'instrument', 1440),
      instrument_principals: c('operatorInstrument', 'principal', 10080), device_principals: c('operatorDevice', 'principal', 10080),
      destination_principals: c('operatorDestination', 'principal', 10080),
      operator_60m: c('operator', 'checkout', 60), operator_counterparty_60m: c('operatorCounterparty', 'checkout', 60),
      operator_24h: c('operator', 'checkout', 1440), operator_resale_24h: c('operator', 'resaleCheckout', 1440),
      promo_principals: c('operatorPromo', 'principal', 1440), promo_instruments: c('operatorPromo', 'instrument', 1440), promo_checkouts: c('operatorPromo', 'checkout', 1440),
      operator_principals: c('operator', 'principal', 1440), operator_new_principals: c('operator', 'newPrincipal', 1440)
    });
    const [row] = rowsOf('p', 1, () => ({ principal: 'a', instrument: 'i', device: 'd', destination: 's', range: 'r', promo: 'c', counterparty: 'x', resale: true, isNew: true }));
    const { keys } = counterInputOf(row, BEHAVIOUR);
    for (const c of Object.values(plan)) { expect(typeof keys[c.key]).toBe('string'); expect(typeof keys[c.member]).toBe('string'); }
  });
  it('a value the row does not have gives no key; shared values are counted per operator', () => {
    const [a] = rowsOf('a', 1, () => ({ principal: 'a', device: 'd' }));
    const [b] = rowsOf('b', 1, () => ({ principal: 'a', device: 'd' }), { operator: 'KOP-B' });
    const ka = counterInputOf(a, BEHAVIOUR).keys;
    expect(ka).toMatchObject({ operatorPromo: null, instrument: null, resaleCheckout: null, newPrincipal: null });
    expect(ka.operatorDevice).not.toBe(counterInputOf(b, BEHAVIOUR).keys.operatorDevice);
  });
  it('no row gives an empty input', () => {
    for (const none of [null, undefined]) {
      const { keys, small } = counterInputOf(none, BEHAVIOUR);
      expect([small, ...new Set(Object.values(keys))]).toEqual([false, null]);
    }
  });
  it('small means below the configured amount', () => {
    const small = (amountCents) => counterInputOf({ amountCents }, BEHAVIOUR).small;
    expect([small(499), small(500), small(null)]).toEqual([true, false, false]);
  });
});

describe('behaviourFeatures', () => {
  it('computes each formula from the counts', () => {
    const r = raw({
      agent_10m: 12, agent_24h: 48, agent_60m: 20, agent_small_60m: 15, range_instruments: 9, principal_instruments: 2, instrument_principals: 4,
      device_principals: 3, destination_principals: 6, operator_60m: 40, operator_counterparty_60m: 10, operator_24h: 50, operator_resale_24h: 5,
      promo_principals: 12, promo_instruments: 4, promo_checkouts: 13, operator_principals: 10, operator_new_principals: 7
    }, { answered: 20, declined: 6, mandateHeadroom: 0.25 });
    expect(r).toEqual({
      agent_burst: 4, range_instruments: 9, small_share: 0.75, declined_share: 0.3, instruments_per_principal: 2, principals_per_instrument: 4,
      principals_per_device: 3, principals_per_destination: 6, counterparty_focus: 0.25, resale_share: 0.1, promo_principals: 12,
      promo_infra_ratio: 3, new_principal_share: 0.7, mandate_headroom: 0.25, operator_principals: 10
    });
    expect(Object.keys(r).slice(0, 14)).toEqual([...BEHAVIOUR_FEATURE_IDS]);
  });
  it.each([
    ['agent_burst', n => ({ agent_10m: 4, agent_24h: n })],
    ['small_share', n => ({ agent_small_60m: 4, agent_60m: n })],
    ['counterparty_focus', n => ({ operator_counterparty_60m: 4, operator_60m: n })],
    ['resale_share', n => ({ operator_resale_24h: 4, operator_24h: n })],
    ['promo_infra_ratio', n => ({ promo_principals: 4, promo_instruments: 2, promo_checkouts: n })],
    ['new_principal_share', n => ({ operator_new_principals: 4, operator_principals: n })],
    ['declined_share', n => ({ facts: { answered: n, declined: 4 } })]
  ])('%s is missing at 4 observations and present at 5', (id, make) => {
    const of = (n) => { const { facts, ...counts } = make(n); return behaviourFeatures({ counts, facts }); };
    expect(of(4).raw[id]).toBeNull();
    expect(of(4).signals[id]).toBe(0);
    expect(of(5).raw[id]).toBeGreaterThan(0);
    expect(of(5).signals[id]).toBeGreaterThan(0);
  });
  it('a promo code redeemed without any known instrument has no ratio', () =>
    expect(raw({ promo_principals: 6, promo_instruments: 0, promo_checkouts: 6 }).promo_infra_ratio).toBeNull());
  it('signals stay in 0..1, and a used-up mandate is the high end', () => {
    const s = behaviourFeatures({ counts: { range_instruments: 80, device_principals: 0 }, facts: { mandateHeadroom: 0 } }).signals;
    expect(s).toMatchObject({ range_instruments: 1, principals_per_device: 0, mandate_headroom: 1 });
    expect(Object.keys(s)).toEqual([...BEHAVIOUR_FEATURE_IDS]);
  });
  it('ignores unknown counters', () => expect(behaviourFeatures({ counts: { other: -3 }, facts: {} })).toEqual(behaviourFeatures({ counts: {}, facts: {} })));
  it.each([[NaN], [-1], [1.5], ['3'], [Infinity]])('an invalid count (%s) gives a code and a missing value', (bad) => {
    const r = behaviourFeatures({ counts: { range_instruments: bad, device_principals: 3 }, facts: {} });
    expect(r.codes).toEqual(['counts_invalid']);
    expect(r.raw).toMatchObject({ range_instruments: null, principals_per_device: 3 });
  });
  it('invalid facts give their own code; no input at all does not throw', () => {
    expect(behaviourFeatures({ counts: {}, facts: { answered: -1, declined: 0, mandateHeadroom: 2 } })).toMatchObject({ codes: ['facts_invalid'], raw: { mandate_headroom: null } });
    for (const none of [undefined, null]) expect(behaviourFeatures(none).codes).toEqual(['counts_invalid']);
    expect(behaviourFeatures({ counts: {} }).codes).toEqual([]);
  });
});

describe('toVector', () => {
  it('follows the file order and writes -1 for anything missing', () => {
    expect(toVector({ mandate_headroom: 0.5, agent_burst: 2, range_instruments: null, small_share: NaN, operator_principals: 9 })).toEqual([2, ...Array(12).fill(-1), 0.5]);
    expect(toVector(null)).toEqual(Array(14).fill(-1));
  });
});

describe('familyEvidence', () => {
  const EXACT = {
    testing: { range_instruments: 8, small_share: 0.8, declined_share: 0.3 },
    scalping: { counterparty_focus: 0.6, resale_share: 0.6, operator_principals: 6, principals_per_instrument: 3 },
    promo_abuse: { promo_principals: 5, promo_infra_ratio: 2.5, new_principal_share: 0.6 },
    reselling: { principals_per_destination: 5, resale_share: 0.6, principals_per_instrument: 3 }
  };
  const cases = Object.entries(EXACT).flatMap(([family, at]) => Object.keys(at).map(id => [family, id]));
  it.each(Object.keys(EXACT))('%s is met when every condition is equal to its threshold', (family) =>
    expect(familyEvidence(EXACT[family], BEHAVIOUR)[family]).toEqual({ value: 1, met: true }));
  it.each(cases)('%s is not met with %s just below, or missing', (family, id) => {
    const below = familyEvidence({ ...EXACT[family], [id]: EXACT[family][id] - 0.001 }, BEHAVIOUR)[family];
    expect(below.met).toBe(false);
    expect(below.value).toBeGreaterThan(0.99);
    expect(below.value).toBeLessThan(1);
    expect(familyEvidence({ ...EXACT[family], [id]: null }, BEHAVIOUR)[family]).toEqual({ value: 0, met: false });
  });
  it('scalping takes a shared device in place of a shared instrument', () =>
    expect(familyEvidence({ ...EXACT.scalping, principals_per_instrument: null, principals_per_device: 3 }, BEHAVIOUR).scalping.met).toBe(true));
  it('the value is the smallest condition ratio', () =>
    expect(familyEvidence({ ...EXACT.testing, range_instruments: 80, small_share: 0.4 }, BEHAVIOUR).testing).toEqual({ value: 0.5, met: false }));
  it('nothing known is no evidence', () => expect(Object.values(familyEvidence(null, BEHAVIOUR)).every(f => f.value === 0 && !f.met)).toBe(true));
});

describe('config', () => {
  const broken = (change) => { const c = rawConfig('kya-behaviour-v1'); change(c); return () => assertBehaviourConfig(c); };
  it.each([
    ['another version', c => { c.version = 'kya-behaviour-v2'; }], ['no small amount', c => { delete c.smallAmountCents; }],
    ['a missing window', c => { delete c.windowMinutes.hour; }], ['a day that is not 24 hours', c => { c.windowMinutes.day = 720; }],
    ['a missing family', c => { delete c.families.testing; }], ['an unknown family', c => { c.families.other = c.families.testing; }],
    ['an unknown feature', c => { c.families.testing.all.other = 1; }], ['a threshold of 0', c => { c.families.testing.all.small_share = 0; }],
    ['no conditions', c => { c.families.testing.all = {}; }], ['an empty alternative', c => { c.families.scalping.any = {}; }]
  ])('throws for %s', (_, change) => expect(broken(change)).toThrow('behaviour_config_invalid'));
  it('throws for nothing, and freezes what it accepts', () => {
    expect(() => assertBehaviourConfig(null)).toThrow('behaviour_config_invalid');
    expect(() => counterPlan({})).toThrow('behaviour_config_invalid');
    expect(Object.isFrozen(BEHAVIOUR.families.testing.all)).toBe(true);
  });
});

describe('counts recomputed from rows', () => {
  const rows = shuffled(rowsOf('m', 60, i => ({
    principal: `p${i % 7}`, instrument: `i${i % 11}`, device: `d${i % 3}`, destination: i % 4 ? `s${i % 5}` : undefined, range: `r${i % 2}`, counterparty: `x${i % 3}`,
    promo: i % 3 ? undefined : 'c', agent: `KAG-${i % 2}`, cents: i % 4 ? 300 : 900, resale: i % 5 === 0, isNew: i % 7 < 3, declined: [true, false, null][i % 3]
  }), { stepMin: 37 })).sort((a, b) => (a.ts < b.ts ? -1 : 1));
  it('equal what the live counter store answers, row by row', async () => {
    const store = new MemoryCounterStore();
    const plan = counterPlan(BEHAVIOUR);
    const recomputed = countsOfRows(rows, BEHAVIOUR);
    for (const [i, row] of rows.entries()) {
      const { keys, small } = counterInputOf(row, BEHAVIOUR);
      const t = Date.parse(row.ts);
      const live = {};
      for (const [id, c] of Object.entries(plan)) {
        if (!keys[c.key]) continue;
        const windowMs = c.windowMinutes * 60000;
        live[id] = keys[c.member] && (!c.smallAmountOnly || small)
          ? await store.addAndCount(`${id}:${keys[c.key]}`, keys[c.member], t, { windowMs, cap: 1000 })
          : await store.count(`${id}:${keys[c.key]}`, t - windowMs);
      }
      expect(recomputed[i], `row ${i}`).toEqual(live);
    }
  });
  it('answered and declined count checkouts of the last 24 hours; an unanswered one is neither', () => {
    const f = factsOfRows(rows, BEHAVIOUR);
    const inDay = rows.filter(r => Date.parse(r.ts) >= Date.parse(rows.at(-1).ts) - 1440 * 60000);
    expect(f.at(-1)).toEqual({ answered: inDay.filter(r => r.declined !== null).length, declined: inDay.filter(r => r.declined === true).length });
  });
});
