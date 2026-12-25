// plan K4 Task 5.1: the K4 plan. The K2 plan stays inside it untouched, every cause occurs on every development seed, and nothing
// about a dispute except the ground truth tells its cause. Development seeds only.
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { planK2Run } from '../simulator/plan-k2.js';
import { planK4Run, resolveDisputes, CAUSES, K4_K2_COUNTS, DISPUTES_PER_RUN } from '../simulator/plan-k4.js';
import { DELAY_DAYS, DISPUTE_KEYS, RESPONSE_DAYS, disputeEventFor } from '../simulator/dispute-event.js';
import { simRunIdFor } from '../simulator/ids.js';
import { K4_SEED_SETS } from '../simulator/seed-rules.js';
import { requestIdOfCheckout } from '../ids.js';

const ANCHOR = Date.parse('2026-12-21T12:00:00.000Z');
const planOf = (seed, over = {}) => planK4Run({ runId: simRunIdFor(seed, ANCHOR), seed, purpose: 'development', ...over });
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const PLANS = K4_SEED_SETS.development.map(seed => planOf(seed));
const ALL = PLANS.flatMap(plan => plan.disputes.map(d => ({ plan, d, t: plan.truth[d.disputeRef] })));
const stepsOf = (plan) => new Map(plan.steps.map(s => [s.stepId, s]));
const letterId = (i) => `KRQ-${i.toString(16).padStart(16, '0').replace(/./g, c => String.fromCharCode(65 + parseInt(c, 16)))}`;
/** Made-up answers: everything as the plan expects it; of a race the first three pass. */
function answersOf(plan) {
  const label = new Map(plan.labels.map(l => [l.stepId, l]));
  const inBurst = {};
  const outcomes = plan.steps.filter(s => label.has(s.stepId)).map((s, i) => {
    const l = label.get(s.stepId);
    const over = l.kind === 'cap_race' && (inBurst[s.burst] = (inBurst[s.burst] ?? 0) + 1) > 3;
    const code = over ? 'cumulative_cap_exceeded' : l.expectedCode;
    return { stepId: s.stepId, requestId: letterId(i), verdict: code ? 'invalid' : 'verified', codes: code ? [code] : ['reservation_ok'] };
  });
  return { outcomes, handoffs: new Map(plan.steps.filter(s => s.kind === 'checkout').map(s => [s.stepId, { status: 'submitted', issuer: plan.approved.includes(s.stepId) ? 'approved' : 'declined' }])) };
}

describe('the K4 plan', () => {
  it('the same seed gives the same plan, another seed another one', () => {
    expect(hash(planOf(7))).toBe(hash(planOf(7)));
    expect(hash(planOf(7))).not.toBe(hash(planOf(8)));
  });
  it('holds the K2 plan of its seed as it is: every step, label and page; what it adds comes after the last purchase', () => {
    for (const seed of [1, 7, 50]) {
      const k2 = planK2Run({ runId: simRunIdFor(seed, ANCHOR), seed, ...K4_K2_COUNTS });
      const k4 = planOf(seed);
      expect(k4.steps.slice(0, k2.steps.length)).toEqual(k2.steps);
      expect(k4.labels.slice(0, k2.labels.length)).toEqual(k2.labels);
      expect(k4.pages).toEqual(k2.pages);
      expect(k4.world).toEqual(k2.world);
      const added = k4.steps.slice(k2.steps.length);
      expect(added.length).toBeGreaterThanOrEqual(12);
      expect(added.every(s => s.kind === 'checkout' && s.atMs > k2.windowMs)).toBe(true);
      expect(new Set(k4.steps.map(s => s.stepId)).size).toBe(k4.steps.length);
      for (let i = 1; i < k4.steps.length; i++) expect(k4.steps[i].atMs).toBeGreaterThanOrEqual(k4.steps[i - 1].atMs);
    }
  });
  it('every cause and variant occurs as often as the plan says, on every development seed', () => {
    for (const plan of PLANS) {
      const counts = {};
      for (const { cause, variant } of Object.values(plan.truth)) ((counts[cause] ??= {})[variant] ??= 0, counts[cause][variant]++);
      expect(counts, String(plan.seed)).toEqual(Object.fromEntries(Object.entries(CAUSES).map(([k, c]) => [k, c.variants])));
      expect(plan.disputes.length).toBe(DISPUTES_PER_RUN);
    }
    expect(Object.fromEntries(Object.entries(CAUSES).map(([k, c]) => [k, Object.values(c.variants).reduce((a, b) => a + b, 0)]))).toEqual({ friendly_fraud: 40, outside_mandate: 12, key_compromised: 12, invalid_accepted: 12, genuine_victim: 20, key_retired: 8, other_reason: 12 });
  });
  it('no purchase is disputed twice, and each has the payment decision "approved" in the plan', () => {
    for (const plan of PLANS) {
      const steps = plan.disputes.flatMap(d => d.stepIds);
      expect(new Set(steps).size).toBe(steps.length);
      expect(steps.every(id => plan.approved.includes(id))).toBe(true);
    }
  });
  it('friendly fraud also happens on keys that are reported compromised, before and after the first proposal; stolen keys likewise', () => {
    for (const plan of PLANS.slice(0, 20)) {
      const steps = stepsOf(plan);
      const eventOf = new Map(plan.keyEvents.map(e => [e.key, e]));
      for (const d of plan.disputes) {
        const { cause, variant } = plan.truth[d.disputeRef];
        const event = eventOf.get(steps.get(d.stepIds[0]).key);
        const what = event && `${event.reasonCode}:${event.day < DELAY_DAYS[0] ? 'before' : event.day > DELAY_DAYS[1] ? 'after' : 'between'}`;
        const expected = { key_reported_before: 'key_compromised:before', key_reported_after: 'key_compromised:after', reported_before: 'key_compromised:before', reported_after: 'key_compromised:after', retired: 'key_retired:before' }[variant];
        if (expected) expect(what, variant).toBe(expected); else expect(what?.startsWith('key_compromised') ?? false, `${cause}/${variant}`).toBe(false);
      }
    }
  });
});

describe('nothing but the ground truth tells a cause', () => {
  const groups = Object.groupBy(ALL, x => x.t.cause);
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  it('delay: one range, and the same mean for every cause', () => {
    for (const [cause, list] of Object.entries(groups)) {
      const delays = list.map(x => x.d.delayDays);
      expect([Math.min(...delays), Math.max(...delays)], cause).toEqual([...DELAY_DAYS]);
      expect(Math.abs(mean(delays) - 13.5), cause).toBeLessThan(1);   // 792 or more per cause: four standard errors
    }
  });
  it('amount: what was charged, for every cause', () => {
    for (const { plan, d } of ALL.slice(0, 5 * DISPUTES_PER_RUN)) for (const id of d.stepIds) expect(d.amountCents).toBe(stepsOf(plan).get(id).amountCents);
  });
  it('amount: about the same for every cause; only outside_mandate differs, by its definition (over the cap)', () => {
    const middle = (list) => list.map(x => x.d.amountCents).sort((a, b) => a - b)[Math.floor(list.length / 2)];
    const { outside_mandate: outside, ...others } = groups;
    for (const [cause, list] of Object.entries(others)) {
      expect(Math.abs(mean(list.map(x => x.d.amountCents)) / 3160 - 1), cause).toBeLessThan(0.05);
      expect(Math.abs(middle(list) / 3100 - 1), cause).toBeLessThan(0.05);
    }
    expect(mean(outside.map(x => x.d.amountCents))).toBeGreaterThan(1.5 * 3160);
  });
  it('network: that of the account\'s card, about the same share for every cause', () => {
    const share = Object.fromEntries(Object.entries(groups).map(([c, list]) => [c, mean(list.map(x => Number(x.d.network === 'visa')))]));
    for (const [cause, s] of Object.entries(share)) expect(Math.abs(s - 0.6), `${cause} ${s}`).toBeLessThan(0.1);   // three of the five invented BINs
    for (const { d } of ALL) expect(['visa', 'mastercard']).toContain(d.network);
  });
  it('reason: fraud for every cause but other_reason, whose definition is another reason', () => {
    for (const { d, t } of ALL) expect(d.reasonCategory).toBe(t.cause === 'other_reason' ? t.variant : 'fraud');
  });
  it('ids: one form, numbered in the order of the delays; the plan rows say nothing else', () => {
    for (const { d } of ALL) {
      expect(d.disputeRef).toMatch(/^PDR-[A-P]{16}$/);
      expect(d.eventId).toMatch(/^PDE-[A-P]{16}$/);
      expect(Object.keys(d).sort()).toEqual(['amountCents', 'delayDays', 'disputeRef', 'eventId', 'network', 'reasonCategory', 'reasonCode', 'responseDays', 'stepIds']);
      expect(d.responseDays).toBe(RESPONSE_DAYS[d.reasonCategory]);
    }
    for (const plan of PLANS) expect(plan.disputes.map(d => d.delayDays)).toEqual(plan.disputes.map(d => d.delayDays).sort((a, b) => a - b));
    expect(new Set(ALL.map(x => x.d.disputeRef)).size).toBe(ALL.length);
  });
  it('position within a day: no cause comes first', () => {
    const place = Object.fromEntries(Object.keys(CAUSES).map(c => [c, []]));
    for (const plan of PLANS) plan.disputes.forEach((d, i) => place[plan.truth[d.disputeRef].cause].push(i / DISPUTES_PER_RUN));
    for (const [cause, list] of Object.entries(place)) expect(Math.abs(mean(list) - 0.5), cause).toBeLessThan(0.05);
  });
});

describe('which purchases are disputed', () => {
  const plan = planOf(7);
  it('follows the answers: each dispute gets its checkout, each label its cause, and a race the purchase that was refused', () => {
    const { outcomes, handoffs } = answersOf(plan);
    const r = resolveDisputes(plan, { outcomes, handoffs });
    expect(r.problems).toEqual([]);
    expect(r.disputes.length).toBe(DISPUTES_PER_RUN);
    const byStep = new Map(outcomes.map(o => [o.stepId, o]));
    for (const d of r.disputes) expect(requestIdOfCheckout(d.checkoutId)).toBe(byStep.get(d.stepId).requestId);
    const races = r.disputes.filter(d => plan.truth[d.disputeRef].variant === 'cap_race');
    expect(races.map(d => byStep.get(d.stepId).codes)).toEqual([['cumulative_cap_exceeded'], ['cumulative_cap_exceeded']]);
    const told = r.labels.filter(l => l.k4);
    expect(told.length).toBe(DISPUTES_PER_RUN);
    for (const l of told) expect(l.k4).toEqual({ disputeRef: expect.any(String), ...plan.truth[l.k4.disputeRef] });
    expect(r.labels.map(({ k4: _k4, ...l }) => l)).toEqual(plan.labels);
  });
  it('a purchase that was answered otherwise, not paid or not handed over is a problem, not a missing row', () => {
    const { outcomes, handoffs } = answersOf(plan);
    const plain = plan.disputes.find(d => plan.truth[d.disputeRef].variant === 'plain').stepIds[0];
    const swap = (over) => outcomes.map(o => (o.stepId === plain ? { ...o, ...over } : o));
    expect(resolveDisputes(plan, { outcomes: swap({ verdict: 'invalid', codes: ['replay'] }), handoffs }).problems).toEqual([`${plain}:dispute_answer_unexpected`]);
    expect(resolveDisputes(plan, { outcomes, handoffs: new Map([...handoffs, [plain, { status: 'submitted', issuer: 'declined' }]]) }).problems).toEqual([`${plain}:dispute_not_paid`]);
    expect(resolveDisputes(plan, { outcomes, handoffs: new Map([...handoffs].filter(([k]) => k !== plain)) }).problems).toEqual([`${plain}:dispute_not_paid`]);
    expect(resolveDisputes(plan, { outcomes: outcomes.filter(o => o.stepId !== plain), handoffs }).problems).toEqual([`${plain}:dispute_answer_unexpected`]);
  });
  it('the event has the fields of the schema and no cause', () => {
    const { disputes } = resolveDisputes(plan, answersOf(plan));
    const words = new RegExp([...Object.keys(CAUSES), ...Object.values(CAUSES).flatMap(c => Object.keys(c.variants)), 'cause', 'victim', 'friendly', 'compromis'].filter(w => !['not_received', 'not_as_described', 'plain', 'retired', 'single'].includes(w)).join('|'), 'i');
    for (const d of disputes) {
      const e = disputeEventFor({ runId: plan.runId, dispute: d, openedMs: ANCHOR, dayMs: 60000 });
      expect(Object.keys(e)).toEqual([...DISPUTE_KEYS]);
      expect(words.exec(JSON.stringify(e))?.[0]).toBeUndefined();
      expect(Date.parse(e.dueAt) - Date.parse(e.openedAt)).toBe(d.responseDays * 60000);
    }
    expect(words.test('friendly_fraud')).toBe(true);
  });
});
