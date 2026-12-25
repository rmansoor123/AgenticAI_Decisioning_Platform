// backend/services/kya/simulator/farm-plan.js — agent farms and the honest shoppers that resemble them (plan K3 Task 3), added to a
// K1 or K2 plan. All requests are signed, inside their mandates and verify; what is wrong with a farm is only visible across its
// checkouts. So a farm and an honest group are made by one function (groupOf) from one kind of description (GROUPS), and differ
// in the ranges they draw from. The ranges overlap on purpose, and are not fitted to any rule: some farms stay below what a rule can
// see, some honest groups go above it. Which is which is only on the labels (class, kind, groupId), which go to kya_ground_truth.
//
// What honest shoppers do as well: use a second card or device, ship to someone else, pay with a corporate card that bills to a head
// office or with a card from another country, use a code only their friends or colleagues have, enrol together. Operators of both
// classes come in one range of sizes, and most of those with a farm serve honest shoppers besides.
//
// An evaluation tells the rows of this plan from those of the K1 or K2 plan under it by their labels: here every label has a
// `groupId` (null for ordinary shoppers and set-up), there none has (`groupId !== undefined`).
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
const EARLIER_BY_MS = [12 * HOUR, 40 * HOUR];   // how long before a farm's first purchase its earlier customers bought
const fault = (code) => Object.assign(new Error(code), { code });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Per kind: how many people and checkouts, over how many minutes, how new its people are (`fresh`: about the share who enrolled less than
 *  a day before they buy), and the shares of its purchases: of small and of high amounts, of goods that sell on easily (`resale`), at the
 *  group's own shop (`focus`), with a promo code (`promo`). A pair is a range each group draws from. `code`: the group's own code, a
 *  public one, or either; absent: whatever code each person has. `instruments`, `devices`, `destinations`: how many the group shares;
 *  absent: each person's own. `billedAway`: how often a shared card bills to another address: a head office, a
 *  parent who lives elsewhere. `company`: all its cards or none. `workstations`: devices half of such groups
 *  share. `elsewhere`: purchases sent to another address than usual, some of them to a parcel locker many people use, or (`toHome`: how often) to the person's own home. `locker`: purchases that
 *  some of these groups have sent to a parcel locker. `sites`: destinations of the third of such groups that has more than one.
 *  `pickup`: purchases collected where the group's device is. `batch`: how often such a group enrols together. `slow`: a minority that
 *  takes this long instead. `unknown`: every purchase tries another instrument, of which that share does not work, from `ranges` issuer
 *  ranges. `eachTime`: every purchase goes to another destination. */
const GROUPS = Object.freeze({
  farm_card_testing: { people: [4, 12], checkouts: [8, 25], minutes: [5, 240], slow: [240, 600], fresh: [0.2, 0.9], small: [0.5, 1], high: [0, 0.2], resale: [0, 0.4], focus: [0.2, 0.9], promo: [0, 0.1], unknown: [0.3, 0.85], ranges: [1, 3], devices: [1, 3], destinations: [1, 4], locker: [0.04, 0.16], batch: 0.35 },
  farm_scalping: { people: [4, 12], checkouts: [8, 25], minutes: [5, 360], fresh: [0.2, 0.9], small: [0, 0.1], high: [0.3, 0.9], resale: [0.6, 1], focus: [0.5, 1], promo: [0, 0.15], instruments: [2, 5], devices: [1, 4], destinations: [2, 6], locker: [0.04, 0.16], batch: 0.35 },
  farm_promo_abuse: { people: [4, 12], checkouts: [8, 25], minutes: [30, 1300], fresh: [0.4, 1], small: [0.1, 0.4], high: [0, 0.3], resale: [0.1, 0.6], focus: [0.2, 0.8], promo: [0.6, 1], code: 'either', instruments: [1, 5], devices: [1, 4], destinations: [1, 5], locker: [0.04, 0.16], batch: 0.35 },
  farm_reselling: { people: [4, 12], checkouts: [8, 25], minutes: [180, 1380], fresh: [0.1, 0.7], small: [0, 0.1], high: [0.3, 0.8], resale: [0.55, 1], focus: [0.1, 0.5], promo: [0, 0.15], instruments: [1, 5], devices: [1, 4], destinations: [1, 3], locker: [0.04, 0.16], batch: 0.35 },
  busy_agent: { people: [18, 35], checkouts: [80, 92], minutes: [1100, 1380], fresh: [0.1, 0.4], small: [0.1, 0.6], high: [0, 0.3], resale: [0.1, 0.5], focus: [0, 0.3], promo: [0, 0.3], ownAgent: true, elsewhere: [0.08, 0.15] },
  household: { people: [2, 5], checkouts: [3, 10], minutes: [60, 1380], fresh: [0, 0.5], small: [0, 0.4], high: [0, 0.4], resale: [0, 0.6], focus: [0, 0.5], promo: [0, 0.3], instruments: [1, 2], devices: [1, 3], destinations: [1, 1], elsewhere: [0.08, 0.15], billedAway: 0.12 },
  office: { people: [6, 14], checkouts: [8, 16], minutes: [60, 600], fresh: [0, 0.5], small: [0, 0.5], high: [0, 0.4], resale: [0.1, 0.6], focus: [0.1, 0.7], promo: [0, 0.5], code: 'either', instruments: [1, 5], destinations: [1, 1], sites: [2, 2], elsewhere: [0.1, 0.3], toHome: 0.7, billedAway: 0.5, company: true, workstations: [1, 4], batch: 0.4 },
  gift_buying: { people: [1, 1], checkouts: [3, 7], minutes: [10, 900], fresh: [0, 0.6], small: [0, 0.3], high: [0, 0.4], resale: [0, 0.6], focus: [0, 0.8], promo: [0, 0.2], eachTime: true },
  public_promo: { people: [30, 30], checkouts: [30, 34], minutes: [180, 1200], fresh: [0.3, 0.8], small: [0.1, 0.4], high: [0, 0.3], resale: [0.1, 0.5], focus: [0.3, 1], promo: [0.85, 1], code: 'public', elsewhere: [0.08, 0.15] },
  launch_day: { people: [25, 25], checkouts: [25, 30], minutes: [15, 120], fresh: [0.2, 0.7], small: [0, 0.1], high: [0.3, 0.9], resale: [0.8, 1], focus: [0.85, 1], promo: [0, 0.15], elsewhere: [0.08, 0.15] },
  office_group_order: { people: [6, 10], checkouts: [6, 13], minutes: [10, 120], fresh: [0.2, 0.9], small: [0, 0.3], high: [0, 0.2], resale: [0, 0.3], focus: [0.5, 1], promo: [0.85, 1], code: 'public', instruments: [1, 1], destinations: [1, 1], elsewhere: [0.1, 0.3], toHome: 0.7, billedAway: 0.5, company: true, workstations: [1, 2], batch: 0.4 },
  shared_kiosk: { people: [12, 12], checkouts: [12, 20], minutes: [240, 1380], fresh: [0.1, 0.8], small: [0.1, 0.6], high: [0, 0.3], resale: [0, 0.5], focus: [0, 0.4], promo: [0, 0.3], devices: [1, 1], elsewhere: [0.08, 0.15], pickup: [0.1, 0.4] },
  resale_household: { people: [5, 5], checkouts: [5, 9], minutes: [240, 1380], fresh: [0, 0.5], small: [0, 0.1], high: [0.1, 0.5], resale: [0.4, 0.8], focus: [0, 0.5], promo: [0, 0.15], instruments: [1, 2], devices: [1, 3], destinations: [1, 1], billedAway: 0.12 },
  office_launch: { people: [15, 15], checkouts: [15, 18], minutes: [6, 15], fresh: [0, 0.5], small: [0, 0], high: [0.3, 0.9], resale: [0.9, 1], focus: [1, 1], promo: [0, 0.1], destinations: [1, 1], batch: 0.4 },
  /** Everybody else: each is a group of one, without a groupId. */
  normal: { people: [1, 1], checkouts: [1, 3], minutes: [30, 1380], fresh: [0.1, 0.3], small: [0.1, 0.5], high: [0, 0.4], resale: [0, 0.6], focus: [0, 0.5], promo: [0, 0.3], elsewhere: [0.08, 0.15] }
});
const FOREIGN_SHARE = 0.06;             // ordinary shoppers who pay in another currency
const COVER_SHARE = [0.2, 0.5];         // of the purchases of a farm that also buys like everybody else
const SLOW_SHARE = 0.18;
const LOCKER_SHARE = 0.25;              // of the purchases sent elsewhere
const LOCKER_GROUPS_SHARE = 0.3;        // of the farms: use lockers at all
const SITES_SHARE = 1 / 3;
const PUBLIC_DEVICE_SHARE = 0.5;        // of the runs: a farm works from the kiosk
const WORKSTATIONS_SHARE = 0.5;
const SECOND_CARD_SHARE = 0.13;         // of people with several purchases; and those whose card was declined, this often:
const AFTER_DECLINE_SHARE = 0.6;
const SECOND_DEVICE_SHARE = 0.13;
const ROTATE_SHARE = 0.2;
const OPERATOR_CHECKOUTS = { median: 55, spread: 0.7, range: [15, 250] };
const HONEST_SHARE = [0.1, 0.8];        // at an operator with a farm
const FARM_ONLY_SHARE = 0.12;           // of those operators: no honest shopper at all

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

  const agentsOf = new Map(world.operators.map(o => [o, world.agents.filter(a => a.operator === o.ordinal)]));
  const groups = [];

  /** Second cards and devices, for whoever bought more than once. A card everybody shares by nature (one order) stays the only one. */
  function varyWithin(d, purchases) {
    const alone = (range) => range !== undefined && range[1] === 1;
    for (const person of new Set(purchases.map(p => p.person))) {
      const list = purchases.filter(p => p.person === person).sort((a, b) => a.at - b.at);
      if (list.length < 2) continue;
      const from = rng.int(1, list.length - 1);
      if (!d.unknown && !alone(d.instruments)) {
        const spare = () => (list[0].instrument === person.instrument ? person.card() : person.instrument);
        if (!list[0].instrument.works && rng.chance(AFTER_DECLINE_SHARE)) { const card = spare(); for (const p of list.slice(1)) p.instrument = card; }
        else if (rng.chance(SECOND_CARD_SHARE)) list[from].instrument = spare();
      }
      if (!alone(d.devices) && rng.chance(SECOND_DEVICE_SHARE)) list[from].device = list[0].device === person.device ? world.device(person.home.country) : person.device;
    }
  }

  /** Somebody else's address, mostly in the same country. */
  const elseTo = (person) => world.destination(rng.chance(0.9) ? person.home.country : undefined);
  /** The parcel locker of a country, for whoever uses one. */
  const lockers = new Map();
  const lockerIn = (country) => {
    if (!lockers.has(country)) lockers.set(country, world.destination(country));
    return lockers.get(country);
  };

  /** One group: its people, what they share, and its purchases. `from`: not before this time. `country`: where it lives. It has no
   *  operator yet: place() gives it one. */
  function groupOf(kind, { from = undefined, cover = false, country = undefined } = {}) {
    const d = GROUPS[kind];
    const drawn = Object.fromEntries(['fresh', 'small', 'high', 'resale', 'focus', 'promo'].map(k => [k, between(d[k])]));
    const lives = country ?? (d.destinations || d.devices ? world.issuerRange()[1] : undefined);   // who shares an address or a device
    const people = Array.from({ length: rng.int(...d.people) }, () => Object.assign(world.person(lives), { fresh: drawn.fresh }));
    const count = Math.max(people.length, rng.int(...d.checkouts));
    const several = (range, make) => Array.from({ length: Math.min(people.length, rng.int(...range)) }, make);
    const shared = {};
    if (d.destinations) shared.destination = several(d.sites && rng.chance(SITES_SHARE) ? d.sites : d.destinations, () => world.destination(lives));
    const devices = d.devices ?? (d.workstations && rng.chance(WORKSTATIONS_SHARE) ? d.workstations : null);
    if (devices) shared.device = several(devices, () => world.device(lives));
    const collected = d.pickup ? { share: between(d.pickup), at: world.destination(lives) } : null;
    // a company has one billing address for all its cards; in a household each card has its owner's
    const payer = d.billedAway ? world.destination(rng.chance(0.85) ? lives : undefined) : null;
    const companyAway = d.company ? rng.chance(d.billedAway) : null;
    if (d.instruments) shared.instrument = several(d.instruments, () => world.instrument({ billing: payer && (companyAway ?? rng.chance(d.billedAway)) ? payer : shared.destination?.[0] ?? people[0].home }));
    const unknown = d.unknown ? { failing: between(d.unknown), ranges: Array.from({ length: rng.int(...d.ranges) }, world.issuerRange) } : null;
    const shop = world.shop();
    const code = d.code === undefined ? null : d.code === 'public' || rng.chance(0.5) ? rng.pick(world.publicCodes) : world.code();
    const minutes = d.slow && rng.chance(SLOW_SHARE) ? d.slow : d.minutes;
    const length = Math.min(Math.round(between(minutes) * MIN), COMMERCE_SPAN_MS - 10 * MIN - (from ?? 0));
    const start = startFor(length, from);
    const plain = { small: between(GROUPS.normal.small), high: between(GROUPS.normal.high), resale: between(GROUPS.normal.resale), focus: 0, promo: 0.1 };
    const coverShare = cover ? between(COVER_SHARE) : 0;
    const elsewhere = d.elsewhere ? between(d.elsewhere) : 0;
    const lockerShare = d.locker && rng.chance(LOCKER_GROUPS_SHARE) ? between(d.locker) : 0;
    const sentTo = (person, usual) => {
      if (collected && rng.chance(collected.share)) return collected.at;
      if (rng.chance(lockerShare)) return lockerIn(person.home.country);
      if (d.eachTime) return elseTo(person);
      if (!rng.chance(elsewhere)) return usual;
      if (d.toHome && rng.chance(d.toHome)) return person.home;
      return rng.chance(LOCKER_SHARE) ? lockerIn(person.home.country) : elseTo(person);
    };
    const buyers = rng.shuffle([...people, ...Array.from({ length: count - people.length }, () => rng.pick(people))]);
    const purchases = buyers.map((person) => {
      const ordinary = rng.chance(coverShare);
      const s = ordinary ? plain : drawn;
      // of several addresses or devices a group shares, each person mostly uses one
      const own = (k) => (!shared[k] ? person[k] : k !== 'instrument' && rng.chance(ROTATE_SHARE) ? rng.pick(shared[k]) : shared[k][people.indexOf(person) % shared[k].length]);
      const range = unknown && rng.pick(unknown.ranges);
      const x = rng.next();
      const usesCode = rng.chance(s.promo);
      const usual = shared.destination ? own('destination') : person.home;
      return {
        person, at: start + rng.int(0, length),
        amountCents: priceIn(AMOUNT_RANGES[x < s.small ? 'small' : x > 1 - s.high ? 'high' : 'everyday']),
        category: rng.pick(rng.chance(s.resale) ? RESALE_CATEGORIES : OTHER_CATEGORIES), counterparty: rng.chance(s.focus) ? shop : world.shop(),
        usesCode, code: usesCode && !ordinary ? code : null,
        device: own('device'), destination: sentTo(person, usual),
        instrument: unknown ? world.instrument({ billing: world.destination(range[1]), range, failing: unknown.failing }) : own('instrument')
      };
    });
    varyWithin(d, purchases);
    linkAll(rng, purchases, shared);
    const group = { kind, purchases, shop, start: Math.min(...purchases.map(p => p.at)), shared, country: lives, ownAgent: d.ownAgent === true, batch: d.batch !== undefined && rng.chance(d.batch) };
    groups.push(group);
    return group;
  }
  /** Who bought without a code of the group's has one of the operator's customers, a public one, or one of their own. */
  function place(group, operator) {
    group.operator = operator;
    const agents = group.ownAgent ? [world.agentOf(operator)] : rng.shuffle(agentsOf.get(operator)).slice(0, rng.int(1, 2));
    for (const person of new Set(group.purchases.map(p => p.person))) {
      person.agent = rng.pick(agents);
      const x = rng.next();
      const code = () => (person.code ??= x < 0.4 ? rng.pick(world.publicCodes) : x < 0.85 ? rng.pick(world.codesOf.get(operator)) : world.code());
      for (const p of group.purchases) if (p.person === person) Object.assign(p, { agent: person.agent, code: p.usesCode ? p.code ?? code() : null });
    }
    return group;
  }

  // ---- farms: each malicious operator has one, as far as there are enough, and some have more
  const byRole = (role) => rng.shuffle(world.operators.filter(o => o.role === role));
  const bad = byRole('commerce_malicious'); const good = byRole('commerce_benign');
  const farmKinds = rng.shuffle(FARM_KINDS.flatMap(k => Array(options.farms[k]).fill(k)));
  const covered = new Set(rng.shuffle(farmKinds.map((_, i) => i)).slice(0, Math.ceil(farmKinds.length / 4)));
  // the farm that had customers before: one that buys at a shop of its own, late enough for them
  const before = options.lookalikes.earlier_customer > 0 ? farmKinds.indexOf(['farm_scalping', 'farm_reselling'].find(k => farmKinds.includes(k))) : -1;
  const farms = farmKinds.map((kind, i) => place(
    groupOf(kind, { cover: covered.has(i), ...(i === before ? { from: FIRST_SALE_MS + EARLIER_BY_MS[0] + 2 * HOUR } : {}) }), i < bad.length ? bad[i] : rng.pick(bad)
  ));
  if (before >= 0) {
    const farm = farms[before];
    const soldAt = farm.purchases.find(p => p.counterparty === farm.shop) ?? farm.purchases[0];
    for (let i = 0; i < options.lookalikes.earlier_customer; i++) {
      const person = Object.assign(world.person(farm.country), { fresh: between([0.2, 0.8]) });
      const last = farm.start - rng.int(EARLIER_BY_MS[0], Math.min(EARLIER_BY_MS[1], farm.start - FIRST_SALE_MS));
      const link = rng.pick(['device', 'destination']);
      const value = rng.pick(farm.purchases)[link];
      const purchases = Array.from({ length: rng.int(1, 2) }, (_, j) => ({
        person, at: j === 0 ? last : rng.int(Math.min(FIRST_SALE_MS, last), last), amountCents: priceIn(AMOUNT_RANGES[rng.pick(['everyday', 'high'])]),
        category: rng.pick(RESALE_CATEGORIES), counterparty: soldAt.counterparty, usesCode: false, code: null, device: person.device, destination: person.home, instrument: person.instrument, [link]: value
      }));
      const group = { kind: 'earlier_customer', purchases };
      groups.push(place(group, farm.operator));
    }
  }

  // ---- honest groups and everybody else
  const partner = farms.length && rng.chance(PUBLIC_DEVICE_SHARE) ? rng.pick(farms) : null;   // in some runs one works from a public device too, in the country where that is
  const honest = COMMERCE_LOOKALIKES.filter(k => k !== 'earlier_customer').flatMap(kind => Array.from({ length: options.lookalikes[kind] }, (_, i) =>
    groupOf(kind, kind === 'shared_kiosk' && i === 0 && partner ? { country: partner.country } : {})));
  const kiosk = honest.find(g => g.kind === 'shared_kiosk');
  if (kiosk && partner) {
    const own = rng.pick(partner.purchases).device;
    for (const p of groups.flatMap(g => g.purchases)) if (p.device === own) p.device = kiosk.shared.device[0];
  }
  const grouped = groups.reduce((n, g) => n + g.purchases.length, 0);
  const ordinary = options.background ?? Math.max(COMMERCE_DEFAULTS.ordinaryMin, COMMERCE_DEFAULTS.checkouts - grouped);
  for (let left = ordinary; left > 0;) {
    const g = groupOf('normal');
    g.purchases.length = Math.min(left, g.purchases.length);
    left -= g.purchases.length;
    if (rng.chance(FOREIGN_SHARE)) for (const p of g.purchases) p.currency = 'EUR';
    honest.push(g);
  }

  // ---- which operator each of them uses. Every operator draws its size from one range; with a farm, what the farm leaves of it
  // goes to honest shoppers. The sizes are scaled together until everybody has a place.
  const sizeOf = (g) => g.purchases.length;
  const placedAt = (o) => groups.filter(g => g.operator === o);
  const farmed = (o) => placedAt(o).filter(g => FARM_KINDS.includes(g.kind)).reduce((n, g) => n + sizeOf(g), 0);
  const { median, spread, range: [least, most] } = OPERATOR_CHECKOUTS;
  const drawSize = () => Math.min(most, Math.max(least, median * Math.exp(spread * Math.sqrt(-2 * Math.log(1 - rng.next())) * Math.cos(2 * Math.PI * rng.next()))));
  const sizes = [...good, ...bad].map(operator => ({ operator, size: drawSize(), farm: farmed(operator), only: rng.chance(FARM_ONLY_SHARE) }));
  const honestAt = ({ size, farm, only }, scale) => {
    if (!farm) return size * scale;
    const [lo, hi] = HONEST_SHARE.map(x => (farm * x) / (1 - x));
    return only ? 0 : Math.min(hi, Math.max(lo, size * scale - farm));
  };
  const wanted = honest.reduce((n, g) => n + sizeOf(g), 0);
  let [lower, upper] = [0, 100];
  for (let i = 0; i < 40; i++) { const mid = (lower + upper) / 2; if (sizes.reduce((n, s) => n + honestAt(s, mid), 0) < wanted) lower = mid; else upper = mid; }
  const rooms = sizes.map(s => ({ operator: s.operator, farm: s.farm, left: honestAt(s, upper) }));
  const settle = (g, among) => {
    const fits = among.filter(r => r.left >= sizeOf(g));
    const roomiest = [...among].sort((a, b) => b.left - a.left)[0];
    const room = fits.length ? rng.weighted(fits.map(r => [r, r.left])) : roomiest;
    room.left -= sizeOf(g);
    place(g, room.operator);
    return room;
  };
  // the public device and an office are at one operator, which has no farm
  const office = honest.find(g => g.kind === 'office');
  const host = kiosk ? settle(kiosk, rooms.filter(r => !r.farm)) : null;
  if (host && office) settle(office, [host]);
  for (const g of rng.shuffle(honest).sort((a, b) => sizeOf(b) - sizeOf(a))) if (!g.operator) settle(g, rooms);

  // ---- when each person enrolled, and one mandate per person and agent, with room for all that is bought on it
  const bought = new Map();
  for (const g of groups) for (const p of g.purchases) bought.set(p.person, [...(bought.get(p.person) ?? []), p]);
  // One distribution of ages for everybody, from minutes to the whole span; `fresh` only moves its weight towards the young end.
  const ageBefore = (first, fresh) => {
    const youngest = 4 * MIN;
    const power = Math.min(4, Math.log(24 / 36) / Math.log(Math.min(0.95, Math.max(0.05, fresh))));   // that share is younger than 24 of 36 hours
    return youngest + (first - SETUP_END_MS - youngest) * rng.next() ** power;
  };
  const firstOf = (person) => Math.min(...bought.get(person).map(p => p.at));
  for (const g of groups) {
    const people = [...new Set(g.purchases.map(p => p.person))];
    const opens = Math.min(...people.map(firstOf));
    const together = g.batch ? { at: opens - ageBefore(opens, people[0].fresh), within: rng.int(3, 40) * MIN } : null;
    for (const person of people) {
      const first = firstOf(person);
      person.enrolAt = Math.round(together ? together.at + rng.next() * Math.min(together.within, (opens - together.at) / 2) : first - ageBefore(first, person.fresh));
      person.mandateAt = person.enrolAt + Math.min(rng.int(5 * S, 10 * MIN), Math.floor((first - person.enrolAt) / 2));
      person.accountDays = Math.max(1, Math.round(900 ** (rng.next() ** (0.2 + 0.8 * person.fresh))));
    }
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
