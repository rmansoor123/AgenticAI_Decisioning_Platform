// plan K3 Task 2, rulings R8, R12: a decayed operator score from failures the operator itself caused.
import { describe, it, expect } from 'vitest';
import { REPUTATION_CODES, assertReputationConfig, reputationScore } from '../reputation.js';
import { INVALID_CODES, UNVERIFIED_CODES } from '../reason-codes.js';
import { NOW, minutesBefore, rawConfig, shuffled } from './behaviour-helpers.js';

const CONFIG = assertReputationConfig(rawConfig('kya-reputation-v1'));
const daysAgo = (d) => minutesBefore(d * 1440);
const times = (n, code, ts = NOW) => Array.from({ length: n }, () => ({ code, ts }));
const score = (events, attributable = 100, nowIso = NOW) => reputationScore({ events, attributable, nowIso, config: CONFIG });

describe('REPUTATION_CODES', () => {
  it('holds the weights and daily caps of the plan', () => expect(Object.fromEntries(Object.entries(REPUTATION_CODES).map(([c, v]) => [c, [v.weight, v.dailyCap, v.type]]))).toEqual({
    rep_dead_key_used: [6, 12, 'rate'], rep_mandate_violation: [4, 12, 'rate'], rep_dispute_lost: [8, 24, 'event'],
    rep_hijack_incident: [3, 6, 'event'], rep_farm_active: [40, 40, 'event']
  }));
  it('has nothing anyone can send in an operator\'s name: no signature, replay, unknown-key or rate-limit code', () => {
    const codes = Object.keys(REPUTATION_CODES);
    for (const c of [...INVALID_CODES, ...UNVERIFIED_CODES]) { expect(codes).not.toContain(c); expect(codes).not.toContain(`rep_${c}`); }
    expect(codes.filter(c => /signature|replay|digest|nonce|unknown|rate/.test(c))).toEqual([]);
  });
});

describe('reputationScore', () => {
  it('starts at 100', () => expect(score([])).toEqual({ state: 'rated', score: 100, reasons: [], recommend: false, codes: [] }));
  it('an event costs its weight today and half of it after 30 days', () => {
    expect(score(times(1, 'rep_dispute_lost')).score).toBe(92);
    expect(score(times(1, 'rep_dispute_lost', daysAgo(30))).score).toBe(96);
    expect(score(times(1, 'rep_dispute_lost', daysAgo(60))).score).toBe(98);
  });
  it('one day costs at most the daily cap; another day has its own', () => {
    expect(score(times(3, 'rep_dispute_lost')).score).toBe(76);
    expect(score(times(9, 'rep_dispute_lost')).score).toBe(76);
    const spread = score([...times(9, 'rep_dispute_lost'), ...times(9, 'rep_dispute_lost', daysAgo(30))]);
    expect(spread.score).toBe(64);
    expect(spread.reasons).toEqual([{ code: 'rep_dispute_lost', points: 36, count: 18 }]);
  });
  it('failures count as a rate: 20 in 10,000 checkouts cost less than 20 in 100', () => {
    const events = times(20, 'rep_mandate_violation');
    expect(score(events, 100).score).toBe(97.6);
    expect(score(events, 10000).score).toBe(99.976);
    expect(score(events, 20).score).toBe(88);
  });
  it('an event type does not depend on volume', () => expect(score(times(1, 'rep_farm_active'), 1e6).score).toBe(60));
  it('failures older than the 90 days of the checkouts are not in the rate', () => {
    const old = times(20, 'rep_mandate_violation', daysAgo(91));
    expect(score(old, 20).score).toBe(100);
    expect(score([...old, ...times(1, 'rep_mandate_violation')], 20).score).toBeGreaterThan(99);
  });
  it('is unrated below 20 attributable checkouts, with no score and no recommendation', () => {
    const bad = times(5, 'rep_farm_active');
    expect(score(bad, 19)).toEqual({ state: 'unrated', score: null, reasons: [], recommend: false, codes: [] });
    expect(score(bad, 20).state).toBe('rated');
  });
  it('recommends below 40, not at 40', () => {
    const at = [...times(1, 'rep_farm_active'), ...times(2, 'rep_dispute_lost'), ...times(1, 'rep_dispute_lost', daysAgo(30))];
    expect(score(at)).toMatchObject({ score: 40, recommend: false });
    expect(score([...at, ...times(1, 'rep_hijack_incident')])).toMatchObject({ score: 37, recommend: true });
  });
  it('reasons sum to 100 - score, biggest first, in any event order', () => {
    const events = [...times(2, 'rep_hijack_incident', daysAgo(3)), ...times(7, 'rep_dead_key_used', daysAgo(11.3)), ...times(2, 'rep_dispute_lost', daysAgo(47)), ...times(3, 'rep_mandate_violation', daysAgo(1)), ...times(3, 'rep_dispute_lost', daysAgo(47.2))];
    const r = score(events, 33);
    expect(r.reasons.reduce((s, x) => s + x.points, 0)).toBeCloseTo(100 - r.score, 9);
    expect(r.reasons.map(x => x.points)).toEqual(r.reasons.map(x => x.points).sort((a, b) => b - a));
    expect(score(shuffled(events), 33)).toEqual(r);
  });
  it('never goes below 0; the reasons keep the full sum', () => {
    const r = score([0, 1, 2].flatMap(d => times(1, 'rep_farm_active', daysAgo(d))));
    expect(r.score).toBe(0);
    expect(r.reasons[0].points).toBeGreaterThan(100);
  });
  it('an unknown code throws', () => {
    expect(() => score([{ code: 'rep_other', ts: NOW }])).toThrow('reputation_code_unknown');
    expect(() => score([{ code: 'toString', ts: NOW }], 1)).toThrow('reputation_code_unknown');
  });
  it('bad input gives a code', () => {
    expect(score([{ code: 'rep_dispute_lost', ts: 'x' }, ...times(1, 'rep_dispute_lost')])).toMatchObject({ score: 92, codes: ['events_invalid'] });
    expect(score('x')).toMatchObject({ score: 100, codes: ['events_invalid'] });
    for (const n of [NaN, -1, '50', null]) expect(score([], n)).toMatchObject({ state: 'unrated', codes: ['attributable_invalid'] });
    expect(score([], 100, 'x')).toMatchObject({ state: 'unrated', codes: ['now_invalid'] });
  });
  it('an event ahead of the clock counts as now', () => expect(score(times(1, 'rep_dispute_lost', minutesBefore(-5))).score).toBe(92));
  it.each(['version', 'halfLifeDays', 'windowDays', 'minAttributable', 'rateFloor', 'recommendBelow'])('a config without %s throws', (k) => {
    const c = rawConfig('kya-reputation-v1');
    delete c[k];
    expect(() => assertReputationConfig(c)).toThrow('reputation_config_invalid');
  });
});
