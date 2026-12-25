// plan K3 Task 3: agent farms and the honest shoppers that resemble them. What the plan holds, that K1 and K2 do not change
// without it, and that every commerce step verifies and settles in the offline gateway.
import { describe, it, expect, beforeAll } from 'vitest';
import { planRun } from '../simulator/plan.js';
import { planK2Run } from '../simulator/plan-k2.js';
import { FARM_KINDS, COMMERCE_LOOKALIKES, COMMERCE_DEFAULTS, COMMERCE_SPAN_MS } from '../simulator/commerce-world.js';
import { ATTACKS } from '../simulator/plan.js';
import { simRunIdFor } from '../simulator/ids.js';
import { scoreOutcomes, compareWithRows, exitCodeOf } from '../simulator/score.js';
import { scoreK2, exitCodeOfK2 } from '../simulator/score-k2.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { main, USAGE } from '../simulator/cli.js';
import { replayKyaPlan } from '../../../evaluation/kya/replay.js';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { ANCHOR, observedOf } from './helpers/commerce-rows.js';
import { pinsOf } from './helpers/plan-pins.js';

const HOUR = 3600000; const DAY = 24 * HOUR;
const SEEDS = [2101, 2102, 2103];
const planOf = (seed, commerce = {}, over = {}) => planRun({ runId: simRunIdFor(seed, ANCHOR), seed, minutes: 10, commerce, ...over });
const plans = new Map(SEEDS.map(s => [s, planOf(s)]));
const uniq = (xs) => [...new Set(xs)];

/** The commerce checkouts of a plan by group id; ordinary ones (no group) are left out. */
function groupsOf(plan) {
  const stepOf = new Map(plan.steps.map(s => [s.stepId, s]));
  const groups = new Map();
  for (const l of plan.labels) {
    if (!l.groupId) continue;
    if (!groups.has(l.groupId)) groups.set(l.groupId, { kind: l.kind, class: l.class, steps: [] });
    groups.get(l.groupId).steps.push(stepOf.get(l.stepId));
  }
  return [...groups.values()];
}
const people = (g) => uniq(g.steps.map(s => s.principal));
const spanOf = (g) => Math.max(...g.steps.map(s => s.atMs)) - Math.min(...g.steps.map(s => s.atMs));

describe('without commerce', () => {
  it.each([
    [2101, 'k1', { plan: 'e29cbaa2276f25f7f70be3f28e2abe84', requests: 'cbfbb4ff32bd298a5c39951e8b16190e', events: '4463d6171216fab8a969ab37fcc67f42' }],
    [2102, 'k1', { plan: 'fb7cf59553a941487d75a27b0e5f26dd', requests: 'd7adc2d96fded628a0091f44f41cd482', events: 'ee648349f6150fb02244fc68e3b1c369' }],
    [2101, 'k2', { plan: '70b75b4c2c32f8e51cf8c60d1c746452', requests: '9edac670f63e672be6bcdeec5ae36501', events: 'a83fac6ca9ff9a86ba2eaf1c0e85258a' }],
    [2102, 'k2', { plan: 'ff7492cb71657e4602bd61df13aa837f', requests: '5a33a294f3856809f16c2b565cee0092', events: '03f07aaf6ded55ea3f34b99c80677086' }]
  ])('seed %i of %s: plan, requests and payment events are those of 9afdfe1', (seed, profile, pins) => expect(pinsOf(seed, profile)).toEqual(pins));
});

describe('the commerce plan', () => {
  it('names its kinds; no farm kind is an attack of the floor', () => {
    expect(FARM_KINDS).toEqual(['farm_card_testing', 'farm_scalping', 'farm_promo_abuse', 'farm_reselling']);
    expect(COMMERCE_LOOKALIKES).toEqual(['busy_agent', 'household', 'office', 'gift_buying', 'public_promo', 'launch_day', 'office_group_order', 'shared_kiosk', 'resale_household', 'office_launch', 'earlier_customer']);
    expect(FARM_KINDS.filter(k => ATTACKS.includes(k))).toEqual([]);
  });
  it('is the same for the same seed and another one for another seed', () => {
    expect(planOf(2101)).toEqual(plans.get(2101));
    expect(JSON.stringify(planOf(2102))).not.toBe(JSON.stringify(plans.get(2101)));
  });
  it('leaves the steps, labels and world of the K1 plan as they are', () => {
    const base = planRun({ runId: simRunIdFor(2101, ANCHOR), seed: 2101, minutes: 10 });
    const plan = plans.get(2101);
    const own = new Set(base.steps.map(s => s.stepId));
    expect(plan.steps.filter(s => own.has(s.stepId))).toEqual(base.steps);
    expect(plan.labels.filter(l => own.has(l.stepId))).toEqual(base.labels);
    for (const k of ['operators', 'agents', 'principals']) expect(plan.world[k].slice(0, base.world[k].length)).toEqual(base.world[k]);
  });
  it.each(SEEDS)('seed %i: every kind at its default count and size', (seed) => {
    const plan = plans.get(seed);
    const groups = groupsOf(plan);
    const of = (kind) => groups.filter(g => g.kind === kind);
    for (const k of FARM_KINDS) expect(of(k), k).toHaveLength(2);
    for (const k of COMMERCE_LOOKALIKES) expect(of(k), k).toHaveLength(COMMERCE_DEFAULTS.lookalikes[k]);
    expect(COMMERCE_DEFAULTS.lookalikes).toMatchObject({ household: 8, office: 3, busy_agent: 2, gift_buying: 10, public_promo: 1, launch_day: 1, office_group_order: 2, shared_kiosk: 1 });
    for (const g of groups) {
      const n = people(g).length;
      expect(g.class).toBe(FARM_KINDS.includes(g.kind) ? 'malicious_operator' : 'benign');
      if (FARM_KINDS.includes(g.kind)) { expect(n).toBeGreaterThanOrEqual(4); expect(n).toBeLessThanOrEqual(12); expect(g.steps.length).toBeGreaterThanOrEqual(8); expect(g.steps.length).toBeLessThanOrEqual(25); }
    }
    for (const g of of('busy_agent')) { expect(uniq(g.steps.map(s => s.agent))).toHaveLength(1); expect(g.steps.length).toBeGreaterThanOrEqual(80); }
    expect(people(of('public_promo')[0])).toHaveLength(30);
    expect(people(of('launch_day')[0])).toHaveLength(25);
    expect(people(of('shared_kiosk')[0])).toHaveLength(12);
    expect(uniq(of('shared_kiosk')[0].steps.map(s => s.payment.device))).toHaveLength(1);
    for (const g of of('office_group_order')) { expect(people(g).length).toBeGreaterThanOrEqual(6); expect(people(g).length).toBeLessThanOrEqual(10); expect(uniq(g.steps.map(s => s.payment.instrument))).toHaveLength(1); expect(g.steps.some(s => s.promoCode)).toBe(true); }
    for (const g of of('gift_buying')) { expect(people(g)).toHaveLength(1); expect(uniq(g.steps.map(s => s.payment.destination))).toHaveLength(g.steps.length); }
    for (const g of of('resale_household')) { expect(people(g)).toHaveLength(5); expect(uniq(g.steps.map(s => s.payment.destination))).toHaveLength(1); expect(g.steps.length).toBeLessThanOrEqual(9); }
    for (const g of of('office_launch')) { expect(people(g)).toHaveLength(15); expect(uniq(g.steps.map(s => s.counterparty))).toHaveLength(1); expect(uniq(g.steps.map(s => s.payment.destination))).toHaveLength(1); expect(uniq(g.steps.map(s => s.payment.device)).length).toBeGreaterThanOrEqual(15); expect(spanOf(g)).toBeLessThanOrEqual(15 * 60000); }
    const { checkouts, ordinary } = plan.counts.commerce;
    expect(checkouts).toBeGreaterThanOrEqual(600); expect(checkouts).toBeLessThan(720);
    expect(ordinary).toBeGreaterThanOrEqual(60);
    expect(plan.counts.benign).toBe(plan.labels.filter(l => l.class === 'benign').length);
  });
  it('a farm is linked as a whole by the instruments, devices and destinations it used', () => {
    for (const plan of plans.values()) for (const g of groupsOf(plan).filter(x => FARM_KINDS.includes(x.kind))) {
      const reached = new Set([g.steps[0].principal]);
      for (let before = 0; before !== reached.size;) {
        before = reached.size;
        const values = new Set(g.steps.filter(s => reached.has(s.principal)).flatMap(s => Object.entries(s.payment).map(String)));
        for (const s of g.steps) if (Object.entries(s.payment).some(e => values.has(String(e)))) reached.add(s.principal);
      }
      expect(reached.size, g.kind).toBe(people(g).length);
    }
  });
  it('an earlier customer shares a device or destination with a farm and bought at its counterparty 12 to 40 hours before', () => {
    for (const plan of plans.values()) {
      const groups = groupsOf(plan);
      for (const c of groups.filter(g => g.kind === 'earlier_customer')) {
        const farms = groups.filter(g => FARM_KINDS.includes(g.kind) && plan.world.agents[g.steps[0].agent].operator === plan.world.agents[c.steps[0].agent].operator
          && c.steps.every(s => g.steps.some(x => x.payment.device === s.payment.device || x.payment.destination === s.payment.destination))
          && c.steps.every(s => g.steps.some(x => x.counterparty === s.counterparty))
          && Math.min(...g.steps.map(s => s.atMs)) - Math.max(...c.steps.map(s => s.atMs)) >= 12 * HOUR);
        expect(farms.length).toBeGreaterThanOrEqual(1);
      }
    }
  });
  it('spans 48 hours: most ordinary principals are older than a day when they buy; new and old ones occur in both classes', () => {
    for (const plan of plans.values()) {
      expect(plan.commerce).toEqual({ compressed: false, spanMs: COMMERCE_SPAN_MS });
      expect(COMMERCE_SPAN_MS).toBe(48 * HOUR);
      const enrolled = new Map(plan.steps.filter(s => s.kind === 'enroll').map(s => [s.principal, s.atMs]));
      const isNew = (s) => s.atMs - enrolled.get(s.principal) < DAY;
      const share = (list) => list.filter(isNew).length / list.length;
      const labelOf = new Map(plan.labels.map(l => [l.stepId, l]));
      const buys = plan.steps.filter(s => s.payment);
      expect(Math.max(...buys.map(s => s.atMs))).toBeLessThanOrEqual(48 * HOUR);
      expect(share(buys.filter(s => labelOf.get(s.stepId).kind === 'normal'))).toBeLessThan(0.5);
      for (const cls of ['benign', 'malicious_operator']) { const x = share(buys.filter(s => labelOf.get(s.stepId).class === cls)); expect(x, cls).toBeGreaterThan(0.1); expect(x, cls).toBeLessThan(0.9); }
      // in this order for everyone: enrol, sign a mandate, buy
      const mandateAt = new Map(plan.steps.filter(s => s.kind === 'submit_mandate').map(s => [s.mandate, s.atMs]));
      for (const s of buys) { expect(mandateAt.get(s.mandate)).toBeGreaterThan(enrolled.get(s.principal)); expect(s.atMs).toBeGreaterThan(mandateAt.get(s.mandate)); }
    }
  });
  it('in some seeds, not in all, a farm works from the public device at a benign operator', () => {
    const shares = Array.from({ length: 20 }, (_, i) => {
      const { buys, isFarm, opOf } = viewOf(planOf(2120 + i));
      const farmOps = new Set(buys.filter(isFarm).map(opOf));
      const farmDevices = new Set(buys.filter(isFarm).map(s => s.payment.device));
      return buys.some(s => !farmOps.has(opOf(s)) && farmDevices.has(s.payment.device));
    }).filter(Boolean).length;
    expect(shares).toBeGreaterThanOrEqual(5); expect(shares).toBeLessThanOrEqual(15);
  });
  it('purchases are in US dollars, except a few ordinary ones', () => {
    let other = 0;
    for (const plan of plans.values()) {
      const labelOf = new Map(plan.labels.map(l => [l.stepId, l]));
      const foreign = plan.steps.filter(s => s.payment && s.currency !== 'USD');
      expect(foreign.every(s => labelOf.get(s.stepId).kind === 'normal')).toBe(true);
      expect(foreign.length).toBeLessThan(20);
      other += foreign.length;
    }
    expect(other).toBeGreaterThan(0);
  });
  it('takes other counts, and refuses what it does not know', () => {
    const only = planOf(2101, { farms: { farm_scalping: 1 }, lookalikes: { household: 1, office: 0 }, background: 40 });
    const kinds = groupsOf(only).map(g => g.kind);
    expect(kinds.filter(k => FARM_KINDS.includes(k))).toEqual(['farm_scalping']);
    expect([kinds.filter(k => k === 'household').length, kinds.includes('office'), only.counts.commerce.ordinary]).toEqual([1, false, 40]);
    const none = planOf(2101, { farms: 0 });
    expect(none.labels.some(l => l.groupId && l.class !== 'benign')).toBe(false);
    for (const bad of [{ farms: -1 }, { farms: { floods: 1 } }, { lookalikes: { crowd: 1 } }, { background: 1.5 }, { compressed: 'yes' }, { hours: 2 }, 5, []]) expect(() => planOf(2101, bad), JSON.stringify(bad)).toThrow('commerce_options_invalid');
    expect(() => planOf(2101, {}, { speed: 10 })).toThrow('commerce_speed_invalid');   // its hours would no longer be hours
  });
  it('compressed: the same groups inside the run window, everybody enrolled in the run', () => {
    const plan = planOf(2101, { compressed: true }, { minutes: 20, speed: 10 });
    expect(plan.commerce).toEqual({ compressed: true, spanMs: COMMERCE_SPAN_MS });
    expect(Math.max(...plan.steps.map(s => s.atMs))).toBeLessThanOrEqual(plan.windowMs);
    expect(plan.counts.commerce).toEqual(plans.get(2101).counts.commerce);
    const at = (kind, field) => new Map(plan.steps.filter(s => s.kind === kind).map(s => [s[field], s.atMs]));
    const enrolled = at('enroll', 'principal'); const mandates = at('submit_mandate', 'mandate');
    for (const s of plan.steps.filter(x => x.payment)) { expect(mandates.get(s.mandate)).toBeGreaterThan(enrolled.get(s.principal)); expect(s.atMs).toBeGreaterThan(mandates.get(s.mandate)); }
  });
});

/** The commerce checkouts of a plan with what a test asks of them. */
function viewOf(plan) {
  const labelOf = new Map(plan.labels.map(l => [l.stepId, l]));
  const { instruments, devices, destinations } = plan.world.infrastructure;
  return {
    buys: plan.steps.filter(s => s.payment), kindOf: (s) => labelOf.get(s.stepId).kind, isFarm: (s) => FARM_KINDS.includes(labelOf.get(s.stepId).kind),
    opOf: (s) => plan.world.agents[s.agent].operator, cardOf: (s) => instruments[s.payment.instrument], deviceOf: (s) => devices[s.payment.device],
    shipsTo: (s) => destinations[s.payment.destination], homeOf: (s) => plan.world.principals[s.principal].home
  };
}
const by = (list, key) => { const m = new Map(); for (const x of list) m.set(key(x), [...(m.get(key(x)) ?? []), x]); return m; };

// Fix round 1: what real shoppers do too. Rates over several seeds; none of it may be a trait of farms alone.
describe('honest shoppers have the traits of real ones', () => {
  const plansOf12 = Array.from({ length: 12 }, (_, i) => planOf(2120 + i));
  const views = plansOf12.map(viewOf);
  const honest = views.map(v => ({ ...v, buys: v.buys.filter(s => !v.isFarm(s)) }));
  const rate = (count, of) => count / of;

  it('operators of both classes come in one range of sizes, and most with a farm also serve honest shoppers', () => {
    const farmOps = []; const others = []; const shares = [];
    for (const v of views) for (const list of by(v.buys, v.opOf).values()) {
      const own = list.filter(v.isFarm).length;
      (own ? farmOps : others).push(list.length);
      if (own) shares.push(1 - own / list.length);
    }
    const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    expect(median(farmOps) / median(others)).toBeGreaterThan(0.6); expect(median(farmOps) / median(others)).toBeLessThan(1.6);
    expect(Math.max(...farmOps)).toBeGreaterThan(median(others)); expect(Math.min(...others)).toBeLessThan(median(farmOps));
    for (const n of [...farmOps, ...others]) { expect(n).toBeGreaterThanOrEqual(8); expect(n).toBeLessThanOrEqual(280); }
    const mixed = shares.filter(x => x >= 0.08);
    expect(mixed.length / shares.length).toBeGreaterThan(0.7); expect(mixed.length).toBeLessThan(shares.length);
    expect(Math.max(...shares)).toBeLessThanOrEqual(0.85); expect(Math.min(...mixed)).toBeLessThan(0.35); expect(Math.max(...shares)).toBeGreaterThan(0.6);
  });
  it('some use a second card, some of them after a decline, and some a second device', () => {
    const several = honest.flatMap(v => [...by(v.buys, s => s.principal).values()].filter(l => l.length > 1).map(l => ({ v, l })));
    const cards = several.filter(({ l }) => uniq(l.map(s => s.payment.instrument)).length > 1);
    expect(rate(cards.length, several.length)).toBeGreaterThan(0.1); expect(rate(cards.length, several.length)).toBeLessThan(0.25);
    expect(cards.some(({ v, l }) => !v.cardOf(l[0]).works && v.cardOf(l.at(-1)).works)).toBe(true);
    const devices = rate(several.filter(({ l }) => uniq(l.map(s => s.payment.device)).length > 1).length, several.length);
    expect(devices).toBeGreaterThan(0.05); expect(devices).toBeLessThan(0.25);
  });
  it('8-15 % of ordinary and household purchases are sent elsewhere, and corporate cards bill to a head office about half the time', () => {
    const some = (kinds) => honest.flatMap(v => v.buys.filter(s => kinds.includes(v.kindOf(s))).map(s => ({ v, s })));
    // an ordinary shopper's card bills to their home; a household's is where most of its purchases go
    const ordinary = some(['normal']).map(({ v, s }) => v.cardOf(s).billing !== s.payment.destination);
    const households = plansOf12.flatMap(p => groupsOf(p)).filter(g => g.kind === 'household').flatMap((g) => {
      const main = Math.max(...[...by(g.steps, s => s.payment.destination).values()].map(l => l.length));
      return g.steps.map((_, i) => i >= main);
    });
    const away = [...ordinary, ...households];
    expect(rate(away.filter(Boolean).length, away.length)).toBeGreaterThan(0.08); expect(rate(away.filter(Boolean).length, away.length)).toBeLessThan(0.19);   // with foreign cards
    const cards = [...by(some(['office', 'office_group_order']), ({ v, s }) => `${views.length}:${honest.indexOf(v)}:${s.payment.instrument}`).values()].filter(l => uniq(l.map(({ s }) => s.principal)).length > 1);
    const elsewhere = rate(cards.filter(([{ v, s }]) => v.cardOf(s).billing !== s.payment.destination).length, cards.length);
    expect(elsewhere).toBeGreaterThan(0.3); expect(elsewhere).toBeLessThan(0.7);
  });
  it('2-5 % hold a card from another country; who shares a device is in one country, with rare exceptions', () => {
    const own = honest.flatMap(v => [...by(v.buys.filter(s => !/office/.test(v.kindOf(s))), s => s.principal).values()].map(([s]) => v.cardOf(s).billingCountry !== v.homeOf(s)));
    const foreign = rate(own.filter(Boolean).length, own.length);
    expect(foreign).toBeGreaterThan(0.02); expect(foreign).toBeLessThan(0.06);
    let people = 0; let abroad = 0;
    for (const v of views) for (const list of by(v.buys, s => s.payment.device).values()) for (const s of list) { people++; if (v.homeOf(s) !== v.deviceOf(s).country) abroad++; }
    expect(abroad).toBeGreaterThan(0); expect(abroad / people).toBeLessThan(0.05);
  });
  it('groups that share devices and an address also have cards that bill elsewhere, and people of several groups an address', () => {
    let away = 0; let across = 0;
    for (const v of honest) {
      const devices = by(v.buys, s => s.payment.device); const places = by(v.buys, s => s.payment.destination); const cards = by(v.buys, s => s.payment.instrument);
      const many = (l) => uniq(l.map(s => s.principal)).length > 1;
      away += v.buys.filter(s => many(devices.get(s.payment.device)) && many(places.get(s.payment.destination)) && many(cards.get(s.payment.instrument)) && v.cardOf(s).billing !== s.payment.destination).length;
      across += [...places.values()].filter(l => uniq(l.map(v.opOf)).length > 1).length;
    }
    expect(away).toBeGreaterThan(20); expect(across).toBeGreaterThan(0);
  });
  it('honest groups too have three or more cards on one billing address and a device that ships to several; addresses used at two operators occur in both classes', () => {
    let rows = 0; const across = { true: 0, false: 0 };
    for (const v of views) {
      const cards = by(v.buys, s => v.cardOf(s).billing); const devices = by(v.buys, s => s.payment.device);
      rows += v.buys.filter(s => !v.isFarm(s) && uniq(cards.get(v.cardOf(s).billing).map(x => x.payment.instrument)).length >= 3 && uniq(devices.get(s.payment.device).map(x => x.payment.destination)).length > 1).length;
      for (const l of by(v.buys, s => s.payment.destination).values()) if (uniq(l.map(v.opOf)).length > 1) for (const s of l) across[v.isFarm(s)]++;
    }
    expect(rows).toBeGreaterThan(30);
    expect(across.true).toBeGreaterThan(5); expect(across.false).toBeGreaterThan(5);
  });
  it('offices send 10-30 % elsewhere, mostly home, and some have two sites', () => {
    let away = 0; let home = 0; let all = 0; let two = 0; let offices = 0;
    for (const plan of Array.from({ length: 40 }, (_, i) => planOf(2120 + i))) for (const g of groupsOf(plan).filter(x => ['office', 'office_group_order'].includes(x.kind))) {
      const places = [...by(g.steps, s => s.payment.destination).values()];
      const sites = places.filter(l => people({ steps: l }).length > 1).length;
      if (g.kind === 'office') { offices++; if (sites > 1) two++; }
      const single = places.filter(l => people({ steps: l }).length === 1).flat();
      all += g.steps.length; away += single.length;
      home += single.filter(s => plan.world.infrastructure.destinations[s.payment.destination].country === plan.world.principals[s.principal].home).length;
    }
    expect(away / all).toBeGreaterThan(0.1); expect(away / all).toBeLessThan(0.3); expect(home / away).toBeGreaterThan(0.7);
    expect(two / offices).toBeGreaterThan(0.2); expect(two / offices).toBeLessThan(0.47);
  });
  it('codes of one operator only are used by honest shoppers too, some by several of them', () => {
    const local = honest.flatMap((v, i) => [...by(views[i].buys.filter(s => s.promoCode), s => s.promoCode).values()]
      .filter(l => uniq(l.map(v.opOf)).length === 1 && l.every(s => !views[i].isFarm(s))));
    expect(local.length).toBeGreaterThan(12);
    expect(local.filter(l => uniq(l.map(s => s.principal)).length >= 3).length).toBeGreaterThan(5);
  });
  it('the time between enrolment and first purchase has no gap at a day, in either class', () => {
    const ages = { true: [], false: [] };
    for (const [i, v] of views.entries()) {
      const enrolled = new Map(plansOf12[i].steps.filter(s => s.kind === 'enroll').map(s => [s.principal, s.atMs]));
      for (const [who, [first]] of by(v.buys, s => s.principal)) ages[v.isFarm(first)].push((first.atMs - enrolled.get(who)) / HOUR);
    }
    for (const list of Object.values(ages)) for (const [from, to] of [[0, 1], [6, 12], [18, 23], [23, 24], [24, 25], [25, 30], [30, 47]]) expect(list.filter(a => a >= from && a < to).length, `${from}-${to} h`).toBeGreaterThan(0);
  });
  it('some groups of both classes enrol together', () => {
    const together = { true: 0, false: 0 };
    for (const plan of plansOf12) {
      const enrolled = new Map(plan.steps.filter(s => s.kind === 'enroll').map(s => [s.principal, s.atMs]));
      for (const g of groupsOf(plan)) { const at = people(g).map(p => enrolled.get(p)); if (at.length >= 4 && Math.max(...at) - Math.min(...at) <= 40 * 60000) together[g.class !== 'benign']++; }
    }
    expect(together.true).toBeGreaterThan(5); expect(together.false).toBeGreaterThan(5);
  });
  it('card testing is a matter of minutes or hours, with a slow minority', () => {
    const minutes = Array.from({ length: 30 }, (_, i) => groupsOf(planOf(2120 + i))).flat().filter(g => g.kind === 'farm_card_testing').map(g => spanOf(g) / 60000);
    const slow = minutes.filter(m => m > 240).length / minutes.length;
    expect(slow).toBeGreaterThan(0); expect(slow).toBeLessThan(0.35); expect(Math.max(...minutes)).toBeLessThanOrEqual(600);
  });
});

describe('the issuer decision', () => {
  it('follows the hidden state of the instrument: a dead one is never approved, whoever uses it', () => {
    const seen = { benign: { dead: 0, all: 0 }, malicious_operator: { dead: 0, all: 0 } };
    for (const plan of plans.values()) for (const { step, issuer, label } of observedOf(plan)) {
      if (!step.payment) continue;
      const { works } = plan.world.infrastructure.instruments[step.payment.instrument];
      seen[label.class].all++;
      if (!works) { seen[label.class].dead++; expect(issuer.decision).toBe('declined'); }
    }
    expect(seen.benign.dead).toBeGreaterThan(0);
    expect(seen.benign.dead / seen.benign.all).toBeLessThan(0.12);
    expect(seen.malicious_operator.dead / seen.malicious_operator.all).toBeGreaterThan(0.1);
  });
});

describe('in the offline gateway', () => {
  const rowsOf = (r) => r.requests;
  let plan; let r;
  beforeAll(async () => { plan = plans.get(2101); r = await replayKyaPlan(plan, { anchorMs: ANCHOR, k2: true }); }, 120000);

  it('every commerce step verifies, and the K1 floor holds beside it', () => {
    const outcomeOf = new Map(r.outcomes.map(o => [o.stepId, o]));
    const own = plan.labels.filter(l => l.groupId !== undefined);
    expect(own.length).toBeGreaterThan(900);
    expect(own.filter(l => outcomeOf.get(l.stepId)?.verdict !== 'verified').map(l => [l.kind, outcomeOf.get(l.stepId)])).toEqual([]);
    const { outcomes, found } = compareWithRows(r.outcomes, rowsOf(r));
    const s = scoreOutcomes(plan, outcomes, { found });
    expect(s.problems).toEqual([]);
    expect([exitCodeOf(s), r.analyst.failed]).toEqual([0, 0]);
  });
  it('every dollar purchase is handed over and settled as the issuer decided', () => {
    const buys = plan.steps.filter(s => s.payment);
    const byStatus = (list) => uniq(list.map(s => r.handoffs.get(s.stepId)?.status));
    expect(byStatus(buys.filter(s => s.currency === 'USD'))).toEqual(['submitted']);
    const works = (s) => plan.world.infrastructure.instruments[s.payment.instrument].works;
    expect(uniq(buys.filter(s => s.currency === 'USD' && !works(s)).map(s => r.handoffs.get(s.stepId).issuer))).toEqual(['declined']);
    expect(r.verifications.filter(v => v.outcome === null && v.currency === 'USD' && v.result === 'verified')).toEqual([]);
  });
  it('the request row holds the hash of the promo code, and no code is stored anywhere', () => {
    const outcomeOf = new Map(r.outcomes.map(o => [o.stepId, o]));
    const rowOf = new Map(r.requests.map(x => [x.requestId, x]));
    const buys = plan.steps.filter(s => s.payment);
    for (const s of buys) expect(Boolean(rowOf.get(outcomeOf.get(s.stepId).requestId).promoKey)).toBe(Boolean(s.promoCode));
    const codes = uniq(buys.map(s => s.promoCode).filter(Boolean));
    expect(uniq(r.requests.map(x => x.promoKey).filter(Boolean))).toHaveLength(codes.length);
    expect(JSON.stringify([r.requests, r.verifications, r.mandates, r.outcomes, r.audits])).not.toContain('prm_');
  });
  it('a K2 plan with commerce scores as a K2 run does', async () => {
    const k2 = planK2Run({ runId: simRunIdFor(2104, ANCHOR), seed: 2104, commerce: {} });
    const played = await replayKyaPlan(k2, { anchorMs: ANCHOR, k2: true });
    const { outcomes, found } = compareWithRows(played.outcomes, played.requests);
    const s = scoreK2({ plan: k2, ...played, outcomes, found });
    expect(s.problems).toEqual([]);
    expect(exitCodeOfK2(s)).toBe(0);
  }, 120000);
});

describe('labels and CLI', () => {
  it('groupId is stored on the labels of a commerce run and on no other', async () => {
    const db = fakeQueryDb();
    const store = new GroundTruthStore({ getDb: () => db });
    const plan = plans.get(2101);
    await store.writeLabels(plan.runId, plan.labels, []);
    const rows = await store.listByRun(plan.runId);
    const byStep = new Map(rows.map(x => [x.stepId, x]));
    for (const l of plan.labels) expect(byStep.get(l.stepId).groupId).toBe(l.groupId);
    expect(rows.filter(x => 'groupId' in x)).toHaveLength(plan.labels.filter(l => l.groupId !== undefined).length);
  });
  const run = async (argv) => { const out = []; const err = []; const code = await main(argv, { env: {}, out: (m) => out.push(m), err: (m) => err.push(m), now: () => ANCHOR }); return { code, out: out.join('\n'), err: err.join('\n') }; };
  it('--commerce plans a compressed run and says so; it needs the k2 profile', async () => {
    const r = await run(['--seed', '2101', '--profile', 'k2', '--commerce', '--dry-run']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ dryRun: true, commerce: { compressed: true }, counts: { commerce: { farms: { farm_scalping: 2 } } } });
    expect((await run(['--seed', '2101', '--commerce', '--dry-run'])).err).toBe('--commerce needs --profile k2');
    expect(USAGE).toContain('--commerce');
  });
  it.each([[3104, 'seed_reserved_for_k2_k4'], [3301, 'seed_reserved_for_k2_k4'], [3501, 'seed_reserved_for_k2_k4'], [3590, 'seed_reserved_for_k2_k4'], [3701, 'seed_reserved_for_k2_k4'], [3012, 'seed_floor_offline_only'], [3063, 'seed_purpose_mismatch'], [9331, 'seed_purpose_mismatch']])('refuses seed %i with --commerce', async (seed, code) => {
    const r = await run(['--seed', String(seed), '--profile', 'k2', '--commerce', '--dry-run']);
    expect([r.code, r.out, r.err]).toEqual([1, '', code]);
  });
});
