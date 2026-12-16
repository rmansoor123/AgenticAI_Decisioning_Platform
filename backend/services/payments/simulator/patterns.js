// backend/services/payments/simulator/patterns.js — the six attack patterns of spec §5 (ruling 13), all in the live window.
// Each adds checkouts through the builder (issuer results from the mechanism-only issuer simulator, holder 'impostor'
// except friendly fraud) and one ground-truth label per instance. Keys passed to the id helpers may name a pattern; the
// emitted ids never do (they are hashes).
import { AMOUNT_RANGES, amountIn, COUNTRIES, DAY, MIN } from './catalog.js';
import { issuerOutcome } from './issuer.js';
import { makeCard, addressHash } from './world.js';
import { benignCheckout } from './benign.js';
import { buyerIdFor, deviceFingerprintFor, cardTokenFor } from './ids.js';
import { egressCountry } from './ip-pool.js';
import { binInfo } from '../bins.js';

const STATES = Object.freeze({
  card_testing: [['valid', 35], ['invalid', 30], ['expired', 15], ['cvv_mismatch', 10], ['reported_lost', 10]],
  bin_attack: [['valid', 10], ['invalid', 60], ['expired', 20], ['cvv_mismatch', 10]]
});

const liveStart = (ctx, spanMs) => ctx.rng.int(ctx.windows.liveFrom, Math.max(ctx.windows.liveFrom, ctx.windows.anchor - spanMs - 1));
function account(ctx, key, firstTsMs, maxAgeDays) {
  return { buyerId: buyerIdFor(ctx.runId, `acct:${key}`), country: ctx.rng.pick(COUNTRIES), createdMs: firstTsMs - ctx.rng.int(0, maxAgeDays) * DAY - ctx.rng.int(10 * MIN, 600 * MIN) };
}
function egress(ctx, key, types) {
  const type = ctx.rng.weighted(types);
  const ip = ctx.alloc.ip(type, key);
  return { ip, type, country: type === 'residential' ? ctx.rng.pick(COUNTRIES) : egressCountry(ip) };
}
/** A BIN that legitimate checkouts of this run already used (optionally of one card type), so a BIN never separates
 *  attack from benign traffic by construction (leakage test). */
function benignBin(ctx, type = null) {
  const bins = [...ctx.world.benignBins].sort();
  const typed = type ? bins.filter(b => binInfo(b)?.type === type) : bins;
  return ctx.rng.pick(typed.length ? typed : bins);
}
/** Distinct legitimate card holders (with legitimate checkouts in this run) whose cards someone else uses (stolen card,
 *  ring, ATO-linked spend). */
function cardHolders(ctx, k) {
  const pool = ctx.world.buyers.filter(x => ['regular', 'gifter', 'traveller'].includes(x.persona) && x.n > 0 && !ctx.world.victimIds.has(x.buyerId));
  const picked = ctx.rng.shuffle(pool).slice(0, k);
  for (const v of picked) ctx.world.victimIds.add(v.buyerId);
  return picked;
}
function attackCheckout(ctx, { tsMs, acct, card, device, net, billing, shipping, amount, resaleClass, state = 'valid', merchantId = null }) {
  const { b, rng, runId } = ctx;
  return b.checkout({
    tsMs, buyer: acct, merchantId: merchantId ?? rng.pick(ctx.merchants), card, token: cardTokenFor(runId, card.key, acct.buyerId), device, net, billing, shipping, amount, resaleClass,
    itemCount: resaleClass === 'digital' ? 1 : rng.int(1, 3), channel: rng.chance(0.8) ? 'web' : 'app',
    issuer: issuerOutcome(rng, { state, cardCountry: card.info.country, amount, holder: 'impostor' }), issuerDelayMs: rng.int(1000, 4000)
  });
}

function cardTesting(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const n = rng.int(18, 35);
  const start = liveStart(ctx, n * 60e3);
  const device = deviceFingerprintFor(runId, 'probe:device');
  const net = egress(ctx, 'probe:net', [['hosting', 5], ['vpn', 2], ['residential', 3]]);
  const accts = Array.from({ length: rng.int(1, 2) }, (_, j) => account(ctx, `probe:${j}`, start, 2));
  const merchantId = rng.pick(ctx.merchants);
  const refs = [];
  let t = start;
  for (let i = 0; i < n; i++) {
    const card = makeCard({ rng, hasher, runId, key: `probe:card:${i}`, bin: benignBin(ctx) });
    const billing = { hash: addressHash(hasher, runId, `probe:bill:${i}`), country: card.info.country };
    for (let k = 0, attempts = rng.chance(0.2) ? 2 : 1; k < attempts; k++) {
      t += rng.int(5000, 30000);
      refs.push(attackCheckout(ctx, { tsMs: t, acct: accts[i % accts.length], card, device, net, billing, shipping: billing, amount: amountIn(rng, AMOUNT_RANGES.small), resaleClass: 'digital', state: rng.weighted(STATES.card_testing), merchantId }));
    }
  }
  b.label('card_testing', refs);
  return {};
}

function binAttack(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const bin = benignBin(ctx);
  const n = rng.int(25, 45);
  const start = liveStart(ctx, n * 20e3);
  const devices = Array.from({ length: rng.int(2, 3) }, (_, j) => deviceFingerprintFor(runId, `enum:device:${j}`));
  const nets = devices.map((_, j) => egress(ctx, `enum:net:${j}`, [['hosting', 6], ['vpn', 4]]));
  const accts = Array.from({ length: rng.int(1, 2) }, (_, j) => account(ctx, `enum:${j}`, start, 1));
  const merchantId = rng.pick(ctx.merchants);
  const base = rng.int(0, 9999 - n);
  const refs = [];
  let t = start;
  for (let i = 0; i < n; i++) {
    const card = makeCard({ rng, hasher, runId, key: `enum:card:${i}`, bin, last4: String(base + i).padStart(4, '0') });
    const j = i % devices.length;
    const billing = { hash: addressHash(hasher, runId, `enum:bill:${i}`), country: card.info.country };
    t += rng.int(3000, 20000);
    refs.push(attackCheckout(ctx, { tsMs: t, acct: accts[i % accts.length], card, device: devices[j], net: nets[j], billing, shipping: billing, amount: amountIn(rng, AMOUNT_RANGES.small), resaleClass: 'digital', state: rng.weighted(STATES.bin_attack), merchantId }));
  }
  b.label('bin_attack', refs);
  return {};
}

function stolenCard(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const holders = cardHolders(ctx, rng.int(3, 5));
  if (!holders.length) return { skipped: 'no_card_holders' };
  holders.forEach((v, k) => {
    const card = v.cards[0];
    const start = liveStart(ctx, 45 * MIN);
    const acct = account(ctx, `taker:${k}`, start, 3);
    const net = rng.chance(0.5)
      ? egress(ctx, `taker:net:${k}`, [['vpn', 1], ['hosting', 1]])
      : { ip: ctx.alloc.ip('residential', `taker:res:${k}`), type: 'residential', country: rng.chance(0.7) ? rng.pick(COUNTRIES.filter(c => c !== card.info.country)) : card.info.country };
    const shipping = { hash: addressHash(hasher, runId, `taker:ship:${k}`), country: rng.chance(0.6) ? rng.pick(COUNTRIES.filter(c => c !== v.home.country)) : v.home.country };
    const state = rng.chance(0.2) ? 'reported_lost' : 'valid';
    const device = deviceFingerprintFor(runId, `taker:device:${k}`);
    const refs = [];
    let t = start;
    for (let i = 0, m = rng.int(1, 3); i < m; i++) { t += rng.int(2 * MIN, 15 * MIN); refs.push(attackCheckout(ctx, { tsMs: t, acct, card, device, net, billing: v.home, shipping, amount: amountIn(rng, [300, 1500]), resaleClass: rng.chance(0.7) ? 'high' : 'medium', state })); }
    b.label('stolen_card', refs);
  });
  return {};
}

function reshippingRing(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const holders = cardHolders(ctx, rng.int(3, 5));
  if (holders.length < 2) return { skipped: 'no_card_holders' };
  const dropCountry = rng.pick(COUNTRIES);
  const drops = Array.from({ length: rng.int(1, 2) }, (_, j) => ({ hash: addressHash(hasher, runId, `drop:${j}`), country: dropCountry }));
  const start = liveStart(ctx, 50 * MIN);
  const refs = [];
  holders.forEach((v, k) => {
    let t = start + k * rng.int(3 * MIN, 8 * MIN);
    const acct = account(ctx, `mule:${k}`, t, 20);
    const device = deviceFingerprintFor(runId, `mule:device:${k}`);
    const net = { ip: ctx.alloc.ip('residential', `mule:proxy:${k}`), type: 'residential', country: dropCountry };
    for (let i = 0, n = rng.int(1, 3); i < n; i++) { t += rng.int(1 * MIN, 6 * MIN); refs.push(attackCheckout(ctx, { tsMs: t, acct, card: v.cards[0], device, net, billing: v.home, shipping: drops[(k + i) % drops.length], amount: amountIn(rng, AMOUNT_RANGES.high), resaleClass: 'high' })); }
  });
  b.label('reshipping_ring', refs);
  return {};
}

/** A genuine purchase by the genuine card holder that will later be disputed (P3). Indistinguishable at checkout. */
function friendlyFraud(ctx) {
  const { rng, b, world } = ctx;
  const pool = world.buyers.filter(x => x.persona === 'regular' && !world.victimIds.has(x.buyerId));
  const picked = rng.shuffle(pool).slice(0, rng.int(2, 4));
  if (!picked.length) return { skipped: 'no_accounts' };
  for (const buyer of picked) {
    world.victimIds.add(buyer.buyerId);
    b.label('friendly_fraud', [benignCheckout(ctx, buyer, rng.int(ctx.windows.liveFrom, ctx.windows.anchor - 1), { live: true, amount: amountIn(rng, [100, 600]), resale: rng.pick(['medium', 'high', 'digital']), state: 'valid' })]);
  }
  return {};
}

/** Spend from infrastructure that ATO detection flagged (ruling 9): new accounts, high-resale goods, a taken card or an own prepaid card. */
function atoLinkedSpend(ctx) {
  const { rng, b, hasher, runId, atoLinked } = ctx;
  if (!atoLinked.length) return { skipped: 'no_ato_infrastructure' };
  const k = rng.int(2, 3);
  const holders = cardHolders(ctx, k);
  for (let i = 0; i < k; i++) {
    const l = atoLinked[i % atoLinked.length];
    const start = liveStart(ctx, 30 * MIN);
    const acct = account(ctx, `linked:${i}`, start, 5);
    const own = !holders[i] || rng.chance(0.4);
    const card = own ? makeCard({ rng, hasher, runId, key: `linked:card:${i}`, bin: benignBin(ctx, 'prepaid') }) : holders[i].cards[0];
    const billing = own ? { hash: addressHash(hasher, runId, `linked:bill:${i}`), country: card.info.country } : holders[i].home;
    const shipping = { hash: addressHash(hasher, runId, `linked:ship:${i}`), country: l.country ?? card.info.country };
    const device = deviceFingerprintFor(runId, `linked:device:${i}`);
    const refs = [];
    let t = start;
    for (let j = 0, n = rng.int(1, 2); j < n; j++) { t += rng.int(2 * MIN, 12 * MIN); refs.push(attackCheckout(ctx, { tsMs: t, acct, card, device, net: { ip: l.ip, type: l.networkType ?? null, country: l.country ?? null }, billing, shipping, amount: amountIn(rng, [100, 800]), resaleClass: 'high' })); }
    b.label('ato_linked_spend', refs);
  }
  return {};
}

export const PATTERN_IMPL = Object.freeze({ card_testing: cardTesting, bin_attack: binAttack, stolen_card: stolenCard, reshipping_ring: reshippingRing, friendly_fraud: friendlyFraud, ato_linked_spend: atoLinkedSpend });
