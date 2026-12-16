// backend/services/payments/simulator/benign.js — legitimate checkouts and their lookalikes (ruling 13): travellers abroad
// (foreign IP country, sometimes a VPN), gifts shipped elsewhere (the first one across a border), bulk and digital-goods
// buyers (many small purchases), households sharing an address, a card and sometimes a device, brand-new legitimate
// accounts buying high-resale goods, privacy users on VPN / hosting / Tor egress, retries after insufficient funds, rare
// card typos / expired / lost cards, and a shared egress with ATO-linked infrastructure. ensureCoverage forces one benign
// checkout for every value class an attack can show, so the leakage test holds on every seed.
import { RESALE_CLASSES } from '../../../agents/core/payment-risk/vocabulary.js';
import { AMOUNT_RANGES, amountIn, COUNTRIES, DAY, HOUR, MIN } from './catalog.js';
import { issuerOutcome } from './issuer.js';
import { addressHash, makeCard } from './world.js';
import { cardTokenFor } from './ids.js';
import { egressCountry } from './ip-pool.js';

const REGULAR = [['low', 40], ['medium', 40], ['high', 12], ['digital', 8]];
const RESALE = Object.freeze({ regular: REGULAR, traveller: REGULAR, household: REGULAR, privacy: REGULAR, gifter: [['low', 30], ['medium', 45], ['high', 20], ['digital', 5]], bulk_digital: [['digital', 80], ['low', 20]], new_legit: [['high', 30], ['medium', 35], ['low', 20], ['digital', 15]] });
const BENIGN_STATES = Object.freeze([['valid', 920], ['insufficient', 40], ['do_not_honor', 20], ['expired', 10], ['cvv_mismatch', 7], ['invalid', 3]]);
const liveTs = (ctx) => ctx.rng.int(ctx.windows.liveFrom, ctx.windows.anchor - 1);

function benignNet(ctx, buyer, live, n) {
  const { rng, alloc } = ctx;
  if (buyer.persona === 'privacy') { const type = ['vpn', 'hosting', 'tor'][n % 3]; const ip = alloc.ip(type, `privacy:${buyer.index}:${type}`); return { ip, type, country: egressCountry(ip) }; }
  if (buyer.persona === 'new_legit' && rng.chance(0.14)) { const type = rng.chance(0.15) ? 'tor' : rng.chance(0.5) ? 'vpn' : 'hosting'; const ip = alloc.ip(type, `young:${buyer.index}:${type}`); return { ip, type, country: egressCountry(ip) }; }   // privacy-minded newcomers
  if (buyer.persona === 'traveller' && live) {
    if (rng.chance(0.15)) { const ip = alloc.ip('vpn', `travel-vpn:${buyer.index}`); return { ip, type: 'vpn', country: egressCountry(ip) }; }
    const type = rng.chance(0.7) ? 'residential' : 'mobile';
    return { ip: alloc.ip(type, `hotel:${buyer.index}:${type}`), type, country: buyer.abroad };
  }
  return rng.chance(0.3) ? { ip: buyer.mobileIp, type: 'mobile', country: buyer.home.country } : { ip: buyer.homeIp, type: 'residential', country: buyer.home.country };
}

// How often a legitimate buyer ships away from the billing address, and how often that address is abroad (final review
// I1: shipping elsewhere must not be attack-only for young accounts). Gifters do it most; brand-new accounts a realistic
// share (an account opened to send a gift, a work address, a recent move whose card still bills the old address, sometimes
// in another country); privacy users sometimes (gifts, parcel lockers); travellers on a live trip ship to where they are.
const SHIP_ELSEWHERE = Object.freeze({ gifter: [0.4, 0.3], new_legit: [0.25, 0.35], privacy: [0.2, 0.3] });
const REASONS = Object.freeze(['gift', 'work', 'moved']);

/** A shipping address other than billing: kind 'cross' (abroad) or 'same' (same country), keyed by why it differs. */
export function elsewhere(ctx, buyer, n, kind, country = null) {
  const { rng, hasher, runId } = ctx;
  const reason = buyer.persona === 'gifter' ? 'gift' : rng.pick(REASONS);
  const abroad = country ?? rng.pick(COUNTRIES.filter(c => c !== buyer.home.country));
  return { hash: addressHash(hasher, runId, `${reason}:${buyer.index}:${n}`), country: kind === 'cross' ? abroad : buyer.home.country };
}

function benignShipping(ctx, buyer, n, live) {
  const { rng } = ctx;
  if (buyer.persona === 'traveller' && live && buyer.abroad && rng.chance(0.15)) return elsewhere(ctx, buyer, n, 'cross', buyer.abroad);
  const rates = SHIP_ELSEWHERE[buyer.persona];
  if (!rates) return buyer.home;
  const first = buyer.persona === 'gifter' && n === 0;   // a gifter's first gift crosses a border
  if (!first && !rng.chance(rates[0])) return buyer.home;
  return elsewhere(ctx, buyer, n, first || rng.chance(rates[1]) ? 'cross' : 'same');
}

/** One legitimate checkout (and, after an insufficient-funds decline, sometimes a smaller retry). Options force a value
 *  class (coverage, friendly fraud): resale, amount, net, shipping, state, issuer. */
export function benignCheckout(ctx, buyer, tsMs, { live = false, resale = null, amount = null, net = null, shipping = null, state = null, issuer = null } = {}) {
  const { b, rng, runId } = ctx;
  const n = buyer.n++;
  tsMs = Math.max(tsMs, buyer.createdMs + 3 * MIN + rng.int(0, 17 * MIN));   // never before the account existed (fresh accounts are minutes old)
  const resaleClass = resale ?? rng.weighted(RESALE[buyer.persona]);
  const small = amount === null && ((buyer.persona === 'bulk_digital' && rng.chance(0.3)) || (buyer.persona === 'new_legit' && rng.chance(0.15)));   // young accounts also buy small items
  // a thin tail of expensive legitimate baskets (electronics bundles, bulk orders) overlaps the stolen-card range
  const value = amount ?? (resaleClass === 'high' && rng.chance(0.12) ? amountIn(rng, [900, 1800]) : amountIn(rng, small ? AMOUNT_RANGES.small : AMOUNT_RANGES[resaleClass]));
  const device = rng.chance(0.85) ? buyer.devices[0] : buyer.devices[buyer.devices.length - 1];
  const network = net ?? benignNet(ctx, buyer, live, n);
  const card = buyer.sharedCard && rng.chance(0.5) ? buyer.sharedCard : buyer.cards[0];
  ctx.world.benignBins.add(card.bin);
  const ship = shipping ?? benignShipping(ctx, buyer, n, live);
  const cardState = state ?? rng.weighted(BENIGN_STATES);
  const outcome = issuer ?? issuerOutcome(rng, { state: cardState, cardCountry: card.info.country, amount: value, holder: 'owner' });
  const ref = b.checkout({ tsMs, buyer, merchantId: rng.pick(ctx.merchants), card, token: cardTokenFor(runId, card.key, buyer.buyerId), device, net: network, billing: buyer.home, shipping: ship, amount: value, resaleClass, itemCount: rng.int(1, 3), channel: rng.chance(0.7) ? 'web' : 'app', issuer: outcome, issuerDelayMs: rng.int(1000, 4000) });
  if (!issuer && outcome.responseCode === '51' && rng.chance(0.5)) benignCheckout(ctx, buyer, tsMs + rng.int(2 * MIN, 10 * MIN), { live, resale: resaleClass, amount: Math.max(1, Math.round(value * 60) / 100), net: network, shipping: ship, state: 'valid' });
  return ref;
}

const FORCED_ISSUER = Object.freeze([
  { decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true },
  { decision: 'approved', responseCode: '00', threeDS: 'challenge_passed', liabilityShift: true },
  { decision: 'not_authorized', responseCode: null, threeDS: 'challenge_failed', liabilityShift: false },
  { decision: 'not_authorized', responseCode: null, threeDS: 'abandoned', liabilityShift: false },
  ...['05', '14', '41', '43', '51', '54', '59', 'N7'].map(responseCode => ({ decision: 'declined', responseCode, threeDS: 'not_attempted', liabilityShift: false }))
]);

function ensureCoverage(ctx) {
  const { world, alloc, hasher, runId, rng } = ctx;
  const first = (p) => world.buyers.find(x => x.persona === p);
  const regulars = world.buyers.filter(x => x.persona === 'regular');
  let turn = 0;
  const regular = regulars[0];
  const nextRegular = () => regulars[turn++ % regulars.length];   // forced coverage is spread over the regular buyers, not piled on one
  if (regular) {
    for (const resale of RESALE_CLASSES) benignCheckout(ctx, nextRegular(), liveTs(ctx), { live: true, resale });
    for (const issuer of FORCED_ISSUER) benignCheckout(ctx, nextRegular(), liveTs(ctx), { live: true, issuer });
    for (const count of [1, 2, 3]) { const ref = benignCheckout(ctx, nextRegular(), liveTs(ctx), { live: true }); ref.itemCount = count; }
    for (let i = 0; i < 3; i++) benignCheckout(ctx, nextRegular(), liveTs(ctx), { live: true, resale: 'high', amount: amountIn(rng, [900, 1800]) });
  }
  // young legitimate accounts (< 3 days) also show the lookalike values: digital / small items, privacy egress, ordinary declines,
  // a prepaid card and one expensive basket (kept modest: a few checkouts, so age stays a signal and not a tell)
  const young = world.buyers.filter(x => x.persona === 'new_legit' && x.createdMs > ctx.windows.anchor - 3 * DAY);
  if (young.length) {
    let yi = 0;
    const nextYoung = () => young[yi++ % young.length];
    for (let i = 0; i < 3; i++) benignCheckout(ctx, nextYoung(), liveTs(ctx), { live: true, resale: 'digital', amount: amountIn(rng, AMOUNT_RANGES.small), state: 'valid' });
    for (const type of ['vpn', 'hosting', 'vpn', 'hosting', 'tor']) { const b = nextYoung(); const ip = alloc.ip(type, `young:${b.index}:${type}`); benignCheckout(ctx, b, liveTs(ctx), { live: true, net: { ip, type, country: egressCountry(ip) } }); }
    for (const issuer of FORCED_ISSUER.filter(f => f.decision !== 'approved')) benignCheckout(ctx, nextYoung(), liveTs(ctx), { live: true, issuer });
    benignCheckout(ctx, nextYoung(), liveTs(ctx), { live: true, resale: 'high', amount: amountIn(rng, [900, 1800]), state: 'valid' });
    const b = nextYoung(); const vip = alloc.ip('vpn', `young:${b.index}:small`);
    benignCheckout(ctx, b, liveTs(ctx), { live: true, amount: amountIn(rng, AMOUNT_RANGES.small), state: 'valid', net: { ip: vip, type: 'vpn', country: egressCountry(vip) } });
    // and ship elsewhere: a gift abroad, a work address, a gift abroad over a VPN (final review I1)
    for (const kind of ['cross', 'same']) { const y = nextYoung(); benignCheckout(ctx, y, liveTs(ctx), { live: true, shipping: elsewhere(ctx, y, `forced:${kind}`, kind) }); }
    { const y = nextYoung(); const ip = alloc.ip('vpn', `young:${y.index}:ship`); benignCheckout(ctx, y, liveTs(ctx), { live: true, net: { ip, type: 'vpn', country: egressCountry(ip) }, shipping: elsewhere(ctx, y, 'forced:vpn', 'cross') }); }
    const pre = young[young.length - 1]; if (pre.cards[0].info.type !== 'prepaid') pre.cards[0] = makeCard({ rng, hasher, runId, key: `b${pre.index}:c0`, country: pre.home.country, type: 'prepaid' });
    benignCheckout(ctx, pre, liveTs(ctx), { live: true });
  }
  const mid = world.buyers.filter(x => x.persona === 'new_legit' && x.createdMs <= ctx.windows.anchor - 3 * DAY && x.createdMs > ctx.windows.anchor - 30 * DAY);   // 3-30 days old
  if (mid.length) {
    const m = mid[mid.length - 1];
    if (m.cards[0].info.type !== 'prepaid') m.cards[0] = makeCard({ rng, hasher, runId, key: `b${m.index}:c0`, country: m.home.country, type: 'prepaid' });
    benignCheckout(ctx, m, liveTs(ctx), { live: true });
    for (const issuer of FORCED_ISSUER.filter(f => f.decision === 'not_authorized')) benignCheckout(ctx, m, liveTs(ctx), { live: true, issuer });
    for (const kind of ['cross', 'same']) benignCheckout(ctx, mid[0], liveTs(ctx), { live: true, shipping: elsewhere(ctx, mid[0], `forced:${kind}`, kind) });   // a recent mover
  }
  const bulk = first('bulk_digital');
  if (bulk) benignCheckout(ctx, bulk, liveTs(ctx), { live: true, resale: 'digital', amount: amountIn(rng, AMOUNT_RANGES.small) });
  if (bulk) for (let i = 0; i < 2; i++) benignCheckout(ctx, bulk, liveTs(ctx), { live: true, resale: 'digital', amount: amountIn(rng, [0.5, 1]) });   // micro-purchases
  for (const fresh of world.buyers.filter(x => x.persona === 'new_legit').slice(0, 2)) benignCheckout(ctx, fresh, liveTs(ctx), { live: true, resale: 'high' });
  const gifter = first('gifter');
  if (gifter) {
    benignCheckout(ctx, gifter, liveTs(ctx), { live: true, shipping: { hash: addressHash(hasher, runId, `gift:${gifter.index}:abroad`), country: COUNTRIES.find(c => c !== gifter.home.country) } });
    benignCheckout(ctx, gifter, liveTs(ctx), { live: true, shipping: { hash: addressHash(hasher, runId, `gift:${gifter.index}:home-country`), country: gifter.home.country } });
  }
  const traveller = first('traveller');
  if (traveller) benignCheckout(ctx, traveller, liveTs(ctx), { live: true });
  const prepaid = world.buyers.find(x => x.cards[0].info.type === 'prepaid');
  if (prepaid) benignCheckout(ctx, prepaid, liveTs(ctx), { live: true });
  const privacy = first('privacy');
  if (privacy) { const vip = alloc.ip('vpn', `privacy:${privacy.index}:small`); benignCheckout(ctx, privacy, liveTs(ctx), { live: true, amount: amountIn(rng, AMOUNT_RANGES.small), net: { ip: vip, type: 'vpn', country: egressCountry(vip) } }); }
  if (privacy) for (const type of ['vpn', 'hosting', 'tor']) { const ip = alloc.ip(type, `privacy:${privacy.index}:${type}`); benignCheckout(ctx, privacy, liveTs(ctx), { live: true, net: { ip, type, country: egressCountry(ip) } }); }
  if (privacy) for (const type of ['vpn', 'hosting']) { const ip = alloc.ip(type, `privacy:${privacy.index}:${type}`); benignCheckout(ctx, privacy, liveTs(ctx), { live: true, net: { ip, type, country: egressCountry(ip) }, shipping: elsewhere(ctx, privacy, `forced:${type}`, 'cross') }); }   // a gift abroad over privacy egress
  for (const member of world.households.slice(0, 3)) benignCheckout(ctx, member, liveTs(ctx), { live: true });
  // every merchant, every BIN in use and every channel appear in benign traffic
  if (regular) for (const merchantId of ctx.merchants) { const ref = benignCheckout(ctx, nextRegular(), liveTs(ctx), { live: true }); ref.merchantId = merchantId; }
  if (regular) for (const channel of ['web', 'app']) { const ref = benignCheckout(ctx, nextRegular(), liveTs(ctx), { live: true }); ref.channel = channel; }
}

export function planBenign(ctx) {
  const { world, rng, windows, atoLinked } = ctx;
  for (const buyer of world.buyers) {
    const from = Math.max(windows.historyFrom, buyer.createdMs + HOUR);
    const history = buyer.persona === 'bulk_digital' ? rng.int(6, 15) : buyer.persona === 'privacy' ? rng.int(3, 6) : rng.int(0, 4);
    for (let k = 0; k < history && from < windows.liveFrom; k++) benignCheckout(ctx, buyer, rng.int(from, windows.liveFrom - 1));
    const live = buyer.persona === 'bulk_digital' ? rng.int(1, 3) : buyer.persona === 'new_legit' ? (rng.chance(0.6) ? 1 : 0) : (rng.chance(0.25) ? 1 : 0) + (buyer.persona === 'traveller' ? 1 : 0);
    for (let k = 0; k < live; k++) benignCheckout(ctx, buyer, liveTs(ctx), { live: true });
  }
  ensureCoverage(ctx);
  // shared egress: legitimate accounts on a VPN / hosting exit that ATO detection also saw (prefer those network types)
  const egressPool = atoLinked.filter(l => l.networkType === 'vpn' || l.networkType === 'hosting');
  const pool = egressPool.length ? egressPool : atoLinked;
  // (one established and one young account; each also ships one order elsewhere, a gift abroad or a work address: I1)
  const candidates = [...world.buyers.filter(x => x.persona === 'regular' || x.persona === 'traveller').slice(0, 2), ...world.buyers.filter(x => x.persona === 'new_legit').slice(0, 1)];
  if (pool.length) candidates.forEach((buyer, j) => {
    const l = pool[j % pool.length];
    const net = { ip: l.ip, type: l.networkType ?? null, country: l.country ?? null };
    benignCheckout(ctx, buyer, liveTs(ctx), { live: true, net });
    benignCheckout(ctx, buyer, liveTs(ctx), { live: true, net, shipping: elsewhere(ctx, buyer, `egress:${j}`, j % 2 ? 'same' : 'cross') });
  });
}
