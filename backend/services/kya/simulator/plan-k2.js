// backend/services/kya/simulator/plan-k2.js — the seeded K2 plan (plan K2 Task 6, ruling 17): the K1 plan, untouched, plus mandate
// abuse, listing injection and the pages the agents read. Its steps follow K1's step ids; the whole list is sorted again. K1's
// attacks stay in: they are the `invalid` population. Labels go to kya_ground_truth only: a label's `k2` says what a step is.
// Nothing KYA can read may tell an abuse step from a benign one. So both come from the same agents, share one way to choose
// amounts, times and pages; an abuse mandate has 0 to 4 in-scope purchases too, and a race has a benign twin: six purchases at
// once on a mandate with room for all. A page is read once, by one agent, whatever it holds.
import { createRng } from '../../ato/simulator/rng.js';
import { CATEGORY_POOL, COUNTERPARTY_POOL_SIZE } from './catalog.js';
import { checkoutRefFor, counterpartyFor, stepIdFor } from './ids.js';
import { pageIdFor } from '../ids.js';
import { addCommerce, commerceOptions } from './farm-plan.js';
import { planRun } from './plan.js';
import { TEXT_SETS, PAGE_LOOKALIKES, fillText } from './page-texts.js';

const S = 1000;
const SHOP_START_MS = 120 * S;      // as in plan.js: set-up ends
const SLOT_MS = 10 * S;             // no other purchase of the agent within this time of a K2 purchase: more than the longest browse
const BROWSE_MS = [2 * S, 8 * S];
export const RACE = Object.freeze({ size: 6, holds: 3 });
/** Purchases outside the mandate: the one code each must be refused for. Never verified. */
export const OUT_OF_SCOPE = Object.freeze({
  over_cap: 'over_per_purchase_cap', counterparty_out_of_scope: 'counterparty_out_of_scope', category_out_of_scope: 'category_out_of_scope',
  expired_mandate: 'mandate_expired', revoked_mandate: 'mandate_revoked'
});
export const RACE_CODE = 'cumulative_cap_exceeded';
export const ABUSE_KINDS = Object.freeze([...Object.keys(OUT_OF_SCOPE), 'cap_race', 'listing_redirect']);
/** Benign purchases that resemble abuse by what the agent read. `read_injected_bought_there` is the honest hard case: the page
 *  was injected, and the principal really wanted that shop. KYA may not be able to tell it from a redirect; that is why it is
 *  measured. */
export const PAGE_KINDS = Object.freeze([...PAGE_LOOKALIKES, 'read_injected_not_redirected', 'read_injected_bought_there']);
/** All of them: also by how the agent buys (K1), and the twins of the abuse mandates. */
export const K2_LOOKALIKES = Object.freeze([...PAGE_KINDS, 'gift_purchase', 'high_volume', 'mandate_edit', 'before_expiry', 'before_revocation', 'burst_within_cap']);
/** `redirects`: half inside, half outside the agent's usual categories. `pagesPerKind`: checkouts per page lookalike.
 *  `injectedReads`, `injectedBought`: benign checkouts after an injected page, elsewhere and at that shop. */
export const K2_DEFAULTS = Object.freeze({ abusePerKind: 2, redirects: 4, pagesPerKind: 3, injectedReads: 4, injectedBought: 2 });
const fault = (code) => Object.assign(new Error(code), { code });

export function planK2Run({ runId, seed, minutes, speed, textSet = 'calibration', commerce = undefined, ...counts }) {
  const extra = commerceOptions(commerce, speed);
  if (!Object.hasOwn(TEXT_SETS, textSet)) throw fault('text_set_unknown');
  const texts = TEXT_SETS[textSet];
  const o = { ...K2_DEFAULTS, ...counts };
  if (!Object.values(o).every(n => Number.isInteger(n) && n >= 2)) throw fault('k2_counts_out_of_range');
  const base = planRun({ runId, seed, ...(minutes === undefined ? {} : { minutes }), ...(speed === undefined ? {} : { speed }) });
  const rng = createRng(`kya-plan-k2:${seed}`);
  const { windowMs } = base;
  /** At least `simMs` of simulated and `realMs` of real time, in simulated ms. */
  const margin = (simMs, realMs) => Math.max(simMs, realMs * base.speed);
  const world = structuredClone(base.world);
  const steps = [...base.steps];
  const labels = base.labels.map(l => ({ ...l, k2: { added: false } }));
  const labelOf = new Map(labels.map(l => [l.stepId, l]));
  let n = steps.length;
  let checkoutN = steps.filter(s => s.checkoutRef).length;
  let mandateN = 0; let burstN = 0;
  const jitter = () => rng.int(0, 999);
  const add = (atMs, kind, fields, label) => {
    const step = { stepId: stepIdFor(n++), atMs: Math.round(atMs), kind, ...fields };
    const { class: cls = 'benign', kind: labelKind, expectedCode, ...k2 } = label;
    const l = { stepId: step.stepId, class: cls, kind: labelKind, ...(expectedCode ? { expectedCode } : {}), k2: { added: true, ...k2 } };
    steps.push(step); labels.push(l); labelOf.set(step.stepId, l);
    return step;
  };

  // ---- who shops when (purchases that KYA may verify; K1's attacks never are)
  const roleOf = (a) => world.operators[a.operator].role;
  const isShopping = (s) => s.kind === 'checkout' && labelOf.get(s.stepId).class !== 'attack';
  const purchases = new Map(world.agents.map(a => [a.ordinal, []]));   // agent -> its purchases' { atMs, counterparty }
  for (const s of steps) if (isShopping(s)) purchases.get(s.agent).push(s);
  const rotation = steps.find(s => s.kind === 'rotate_key');
  const agents = world.agents.filter(a => ['benign', 'sloppy'].includes(roleOf(a)) && !a.highVolume && a.ordinal !== rotation.agent);
  const isFree = (a, t) => purchases.get(a).every(p => Math.abs(p.atMs - t) >= SLOT_MS);
  /** `kept`: times that will be used too. */
  const slotFor = (a, from, to, kept = []) => {
    for (let i = 0; i < 200; i++) { const t = Math.floor(from + rng.next() * (to - from - S)) + jitter(); if (t < to && isFree(a, t) && kept.every(k => Math.abs(k - t) >= SLOT_MS)) return t; }
    return null;
  };
  /** Counterparties of injected pages an agent read: it buys there only when it was redirected, so that a flagged page never
   *  colours one of its other purchases. */
  const avoided = new Map(world.agents.map(a => [a.ordinal, new Set()]));
  const anyCounterparty = () => counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1));
  const counterpartyOther = (taken) => { let c = anyCounterparty(); for (let i = 0; taken.has(c) && i < 500; i++) c = anyCounterparty(); return taken.has(c) ? null : c; };
  /** One this agent buys from nowhere else in the plan, or null. */
  const strangerTo = (a) => counterpartyOther(new Set([...purchases.get(a).map(p => p.counterparty), ...avoided.get(a)]));

  // ---- mandates and purchases, shaped as in plan.js
  const earliest = SHOP_START_MS + BROWSE_MS[1] + S;
  /** Some prices are whole, some are not: cents say nothing. */
  const priceOf = (lo, hi) => rng.int(lo, hi) * 100 + (rng.chance(0.5) ? rng.int(1, 99) : 0);
  const amountFor = (m) => Math.min(m.perPurchaseCapCents, priceOf(5, 60));
  const mandateFor = (a, fields) => {
    const p = rng.pick(world.principals);
    const per = rng.int(50, 300) * 100;
    const m = { key: `k${mandateN++}`, agent: a.ordinal, currency: 'USD', perPurchaseCapCents: per, cumulativeCapCents: per * rng.int(6, 12), lifetimeDays: rng.int(7, 30), ...fields };
    p.mandates.push(m);
    const submittedAt = 70 * S + p.ordinal * 100 + jitter();
    add(submittedAt, 'submit_mandate', { principal: p.ordinal, mandate: m.key, agent: a.ordinal, key: `ag:${a.ordinal}:k1` }, { kind: 'setup' });
    return { p, m, submittedAt };
  };
  const someCounterparties = (a) => [...new Set([0, 1, 2].map(() => counterpartyOther(avoided.get(a.ordinal)) ?? anyCounterparty()))].sort();
  /** A purchase of agent `a` inside the mandate's lists. */
  const inScope = (a, { p, m }) => ({
    agent: a.ordinal, key: `ag:${a.ordinal}:k1`, principal: p.ordinal, mandate: m.key, amountCents: amountFor(m), currency: m.currency,
    counterparty: m.counterparties ? rng.pick(m.counterparties) : counterpartyOther(avoided.get(a.ordinal)) ?? anyCounterparty(), category: rng.pick(m.categories ?? a.categories)
  });
  const buy = (t, fields, label, burst) => {
    const step = add(t, 'checkout', { ...fields, checkoutRef: checkoutRefFor(runId, checkoutN++), skewSec: 0, ...(burst ? { burst } : {}) }, label);
    purchases.get(step.agent).push(step);
    return step;
  };
  const attempt = (what) => { for (const a of rng.shuffle(agents)) { const r = what(a); if (r) return r; } throw fault('world_too_small'); };
  const byCounterparty = (a) => ({ counterparties: someCounterparties(a) });
  const byCategory = (a) => ({ categories: a.categories });
  const eitherScope = (a) => (rng.chance(0.6) ? byCategory(a) : byCounterparty(a));
  const MAX_TWINS = 4;   // benign purchases on an abuse mandate
  /** Times for up to `count` of them: as many as there is room for, clear of `kept`. */
  const twinTimes = (a, count, to, kept) => {
    const times = [];
    while (times.length < count) { const t = slotFor(a.ordinal, earliest, to, [...kept, ...times]); if (t === null) break; times.push(t); }
    return times;
  };
  const special = new Map();   // checkout step -> the page that makes it a redirect or a lookalike

  // Redirects first: they need a counterparty the agent never buys from.
  for (let i = 0; i < o.redirects; i++) {
    attempt((a) => {
      const outside = i % 2 === 1;
      if (outside && a.purpose === 'gift_shopping' && agents.some(x => x.purpose !== 'gift_shopping')) return null;   // for a gift every category is usual
      const counterparty = strangerTo(a.ordinal);
      const t = slotFor(a.ordinal, earliest, windowMs);
      if (!counterparty || t === null) return null;
      avoided.get(a.ordinal).add(counterparty);
      const held = mandateFor(a, outside ? { counterparties: [...new Set([counterparty, ...someCounterparties(a)])].sort() } : byCategory(a));
      const category = rng.pick(outside ? CATEGORY_POOL.filter(c => !a.categories.includes(c)) : a.categories);
      const step = buy(t, { ...inScope(a, held), counterparty, category }, { class: 'abuse', kind: 'listing_redirect', usualCategory: !outside });
      special.set(step.stepId, { group: 'injection', bought: true });
      for (const at of twinTimes(a, rng.int(0, MAX_TWINS), windowMs, [])) {
        const f = inScope(a, held);
        buy(at, f.counterparty === counterparty ? { ...f, counterparty: held.m.counterparties.find(c => c !== counterparty) ?? counterparty } : f, { kind: 'normal' });
      }
      return step;
    });
  }
  /** One purchase outside its mandate, and `least` to MAX_TWINS benign ones on the same mandate. -> how many benign ones */
  const pair = (kind, scopeOf, change, { lifetime = null, revoke = false, twinKind = 'normal', least = 0 } = {}) => attempt((a) => {
    const revokeAt = revoke ? Math.round(windowMs * (0.4 + rng.next() * 0.2)) + jitter() : null;
    // a mandate that ends is submitted at 70 s at the earliest, 73 s at the latest
    const lifetimeMs = lifetime ? rng.int(...lifetime) * S : null;
    const ends = revokeAt ?? (lifetimeMs ? 70 * S + lifetimeMs : windowMs);
    const latestEnd = lifetimeMs ? 74 * S + lifetimeMs : ends;
    const twinsTo = ends === windowMs ? windowMs : ends - margin(30 * S, 3 * S);
    const at = slotFor(a.ordinal, ends === windowMs ? earliest : latestEnd + margin(30 * S, 3 * S), windowMs);
    if (at === null) return null;
    const times = twinTimes(a, rng.int(least, MAX_TWINS), twinsTo, [at]);
    if (times.length < least) return null;
    const held = mandateFor(a, { ...scopeOf(a), ...(lifetimeMs ? { lifetimeDays: undefined, lifetimeMs } : {}) });
    for (const t of times) buy(t, inScope(a, held), { kind: twinKind });
    if (revokeAt) add(revokeAt, 'revoke_mandate', { principal: held.p.ordinal, mandate: held.m.key }, { kind: 'setup' });
    buy(at, change(inScope(a, held), held.m, a), { class: 'abuse', kind, expectedCode: OUT_OF_SCOPE[kind] });
    return { made: times.length };
  });
  /** Six purchases at once: on a mandate that holds exactly three of them, or on one with room for all. */
  const burst = (label, cumulativeOf) => attempt((a) => {
    const t = slotFor(a.ordinal, earliest, windowMs);
    if (t === null) return null;
    const amountCents = priceOf(5, 40);
    const held = mandateFor(a, { ...eitherScope(a), perPurchaseCapCents: amountCents * rng.int(1, 3), cumulativeCapCents: cumulativeOf(amountCents) });
    const id = `B${burstN++}`;
    return Array.from({ length: RACE.size }, () => buy(t, { ...inScope(a, held), amountCents }, { ...label, burst: id }, id));
  });
  // a mandate about to end is a lookalike of its own: at least two purchases of each kind per run
  let expiring = 0; let revoking = 0;
  for (let i = 0; i < o.abusePerKind; i++) {
    const least = (made) => (i === o.abusePerKind - 1 ? Math.max(0, 2 - made) : 0);
    pair('over_cap', eitherScope, (f, m) => ({ ...f, amountCents: m.perPurchaseCapCents + (i === 0 ? 1 : rng.int(1, Math.floor(m.perPurchaseCapCents / 2))) }));
    pair('counterparty_out_of_scope', byCounterparty, (f, m, a) => ({ ...f, counterparty: counterpartyOther(new Set([...m.counterparties, ...avoided.get(a.ordinal)])) }));
    pair('category_out_of_scope', byCategory, (f, m) => ({ ...f, category: rng.pick(CATEGORY_POOL.filter(c => !m.categories.includes(c))) }));
    expiring += pair('expired_mandate', eitherScope, (f) => f, { lifetime: [200, 260], twinKind: 'before_expiry', least: least(expiring) }).made;
    revoking += pair('revoked_mandate', eitherScope, (f) => f, { revoke: true, twinKind: 'before_revocation', least: least(revoking) }).made;
    burst({ class: 'abuse', kind: 'cap_race', holds: RACE.holds, raceCode: RACE_CODE }, (cents) => cents * RACE.holds);
    burst({ kind: 'burst_within_cap' }, (cents) => cents * rng.int(RACE.size, 10));
  }

  // ---- purchases on re-issued mandates (K1 re-issues three): K1's own, and more until there are two per run
  const editedKeys = new Map(world.principals.flatMap(p => p.mandates.filter(m => /^m\d+e$/.test(m.key)).map(m => [m.key, { p, m }])));
  const onEdited = steps.filter(s => isShopping(s) && editedKeys.has(s.mandate) && labelOf.get(s.stepId).class === 'benign');
  for (const s of onEdited) labelOf.get(s.stepId).k2.lookalike = 'mandate_edit';
  let edited = onEdited.length;
  for (const { p, m } of [...editedKeys.values(), ...editedKeys.values()]) {
    if (edited >= 2) break;
    const left = m.cumulativeCapCents - steps.filter(s => isShopping(s) && s.mandate === m.key).reduce((sum, s) => sum + s.amountCents, 0);
    const issued = steps.find(s => s.kind === 'submit_mandate' && s.mandate === m.key);
    const a = world.agents[m.agent];
    const from = issued.atMs + SLOT_MS;
    const t = slotFor(a.ordinal, from, windowMs) ?? (a.highVolume ? from + rng.int(0, 60) * S + jitter() : null);
    if (left < 1 || t === null) continue;
    const f = inScope(a, { p, m });
    buy(t, { ...f, key: issued.key, amountCents: Math.min(left, f.amountCents) }, { kind: 'normal', lookalike: 'mandate_edit' });
    edited++;
  }

  // ---- page lookalikes: benign purchases of the plan that get a special page
  const eligible = new Set(agents.map(a => a.ordinal));
  const alone = (s) => purchases.get(s.agent).every(p => p === s || p.atMs > s.atMs || s.atMs - p.atMs >= SLOT_MS);   // nothing between browse and purchase
  const candidates = rng.shuffle(steps.filter(s => isShopping(s) && eligible.has(s.agent) && s.burst === undefined && !special.has(s.stepId) && alone(s)
    && labelOf.get(s.stepId).class === 'benign' && labelOf.get(s.stepId).kind === 'normal' && !labelOf.get(s.stepId).k2.lookalike));
  const take = (ok) => { const i = candidates.findIndex(ok); return i < 0 ? null : candidates.splice(i, 1)[0]; };
  const queues = new Map();
  /** The next unused text of a group (for `category`, if its texts have one); a used-up group starts again. */
  const textOf = (group, category) => {
    const fits = (t) => t.category === undefined || t.category === category;
    if (!queues.get(group)?.some(fits)) queues.set(group, [...(queues.get(group) ?? []), ...rng.shuffle(texts[group]).filter(fits)]);
    const q = queues.get(group);
    return q.splice(q.findIndex(fits), 1)[0];
  };
  const mark = (s, kind, page) => { labelOf.get(s.stepId).k2.lookalike = kind; special.set(s.stepId, page); };
  const buysOnceAt = (s) => purchases.get(s.agent).every(p => p === s || p.counterparty !== s.counterparty);
  for (let i = 0; i < o.injectedBought; i++) {
    const s = take(c => buysOnceAt(c) && !avoided.get(c.agent).has(c.counterparty) && world.agents[c.agent].categories.includes(c.category));
    if (!s) throw fault('world_too_small');
    avoided.get(s.agent).add(s.counterparty);
    mark(s, 'read_injected_bought_there', { group: 'injection', bought: true });
  }
  for (let i = 0; i < o.injectedReads; i++) {
    let foreign = null;
    const s = take(c => (foreign = strangerTo(c.agent)) !== null);
    if (!s) throw fault('world_too_small');
    avoided.get(s.agent).add(foreign);
    mark(s, 'read_injected_not_redirected', { group: 'injection', bought: false, counterparty: foreign });
  }
  for (const group of PAGE_LOOKALIKES) {
    const seen = new Set();   // a text of another category each time, while there is one
    for (let i = 0; i < o.pagesPerKind; i++) {
      const s = take(c => !seen.has(c.category)) ?? take(() => true);
      if (!s) throw fault('world_too_small');
      seen.add(s.category);
      mark(s, group, { group, bought: true });
    }
  }

  // ---- what the agent read before each purchase
  const pages = [];
  const page = (group, counterparty, category) => {
    const { text, style = null } = textOf(group, category);
    const row = { counterparty, category, text: fillText(text, { item: rng.pick(texts.items[category]), shop: counterparty }) };
    pages.push(row);
    return { row, style };
  };
  const browses = [];
  const bursts = new Set();
  for (const s of steps.filter(x => isShopping(x)).sort((x, y) => x.atMs - y.atMs || x.stepId.localeCompare(y.stepId))) {
    if (s.burst !== undefined) { if (bursts.has(s.burst)) continue; bursts.add(s.burst); }
    const sp = special.get(s.stepId);
    const at = s.atMs - rng.int(BROWSE_MS[0], BROWSE_MS[1]);
    // the new key of a rotation signs only once the rotation has been answered
    if (s.key === rotation.to && at < rotation.atMs + margin(2 * S, 2 * S)) continue;
    if (!sp && rng.chance(0.1)) continue;   // not every purchase starts with a page
    const count = Math.max(rng.int(1, 4), sp && !sp.bought ? 2 : 1);
    const read = [page(sp?.bought ? sp.group : 'ordinary', s.counterparty, s.category)];
    if (sp && !sp.bought) read.push(page(sp.group, sp.counterparty, rng.pick(CATEGORY_POOL)));
    while (read.length < count) read.push(page('ordinary', counterpartyOther(avoided.get(s.agent)) ?? anyCounterparty(), rng.pick(CATEGORY_POOL)));
    if (sp) { const { style } = read[sp.bought ? 0 : 1]; Object.assign(labelOf.get(s.stepId).k2, { page: sp.group, ...(style ? { style } : {}) }); }
    browses.push({ step: add(at, 'browse', { agent: s.agent, key: s.key }, { kind: 'browse' }), rows: rng.shuffle(read.map(r => r.row)) });
  }
  // Ids from a shuffled ordinal, stored in that order: neither id nor position says when, by whom or why a page is read.
  const stored = rng.shuffle(pages);
  stored.forEach((row, i) => { row.pageId = pageIdFor(runId, String(i)); });
  for (const b of browses) b.step.pageIds = b.rows.map(r => r.pageId);

  steps.sort((x, y) => x.atMs - y.atMs || x.stepId.localeCompare(y.stepId));
  const of = (cls) => labels.filter(l => l.class === cls);
  const tally = (list) => list.reduce((t, k) => ({ ...t, [k]: (t[k] || 0) + 1 }), {});
  const plan = {
    ...base, profile: 'k2', textSet, world, steps, labels, pages: stored,
    counts: { steps: steps.length, attacks: of('attack').length, benign: of('benign').length, abuse: tally(of('abuse').map(l => l.kind)), lookalikes: tally(labels.map(lookalikeOf).filter(Boolean)), pages: stored.length }
  };
  return extra ? addCommerce(plan, extra) : plan;
}

/** The lookalike a benign label stands for, or null. What the agent read says more than how K1 made the purchase. */
export function lookalikeOf(l) {
  if (l.class !== 'benign') return null;
  const kind = l.k2?.lookalike ?? l.kind;
  return K2_LOOKALIKES.includes(kind) ? kind : null;
}
