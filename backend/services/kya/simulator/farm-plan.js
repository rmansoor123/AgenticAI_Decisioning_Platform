// backend/services/kya/simulator/farm-plan.js — agent farms and the honest shoppers that resemble them (plan K3 Task 3), added to a
// K1 or K2 plan. All requests are signed, inside their mandates and verify; what is wrong with a farm is only visible across its
// checkouts. So a farm and an honest group are made by one function (groupOf) from one kind of description (GROUPS), and differ
// in the ranges they draw from. The ranges overlap on purpose, and are not fitted to any rule: some farms stay below what a rule can
// see, some honest groups go above it. Which is which is only on the labels (class, kind, groupId), which go to kya_ground_truth.
//
// Time. The plan spans 48 simulated hours. Most shoppers enrolled more than a day before they buy, some later, in both classes,
// so that windows of minutes, an hour and a day all say something. That needs a virtual clock (the offline replay, speed 1).
// A live run lasts minutes: with `compressed` the same 48 hours are pressed into the run's window. Then every principal is new
// (the share of new principals is about 1 for everybody), and hours are seconds: such a run shows that the parts work together
// and says nothing about accuracy. The plan carries `commerce.compressed`, for the report to say so.
import { createRng } from '../../ato/simulator/rng.js';
import {
  AMOUNT_RANGES, COMMERCE_DEFAULTS, COMMERCE_LOOKALIKES, COMMERCE_SPAN_MS, FARM_KINDS, OTHER_CATEGORIES, RESALE_CATEGORIES, createCommerceWorld
} from './commerce-world.js';
import { checkoutRefFor, groupIdFor, stepIdFor } from './ids.js';

const S = 1000; const MIN = 60 * S; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
const SETUP_END_MS = 90 * S;            // operators, agents and keys are registered
const KEY_LIFE_MS = 30 * DAY;
const FIRST_SALE_MS = HOUR;
const EARLIER_BY_MS = DAY;              // how long before a farm's first purchase its earlier customers bought
const fault = (code) => Object.assign(new Error(code), { code });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Per kind: how many people and checkouts, over how many minutes, and the shares of their purchases: by people who enrolled less than
 *  a day before (`fresh`), of small and of high amounts, of goods that sell on easily (`resale`), at the group's own shop (`focus`), with
 *  a promo code (`promo`). A pair is a range each group draws from. `code`: the group's own code, a public one, or either.
 *  `instruments`, `devices`, `destinations`: how many the group shares; absent: each person's own. `unknown`: every purchase tries
 *  another instrument, of which that share does not work, from `ranges` issuer ranges. `eachTime`: every purchase goes to another destination. */
const GROUPS = Object.freeze({
  farm_card_testing: { people: [4, 12], checkouts: [8, 25], minutes: [15, 600], fresh: [0.2, 0.9], small: [0.5, 1], high: [0, 0.2], resale: [0, 0.4], focus: [0.2, 0.9], promo: [0, 0.1], unknown: [0.3, 0.85], ranges: [1, 3], devices: [1, 3], destinations: [1, 4] },
  farm_scalping: { people: [4, 12], checkouts: [8, 25], minutes: [5, 360], fresh: [0.2, 0.9], small: [0, 0.1], high: [0.3, 0.9], resale: [0.6, 1], focus: [0.5, 1], promo: [0, 0.15], instruments: [2, 5], devices: [1, 4], destinations: [2, 6] },
  farm_promo_abuse: { people: [4, 12], checkouts: [8, 25], minutes: [30, 1300], fresh: [0.4, 1], small: [0.1, 0.4], high: [0, 0.3], resale: [0.1, 0.6], focus: [0.2, 0.8], promo: [0.6, 1], code: 'either', instruments: [1, 5], devices: [1, 4], destinations: [1, 5] },
  farm_reselling: { people: [4, 12], checkouts: [8, 25], minutes: [180, 1380], fresh: [0.1, 0.7], small: [0, 0.1], high: [0.3, 0.8], resale: [0.55, 1], focus: [0.1, 0.5], promo: [0, 0.15], instruments: [1, 5], devices: [1, 4], destinations: [1, 3] },
  busy_agent: { people: [18, 35], checkouts: [80, 92], minutes: [1100, 1380], fresh: [0.1, 0.4], small: [0.1, 0.6], high: [0, 0.3], resale: [0.1, 0.5], focus: [0, 0.3], promo: [0, 0.15], ownAgent: true },
  household: { people: [2, 5], checkouts: [3, 10], minutes: [60, 1380], fresh: [0, 0.5], small: [0, 0.4], high: [0, 0.4], resale: [0, 0.6], focus: [0, 0.5], promo: [0, 0.3], instruments: [1, 2], devices: [1, 3], destinations: [1, 1] },
  office: { people: [6, 14], checkouts: [8, 16], minutes: [60, 600], fresh: [0, 0.5], small: [0, 0.5], high: [0, 0.4], resale: [0.1, 0.6], focus: [0.1, 0.7], promo: [0, 0.2], instruments: [1, 5], destinations: [1, 1] },
  gift_buying: { people: [1, 1], checkouts: [3, 7], minutes: [10, 900], fresh: [0, 0.6], small: [0, 0.3], high: [0, 0.4], resale: [0, 0.6], focus: [0, 0.8], promo: [0, 0.2], eachTime: true },
  public_promo: { people: [30, 30], checkouts: [30, 34], minutes: [180, 1200], fresh: [0.3, 0.8], small: [0.1, 0.4], high: [0, 0.3], resale: [0.1, 0.5], focus: [0.3, 1], promo: [0.85, 1], code: 'public' },
  launch_day: { people: [25, 25], checkouts: [25, 30], minutes: [15, 120], fresh: [0.2, 0.7], small: [0, 0.1], high: [0.3, 0.9], resale: [0.8, 1], focus: [0.85, 1], promo: [0, 0.15] },
  office_group_order: { people: [6, 10], checkouts: [6, 13], minutes: [10, 120], fresh: [0.2, 0.9], small: [0, 0.3], high: [0, 0.2], resale: [0, 0.3], focus: [0.5, 1], promo: [0.85, 1], code: 'public', instruments: [1, 1], destinations: [1, 1] },
  shared_kiosk: { people: [12, 12], checkouts: [12, 20], minutes: [240, 1380], fresh: [0.1, 0.8], small: [0.1, 0.6], high: [0, 0.3], resale: [0, 0.5], focus: [0, 0.4], promo: [0, 0.3], devices: [1, 1] },
  resale_household: { people: [5, 5], checkouts: [9, 16], minutes: [60, 900], fresh: [0, 0.5], small: [0, 0.1], high: [0.3, 0.8], resale: [0.6, 1], focus: [0, 0.5], promo: [0, 0.15], instruments: [1, 1], devices: [1, 3], destinations: [1, 1] },
  office_launch: { people: [15, 15], checkouts: [15, 18], minutes: [6, 15], fresh: [0, 0.5], small: [0, 0], high: [0.3, 0.9], resale: [0.9, 1], focus: [1, 1], promo: [0, 0.1], devices: [1, 1], destinations: [1, 1] },
  /** Everybody else: each is a group of one, without a groupId. */
  normal: { people: [1, 1], checkouts: [1, 3], minutes: [30, 1380], fresh: [0.25, 0.25], small: [0.1, 0.5], high: [0, 0.4], resale: [0, 0.6], focus: [0, 0.5], promo: [0, 0.2] }
});
const FOREIGN_SHARE = 0.06;             // ordinary shoppers who pay in another currency
const COVER_SHARE = [0.2, 0.5];         // of the purchases of a farm that also buys like everybody else

/** The options with their defaults, or null without commerce. Only counts and `compressed` can be chosen. */
export function commerceOptions(commerce, speed = 1) {
  if (commerce === undefined || commerce === null) return null;
  const count = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  const refuse = () => { throw fault('commerce_options_invalid'); };
  if (!isObject(commerce) || Object.keys(commerce).some(k => !['farms', 'lookalikes', 'background', 'compressed'].includes(k))) refuse();
  const { farms = COMMERCE_DEFAULTS.farms, lookalikes = {}, background = COMMERCE_DEFAULTS.background, compressed = false } = commerce;
  const per = isObject(farms) ? { ...Object.fromEntries(FARM_KINDS.map(k => [k, 0])), ...farms } : Object.fromEntries(FARM_KINDS.map(k => [k, farms]));
  const honest = isObject(lookalikes) ? { ...COMMERCE_DEFAULTS.lookalikes, ...lookalikes } : refuse();
  if (Object.keys(per).length !== FARM_KINDS.length || !Object.values(per).every(n => count(n, 20)) || Object.keys(honest).length !== COMMERCE_LOOKALIKES.length || !Object.values(honest).every(n => count(n, 50))
    || !(background === null || count(background, 5000)) || typeof compressed !== 'boolean') refuse();
  if (!compressed && speed !== 1) throw fault('commerce_speed_invalid');   // an hour of the plan has to be an hour
  return { farms: per, lookalikes: honest, background, compressed };
}

/** Joins what a group shares: one of its people also uses a value of the others, until everybody is linked to everybody. Someone who
 *  bought more than once does it on one of these purchases. Groups that share nothing are left alone. */
function linkAll(rng, purchases, shared) {
  const kinds = Object.keys(shared);
  if (!kinds.length) return;
  for (let tries = 0; ; tries++) {
    const reached = new Set([purchases[0].person]);
    for (let before = 0; before !== reached.size;) {
      before = reached.size;
      const values = new Set(purchases.filter(p => reached.has(p.person)).flatMap(p => kinds.map(k => p[k])));
      for (const p of purchases) if (kinds.some(k => values.has(p[k]))) reached.add(p.person);
    }
    const outside = purchases.filter(p => !reached.has(p.person));
    if (!outside.length) return;
    const kind = rng.pick(kinds);
    if (tries >= 50) { for (const p of purchases) p[kind] = purchases[0][kind]; return; }
    const again = outside.filter(p => outside.some(q => q !== p && q.person === p.person));
    rng.pick(again.length ? again : outside)[kind] = rng.pick(purchases.filter(p => reached.has(p.person)))[kind];
  }
}

export function addCommerce(plan, options) {
  const { runId, seed, windowMs } = plan;
  const rng = createRng(`kya-commerce:${seed}`);
  const anyFarm = Object.values(options.farms).some(n => n > 0);
  const world = createCommerceWorld({ rng, plan, malicious: anyFarm });
  const between = ([lo, hi]) => lo + rng.next() * (hi - lo);
  const priceIn = ([lo, hi]) => { const cents = rng.int(lo, hi); return rng.chance(0.5) ? Math.max(lo, Math.round(cents / 100) * 100) : cents; };
  const peak = rng.int(0, 23) * HOUR;
  /** Fewer people buy at night, and more of the traffic is on the second day. A stretch of `length` that ends inside the plan. */
  const startFor = (length, from = FIRST_SALE_MS) => {
    const last = COMMERCE_SPAN_MS - 10 * MIN - length;
    for (;;) {
      const second = DAY + 40 * MIN;
      const t = from <= second && last > second && rng.chance(0.8) ? rng.int(second, last) : rng.int(Math.min(from, last), last);
      if (rng.chance(0.3 + 0.35 * (1 + Math.cos((2 * Math.PI * (t - peak)) / DAY)))) return t;
    }
  };

  // ---- who runs what
  const byRole = (role) => rng.shuffle(world.operators.filter(o => o.role === role));
  const bad = byRole('commerce_malicious'); const good = byRole('commerce_benign');
  const mixed = bad.slice(0, Math.max(anyFarm ? 1 : 0, Math.round(bad.length / 3)));   // also serve honest shoppers
  const host = good[0];                                                             // its shared device is one a farm uses too
  const agentsOf = new Map(world.operators.map(o => [o, world.agents.filter(a => a.operator === o.ordinal)]));

  const groups = [];
  /** One group: its people, what they share, and its purchases. `from`: not before this time. */
  function groupOf(kind, operator, { from = undefined, cover = false } = {}) {
    const d = GROUPS[kind];
    const drawn = Object.fromEntries(['fresh', 'small', 'high', 'resale', 'focus', 'promo'].map(k => [k, between(d[k])]));
    const agents = d.ownAgent ? [world.agentOf(operator)] : rng.shuffle(agentsOf.get(operator)).slice(0, rng.int(1, 2));
    const country = d.destinations ? world.issuerRange()[1] : undefined;   // who shares an address lives in one country
    const people = Array.from({ length: rng.int(...d.people) }, () => Object.assign(world.person(country), { agent: rng.pick(agents), fresh: rng.chance(drawn.fresh) }));
    const count = Math.max(people.length, rng.int(...d.checkouts));
    const several = (range, make) => Array.from({ length: Math.min(people.length, rng.int(...range)) }, make);
    const shared = {};
    if (d.destinations) shared.destination = several(d.destinations, () => world.destination(country));
    if (d.devices) shared.device = several(d.devices, () => world.device());
    if (d.instruments) shared.instrument = several(d.instruments, () => world.instrument({ billing: shared.destination?.[0] ?? people[0].home }));
    const unknown = d.unknown ? { failing: between(d.unknown), ranges: Array.from({ length: rng.int(...d.ranges) }, world.issuerRange) } : null;
    const shop = world.shop();
    const code = d.code === undefined ? null : d.code === 'public' || rng.chance(0.5) ? rng.pick(world.publicCodes) : world.code();
    const length = Math.min(Math.round(between(d.minutes) * MIN), COMMERCE_SPAN_MS - 10 * MIN - (from ?? 0));
    const start = startFor(length, from);
    const plain = { small: between(GROUPS.normal.small), high: between(GROUPS.normal.high), resale: between(GROUPS.normal.resale), focus: 0, promo: 0.1 };
    const coverShare = cover ? between(COVER_SHARE) : 0;
    const buyers = rng.shuffle([...people, ...Array.from({ length: count - people.length }, () => rng.pick(people))]);
    const purchases = buyers.map((person) => {
      const ordinary = rng.chance(coverShare);
      const s = ordinary ? plain : drawn;
      const own = (k) => (shared[k] ? shared[k][people.indexOf(person) % shared[k].length] : person[k]);
      const range = unknown && rng.pick(unknown.ranges);
      const x = rng.next();
      const usesCode = rng.chance(s.promo);
      return {
        person, agent: person.agent, at: start + rng.int(0, length),
        amountCents: priceIn(AMOUNT_RANGES[x < s.small ? 'small' : x > 1 - s.high ? 'high' : 'everyday']),
        category: rng.pick(rng.chance(s.resale) ? RESALE_CATEGORIES : OTHER_CATEGORIES), counterparty: rng.chance(s.focus) ? shop : world.shop(),
        code: usesCode ? (!ordinary && code) || rng.pick(world.publicCodes) : null,
        device: own('device'), destination: d.eachTime ? world.destination(person.home.country) : shared.destination ? own('destination') : person.home,
        instrument: unknown ? world.instrument({ billing: world.destination(range[1]), range, failing: unknown.failing }) : own('instrument')
      };
    });
    linkAll(rng, purchases, shared);
    const group = { kind, operator, purchases, shop, start: Math.min(...purchases.map(p => p.at)), shared };
    groups.push(group);
    return group;
  }

  // ---- farms, spread over the malicious operators
  const farmKinds = rng.shuffle(FARM_KINDS.flatMap(k => Array(options.farms[k]).fill(k)));
  const covered = new Set(rng.shuffle(farmKinds.map((_, i) => i)).slice(0, Math.ceil(farmKinds.length / 4)));
  // the farm that had customers before: one that buys at a shop of its own, late enough for them
  const before = options.lookalikes.earlier_customer > 0 ? farmKinds.indexOf(['farm_scalping', 'farm_reselling'].find(k => farmKinds.includes(k))) : -1;
  const farms = farmKinds.map((kind, i) => groupOf(kind, bad[i % bad.length], { cover: covered.has(i), ...(i === before ? { from: FIRST_SALE_MS + EARLIER_BY_MS + 4 * HOUR } : {}) }));
  if (before >= 0) {
    const farm = farms[before];
    const soldAt = farm.purchases.filter(p => p.counterparty === farm.shop);
    for (let i = 0; i < options.lookalikes.earlier_customer; i++) {
      const person = Object.assign(world.person(), { agent: rng.pick(agentsOf.get(farm.operator)), fresh: true });
      const link = rng.pick(['device', 'destination']);
      const value = rng.pick(farm.purchases)[link];
      const purchases = Array.from({ length: rng.int(1, 2) }, () => ({
        person, agent: person.agent, at: rng.int(FIRST_SALE_MS, farm.start - EARLIER_BY_MS), amountCents: priceIn(AMOUNT_RANGES[rng.pick(['everyday', 'high'])]),
        category: rng.pick(RESALE_CATEGORIES), counterparty: (soldAt[0] ?? farm.purchases[0]).counterparty, code: null, device: person.device, destination: person.home, instrument: person.instrument, [link]: value
      }));
      groups.push({ kind: 'earlier_customer', operator: farm.operator, purchases });
    }
  }

  // ---- honest groups, most of them at benign operators; two kinds that share infrastructure sit at the host
  for (const kind of COMMERCE_LOOKALIKES) {
    if (kind === 'earlier_customer') continue;
    for (let i = 0; i < options.lookalikes[kind]; i++) {
      const at = i === 0 && ['shared_kiosk', 'office'].includes(kind) ? host : i === 0 && kind === 'household' && mixed.length ? mixed[0] : rng.pick(good);
      const { shared } = groupOf(kind, at);
      // a public device: a farm of another operator works from it too, in place of one of its own
      if (kind === 'shared_kiosk' && i === 0 && farms.length) {
        const own = rng.pick(rng.pick(farms).purchases).device;
        for (const p of groups.flatMap(g => g.purchases)) if (p.device === own) p.device = shared.device[0];
      }
    }
  }

  // ---- everybody else
  const grouped = groups.reduce((n, g) => n + g.purchases.length, 0);
  const ordinary = options.background ?? Math.max(COMMERCE_DEFAULTS.ordinaryMin, COMMERCE_DEFAULTS.checkouts - grouped);
  const serving = [...good, ...mixed];
  for (let left = ordinary, i = 0; left > 0; i++) {
    const g = groupOf('normal', serving[i % serving.length]);
    g.purchases.length = Math.min(left, g.purchases.length);
    left -= g.purchases.length;
    if (rng.chance(FOREIGN_SHARE)) for (const p of g.purchases) p.currency = 'EUR';
  }

  // ---- when each person enrolled, and one mandate per person and agent, with room for all that is bought on it
  const bought = new Map();
  for (const g of groups) for (const p of g.purchases) bought.set(p.person, [...(bought.get(p.person) ?? []), p]);
  for (const [person, list] of bought) {
    const first = Math.min(...list.map(p => p.at));
    const older = !person.fresh && first > DAY + 30 * MIN;
    person.enrolAt = older ? rng.int(SETUP_END_MS, first - DAY - 5 * MIN) : rng.int(Math.max(SETUP_END_MS, first - 23 * HOUR), first - 20 * MIN);
    person.mandateAt = person.enrolAt + rng.int(5 * S, 10 * MIN);
    person.accountDays = !older && rng.chance(0.6) ? rng.int(1, 20) : rng.int(30, 900);
  }
  const added = world.numberAll();
  const principals = new Map(added.principals.map(p => [p.ordinal, p]));
  const round = (cents) => Math.ceil(cents / 100) * 100;
  const buyersInOrder = [...bought.keys()].sort((a, b) => a.ordinal - b.ordinal);
  buyersInOrder.forEach((person, i) => {
    const list = bought.get(person);
    const per = Math.max(round(Math.max(...list.map(p => p.amountCents))), rng.int(50, 300) * 100);
    const needs = (field) => list.map(p => p[field]);
    const scope = rng.chance(0.6) ? { categories: [...new Set([...person.agent.categories, ...needs('category')])].sort() } : { counterparties: [...new Set([...needs('counterparty'), world.shop(), world.shop()])].sort() };
    person.mandate = { key: `c${i}`, agent: person.agent.ordinal, currency: list[0].currency ?? 'USD', perPurchaseCapCents: per, cumulativeCapCents: Math.max(round(list.reduce((n, p) => n + p.amountCents, 0) * 1.1), per * rng.int(3, 12)), ...scope, lifetimeDays: rng.int(7, 30) };
    principals.get(person.ordinal).mandates.push(person.mandate);
  });

  // ---- steps. Their ids and references follow the order in time, so neither shows which group a step was made for.
  const drafts = [];
  const add = (atMs, kind, fields, label = null) => drafts.push({ atMs: Math.round(atMs), kind, fields, label });
  const jitter = () => rng.int(0, 999);
  const setup = (operatorOrdinal, kind = 'setup') => ({ class: added.operators.find(o => o.ordinal === operatorOrdinal).role === 'commerce_malicious' ? 'malicious_operator' : 'benign', kind, groupId: null });
  added.operators.forEach((o) => {
    add(o.ordinal * S + jitter(), 'apply', { operator: o.ordinal }, setup(o.ordinal, 'apply'));
    add((20 + o.ordinal) * S + jitter(), 'analyst_review', { operator: o.ordinal });
  });
  for (const [i, a] of added.agents.entries()) {
    add(60 * S + i * 200 + jitter(), 'register_agent', { agent: a.ordinal }, setup(a.operator));
    add(70 * S + i * 200 + jitter(), 'register_key', { agent: a.ordinal, key: a.keys[0].label, validForMs: KEY_LIFE_MS }, setup(a.operator));
  }
  // compressed: enrolments and mandates in the first third of the window, then the 48 hours in the rest
  const { compressed } = options;
  const press = (t, from, to) => from + (t / COMMERCE_SPAN_MS) * (to - from);
  const saleAt = (t) => (compressed ? press(t, 0.37 * windowMs, windowMs - 2 * S) : t);
  const enrolAt = (t) => (compressed ? press(t, SETUP_END_MS, 0.33 * windowMs) : t);
  for (const person of buyersInOrder) {
    const { ordinal, agent, mandate } = person;
    add(enrolAt(person.enrolAt), 'enroll', { principal: ordinal });
    add(compressed ? enrolAt(person.enrolAt) + S + jitter() : person.mandateAt, 'submit_mandate', { principal: ordinal, mandate: mandate.key, agent: agent.ordinal, key: `ag:${agent.ordinal}:k1` }, setup(agent.operator));
  }
  const named = rng.shuffle(groups.filter(g => g.kind !== 'normal'));
  const isFarm = (kind) => FARM_KINDS.includes(kind);
  for (const g of groups) {
    const groupId = g.kind === 'normal' ? null : groupIdFor(runId, named.indexOf(g));
    for (const p of g.purchases) {
      add(saleAt(p.at), 'checkout', {
        agent: p.agent.ordinal, key: `ag:${p.agent.ordinal}:k1`, principal: p.person.ordinal, mandate: p.person.mandate.key, amountCents: p.amountCents, currency: p.person.mandate.currency,
        counterparty: p.counterparty, category: p.category, ...(p.code ? { promoCode: p.code.value } : {}), skewSec: 0,
        payment: { instrument: p.instrument.ordinal, device: p.device.ordinal, destination: p.destination.ordinal }
      }, { class: isFarm(g.kind) ? 'malicious_operator' : 'benign', kind: g.kind, groupId });
    }
  }
  const ranked = rng.shuffle(drafts).sort((a, b) => a.atMs - b.atMs);
  let checkoutN = plan.steps.filter(s => s.checkoutRef).length;
  const steps = [...plan.steps]; const labels = [...plan.labels];
  ranked.forEach(({ atMs, kind, fields, label }, i) => {
    const stepId = stepIdFor(plan.steps.length + i);
    steps.push({ stepId, atMs, kind, ...fields, ...(kind === 'checkout' ? { checkoutRef: checkoutRefFor(runId, checkoutN++) } : {}) });
    if (label) labels.push({ stepId, ...label, ...(plan.profile === 'k2' ? { k2: { added: true } } : {}) });
  });
  steps.sort((x, y) => x.atMs - y.atMs || x.stepId.localeCompare(y.stepId));

  const tally = (keep) => groups.filter(g => keep(g.kind)).reduce((t, { kind }) => ({ ...t, [kind]: (t[kind] || 0) + 1 }), {});
  return {
    ...plan, steps, labels, pages: plan.pages ?? [],
    world: {
      ...plan.world, operators: [...plan.world.operators, ...added.operators], agents: [...plan.world.agents, ...added.agents],
      principals: [...plan.world.principals, ...added.principals], infrastructure: added.infrastructure
    },
    commerce: { compressed, spanMs: COMMERCE_SPAN_MS },
    counts: {
      ...plan.counts, steps: steps.length, benign: labels.filter(l => l.class === 'benign').length,
      commerce: { checkouts: grouped + ordinary, ordinary, farms: tally(isFarm), lookalikes: tally(k => COMMERCE_LOOKALIKES.includes(k)) }
    }
  };
}
