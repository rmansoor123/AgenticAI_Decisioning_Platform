// Plan P3 Task 3 (rulings 3, 4): delayed chargebacks are seeded, pattern-dependent, mechanism-consistent (approved only;
// no fraud chargeback after a liability shift), leave the P1/P2 events byte-identical, and never encode the pattern.
import { describe, it, expect } from 'vitest';
import { planRun, PATTERNS } from '../simulator/plan.js';
import { DISPUTE_RATES, DELAY_DAYS } from '../simulator/disputes.js';
import { writeDisputes } from '../simulator/dispute-writer.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { normalizeDisputeEvent, DISPUTE_EVENT_KEYS } from '../../../agents/core/payment-risk/dispute-event.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';
import { isKnownReason, reasonCategoryOf } from '../disputes/reasons.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC } from '../constants.js';
import { TEST_KEY } from './helpers/events.js';

const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
const merchants = Array.from({ length: 8 }, (_, i) => `SLR-DSP-${i + 1}`);
const plan = (seed, over = {}) => planRun({ runId: `PSIM-${seed}_20261210T1200`, seed, hasher: createKeyedHasher(TEST_KEY), merchants, buyers: 150, anchorMs: ANCHOR, minutes: 60, historyDays: 14, patterns: [...PATTERNS], ...over });
const checkoutsOf = (p) => new Map(p.events.filter(e => e.topic === CHECKOUT_TOPIC).map(e => [e.value.checkoutId, e.value]));
const issuersOf = (p) => new Map(p.events.filter(e => e.topic === ISSUER_TOPIC).map(e => [e.value.checkoutId, e.value]));
const patternOf = (p) => new Map(p.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));

describe('planned chargebacks', () => {
  const p = plan(1101);
  it('are deterministic and leave the checkout and issuer events and the labels byte-identical', () => {
    expect(plan(1101).disputes).toEqual(p.disputes);
    const without = plan(1101, { disputes: false });
    expect(without.disputes).toEqual([]);
    expect(without.events).toEqual(p.events);
    expect(without.labels).toEqual(p.labels);
    expect(without.counts).toEqual(p.counts);
    expect(p.disputes.length).toBeGreaterThan(5);
  });
  it('only approved checkouts are charged back, for their full amount, on their card brand; no fraud code after a liability shift', () => {
    const co = checkoutsOf(p); const iss = issuersOf(p);
    for (const d of p.disputes) {
      expect(iss.get(d.checkoutId).decision).toBe('approved');
      expect(d.amount).toBe(co.get(d.checkoutId).amount.value);
      expect(isKnownReason(d.network, d.reasonCode)).toBe(true);
      if (iss.get(d.checkoutId).liabilityShift === true) expect(reasonCategoryOf(d.network, d.reasonCode)).not.toBe('fraud');
    }
    expect(new Set(p.disputes.map(d => d.checkoutId)).size).toBe(p.disputes.length);
  });
  it('rates follow the pattern (friendly fraud and stolen cards dispute, legitimate checkouts rarely)', () => {
    const pat = patternOf(p);
    const disputed = new Set(p.disputes.map(d => d.checkoutId));
    const approved = [...issuersOf(p).values()].filter(i => i.decision === 'approved').map(i => i.checkoutId);
    const rate = (group) => { const ids = approved.filter(id => (pat.get(id) ?? 'benign') === group); return ids.length ? ids.filter(id => disputed.has(id)).length / ids.length : null; };
    expect(rate('friendly_fraud')).toBeGreaterThanOrEqual(0.6);   // 1.0 minus liability-shift suppression is impossible for owners: they switch code
    expect(rate('benign')).toBeLessThan(0.05);
    expect(DISPUTE_RATES.benign).toBeLessThan(DISPUTE_RATES.stolen_card);
  });
  it.each([1101, 1102, 1103])('label wall (seed %i): every reason category occurs on legitimate checkouts; one delay range for all; ids name no pattern', (seed) => {
    const q = plan(seed);
    const pat = patternOf(q);
    const benignCats = new Set(q.disputes.filter(d => !pat.has(d.checkoutId)).map(d => reasonCategoryOf(d.network, d.reasonCode)));
    expect([...benignCats].sort()).toEqual([...REASON_CATEGORIES].sort());
    for (const d of q.disputes) {
      expect(d.delayDays).toBeGreaterThanOrEqual(DELAY_DAYS[0]);
      expect(d.delayDays).toBeLessThanOrEqual(DELAY_DAYS[1]);
      expect(JSON.stringify(d)).not.toMatch(new RegExp(PATTERNS.join('|') + '|benign|friendly|stolen|ring', 'i'));
    }
    const delays = q.disputes.map(d => d.delayDays);
    expect([...delays].sort((a, b) => a - b)).toEqual(delays);   // ids are numbered in delay order, never by pattern
  });
});

describe('coverage padding (Task 13 fix I1): plan rows only', () => {
  it.each([1101, 1102, 1103])('seed %i: padded rows carry coverage: true, are legitimate and fill only categories the natural draw missed', (seed) => {
    const q = plan(seed);
    const pat = patternOf(q);
    const padded = q.disputes.filter(d => d.coverage === true);
    expect(padded.length).toBeGreaterThan(0);
    expect(q.disputes.every(d => d.coverage === true || !Object.hasOwn(d, 'coverage'))).toBe(true);
    const naturalBenignCats = new Set(q.disputes.filter(d => d.coverage !== true && !pat.has(d.checkoutId)).map(d => reasonCategoryOf(d.network, d.reasonCode)));
    for (const d of padded) {
      expect(pat.has(d.checkoutId)).toBe(false);
      expect(naturalBenignCats.has(reasonCategoryOf(d.network, d.reasonCode))).toBe(false);
    }
    expect(new Set(padded.map(d => reasonCategoryOf(d.network, d.reasonCode))).size).toBe(padded.length);
  });
  it('the emitted payments.disputes event key set is unchanged (coverage never leaves the plan)', async () => {
    const p = plan(1101);
    expect(p.disputes.some(d => d.coverage === true)).toBe(true);
    const produced = [];
    let t = Date.parse('2026-12-20T12:00:00.000Z');
    await writeDisputes({ plan: p, dayMs: 1000, now: () => t, sleep: async (ms) => { t += ms; }, produce: async (_topic, _key, value) => { produced.push(value); } });
    expect(produced.length).toBe(p.disputes.length);
    for (const v of produced) {
      expect(Object.keys(v).sort()).toEqual([...DISPUTE_EVENT_KEYS].sort());
      expect(JSON.stringify(v)).not.toMatch(/coverage/);
    }
  });
});

describe('writeDisputes (compressed clock)', () => {
  it('produces each chargeback at start + delayDays x dayMs with openedAt / dueAt on that clock; every event is valid', async () => {
    const p = plan(1102);
    let t = Date.parse('2026-12-20T12:00:00.000Z');
    const start = t;
    const produced = [];
    const r = await writeDisputes({ plan: p, dayMs: 1000, now: () => t, sleep: async (ms) => { t += ms; }, produce: async (topic, key, value) => { produced.push({ topic, key, value, at: t }); } });
    expect(r.produced).toBe(p.disputes.length);
    produced.forEach((x, i) => {
      const d = p.disputes[i];
      expect(x.topic).toBe(DISPUTES_TOPIC);
      expect(x.key).toBe(d.checkoutId);
      expect(x.at).toBe(start + d.delayDays * 1000);
      expect(x.value.openedAt).toBe(new Date(x.at).toISOString());
      expect(Date.parse(x.value.dueAt) - x.at).toBe(d.responseDays * 1000);
      expect(normalizeDisputeEvent(x.value, { isKnownReason })).toMatchObject({ ok: true });
    });
  });
  it('refuses a bad day length before producing anything', async () => {
    const produce = async () => { throw new Error('must not produce'); };
    await expect(writeDisputes({ plan: plan(1103), dayMs: 5, produce })).rejects.toMatchObject({ code: 'invalid_day_ms' });
  });
});
