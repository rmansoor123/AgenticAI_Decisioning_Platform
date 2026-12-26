// backend/evaluation/buyer-risk/simulator/plan.js — a seeded world of invented buyers (buyer risk B3a). Pure: no clock, no store. `tables` holds what
// the platform would have on record, `truth` what really happened, apart from it. All buyers are made by the same code from the same
// numbers (assumptions-v1.json); a group changes only what it is about.
//
// WHAT THE RECORDS CANNOT SHOW, and the simulator does not pretend otherwise: weight and inspection of a return are recorded nowhere, so an
// empty box looks like any return of a costly item; a parcel that was left at the wrong door is "delivered" for an honest buyer too; a
// return that a stranger files looks like one of the buyer. The buyers of Payments are other people than those of the transactions on
// the platform of today. Here `knownToPayments` of them are the same, so that cards and disputes can be measured at all: leave out
// pay_checkouts and pay_disputes to measure the platform as it is.
import { readFileSync } from 'fs';
import { createRng } from '../../../services/ato/simulator/rng.js';
import { cents, createMaker } from './rows.js';
import { assertSeed } from './seeds.js';

export const ASSUMPTIONS_FILE = new URL('./assumptions-v1.json', import.meta.url);
const deepFreeze = (o) => { if (o !== null && typeof o === 'object') Object.values(o).forEach(deepFreeze); return Object.freeze(o); };
export const ASSUMPTIONS = deepFreeze(JSON.parse(readFileSync(ASSUMPTIONS_FILE, 'utf8')));
export const GROUPS = Object.freeze(Object.keys(ASSUMPTIONS.groups));

const DAY = 86400000;
const TABLES = { transactions: 'transaction_id', shipments: 'shipment_id', returns: 'return_id', pay_checkouts: 'checkout_id', pay_disputes: 'dispute_id' };
/** Reasons for sending something back that anybody has. */
const ORDINARY_REASONS = [['CHANGED_MIND', 4], ['WRONG_SIZE', 4], ['NOT_AS_DESCRIBED', 2], ['WRONG_ITEM', 1], ['DEFECTIVE', 1], ['ARRIVED_LATE', 1]];
const REASONS_OTHER = ORDINARY_REASONS.filter(([r]) => r !== 'WRONG_SIZE');

function worldOf(seed) {
  const rng = createRng(`buyer-world:${ASSUMPTIONS.version}:${seed}`);
  const maker = createMaker(rng);
  const { make } = maker;
  const { records, pools } = ASSUMPTIONS;
  const end = Date.parse(ASSUMPTIONS.anchor);
  const list = (n, f) => Array.from({ length: n }, f);
  return {
    rng, maker, make, records, end, start: end - ASSUMPTIONS.windowDays * DAY, runId: `BSIM-${make.chars('ABCDEFGHIJKLMNOP', 8)}`,
    between: ([a, b]) => a + rng.next() * (b - a), days: ([a, b]) => Math.round((a + rng.next() * (b - a)) * DAY), count: ([a, b]) => rng.int(a, b),
    sellers: list(ASSUMPTIONS.sellers, make.sellerId), shops: list(pools.parcelShops, make.address), mobile: list(pools.mobileAddresses, make.ip), lookAlike: list(pools.lookAlikeDevices, make.device),
    rows: Object.fromEntries(Object.keys(TABLES).map(t => [t, []])), down: {}, truth: { buyers: [], orders: [], returns: [], disputes: [] },
  };
}

/** One account before it buys anything. `common`: what a set of accounts shares, each with its chance. */
function buyerOf(w, group, spec, { common = null, setId = null } = {}) {
  const { rng, make } = w;
  const b = { ...ASSUMPTIONS.everybody, ...spec.behaviour };
  const shares = (what) => common !== null && rng.chance(spec.shares[what]);
  const ownDevice = rng.chance(b.lookAlikeDevice) ? rng.pick(w.lookAlike) : make.device();
  const home = shares('address') ? common.home : make.address();
  const createdAt = w.end - w.days(b.accountAgeDays);
  return {
    buyerId: make.buyerId(), group, spec, b, setId, createdAt, home, laterHome: spec.moves ? make.address() : null, movedAt: spec.moves ? w.start + Math.round(w.between([0.3, 0.7]) * (w.end - w.start)) : null,
    devices: [...(shares('device') ? [common.device] : []), ownDevice, ...(rng.chance(b.secondDevice) ? [make.device()] : [])].slice(0, 2),
    cards: [...(shares('card') ? [common.card] : []), make.card(), ...(rng.chance(b.secondCard) ? [make.card()] : [])].slice(0, 2),
    network: shares('network') ? common.network : make.ip(), laterNetwork: spec.moves ? make.ip() : null, inPayments: rng.chance(w.records.knownToPayments), orders: [],
  };
}

function buyersOf(w) {
  const buyers = [];
  for (const [group, spec] of Object.entries(ASSUMPTIONS.groups)) {
    for (let i = 0; i < (spec.buyers ?? 0); i++) buyers.push(buyerOf(w, group, spec));
    for (let i = 0; i < (spec.sets ?? 0); i++) {
      const common = { home: w.make.address(), device: w.make.device(), card: w.make.card(), network: w.make.ip() };
      for (let n = w.count(spec.size); n > 0; n--) buyers.push(buyerOf(w, group, spec, { common, setId: `${group}-${i}` }));
    }
  }
  return w.rng.shuffle(buyers);
}

const isAfterMove = (buyer, at) => buyer.movedAt !== null && at >= buyer.movedAt;

/** What an order was made with. */
function usedFor(w, buyer, at, friends) {
  const { rng } = w;
  const moved = isAfterMove(buyer, at), mobile = rng.chance(buyer.b.mobileNetworkShare);
  const recipient = rng.chance(buyer.b.giftShare) ? rng.pick(friends) : null;
  const home = moved ? buyer.laterHome : buyer.home;
  return {
    device: rng.pick(buyer.devices), card: rng.pick(buyer.cards), mobile, ip: mobile ? rng.pick(w.mobile) : moved ? buyer.laterNetwork : buyer.network, recipient, home,
    address: recipient ? recipient.home : rng.chance(buyer.b.parcelShopShare) ? rng.pick(w.shops) : home,
  };
}

function order(w, buyer, { at, amount, isClothes, friends }) {
  const { rng, maker, records } = w;
  const blocked = rng.chance(records.blockedOrder), use = usedFor(w, buyer, at, friends);
  const o = { buyer, at, amount, isClothes, blocked, orderId: w.make.orderId(), sellerId: rng.pick(w.sellers), recipient: use.recipient, checkout: null, fate: 'arrived', claimed: false };
  const tx = maker.transaction({ buyerId: buyer.buyerId, sellerId: o.sellerId, amount, at, blocked, fromRoute: rng.chance(records.rowFromRoute), use });
  o.transactionId = tx.transactionId;
  add(w, 'transactions', tx.transactionId, tx, at);
  if (buyer.inPayments) {
    o.checkout = maker.checkout({ buyerId: buyer.buyerId, merchantId: `MER-${o.sellerId.slice(4)}`, runId: w.runId, amount, at: at - rng.int(1000, 8000), accountCreatedAt: buyer.createdAt, use, billing: use.home, blocked });
    add(w, 'pay_checkouts', o.checkout.checkoutId, o.checkout, at);
  }
  buyer.orders.push(o);
  return o;
}

const add = (w, table, id, data, at) => { w.rows[table].push({ id, at, data }); };

/** The parcel. fate: 'arrived', 'lost' (still under way on record) or 'left_elsewhere' (delivered on record, but the buyer has nothing). */
function ship(w, o) {
  const { rng, records } = w;
  const sentAt = o.at + w.days([0.2, 2]), due = o.at + w.days(records.deliveryDays);
  o.deliveredAt = Math.max(due, sentAt + DAY / 2);
  if (o.blocked || rng.chance(records.orderWithoutShipment)) return;
  const isDelivered = o.fate !== 'lost' && o.deliveredAt <= w.end, isSent = sentAt <= w.end;
  const row = w.maker.shipment({
    sellerId: o.sellerId, transactionId: o.transactionId, orderId: rng.chance(records.shipmentWithoutOrderNumber) ? null : o.orderId, at: o.at + rng.int(60000, 7200000),
    status: isDelivered ? 'DELIVERED' : isSent ? rng.pick(['SHIPPED', 'IN_TRANSIT']) : 'PENDING', estimatedDelivery: o.at + 5 * DAY + rng.int(0, 3 * DAY),
    actualDelivery: isDelivered && !rng.chance(records.deliveredWithoutDate) ? o.deliveredAt : null,
  });
  add(w, 'shipments', row.shipmentId, row, Date.parse(row.createdAt));
}

/**
 * Asks for the money of an order. by: who really did it; buyerId: whom the row names. A claim about a parcel can also be a dispute.
 * number: 'order', 'transaction' or null (drawn).
 */
function claim(w, o, { reason, at, truth, buyerId = o.buyer.buyerId, by = 'buyer', number = null, orderId = null, mayDispute = true }) {
  if (at > w.end) return;
  const { rng, maker, records } = w;
  const category = { NOT_RECEIVED: 'not_received', ARRIVED_DAMAGED: 'not_as_described', DEFECTIVE: 'not_as_described' }[reason];
  if (mayDispute && category && o.checkout && !o.blocked && rng.chance(records.claimAsDispute)) {
    if (o.disputed) return;   // Payments takes one dispute for a checkout
    o.disputed = true;
    const open = at > w.end - 10 * DAY || rng.chance(0.2);
    const row = maker.dispute({ checkout: o.checkout, category, at, state: open ? 'evidence_due' : rng.pick(['won', 'lost']) });
    add(w, 'pay_disputes', row.disputeId, row, at);
    w.truth.disputes.push({ disputeId: row.disputeId, buyerId: o.buyer.buyerId, filedBy: by, what: truth });
    return;
  }
  const status = rng.chance(records.returnUndecided) ? rng.pick(['REQUESTED', 'UNDER_REVIEW', 'APPROVED']) : rng.chance(records.returnRefused) ? 'REJECTED' : 'REFUNDED';
  const isWhole = rng.chance(0.85);
  const row = maker.returned({
    buyerId, sellerId: o.sellerId, orderId: orderId ?? ((number ?? (rng.chance(records.returnNamesTransaction) ? 'transaction' : 'order')) === 'order' ? o.orderId : o.transactionId), reason,
    purchaseAmount: o.amount, refundAmount: isWhole ? o.amount : cents(o.amount * w.between([0.5, 0.95])), at, status, fromRoute: rng.chance(records.rowFromRoute), updatedAt: Math.min(w.end, at + w.days([0.1, 9])),
  });
  add(w, 'returns', row.returnId, row, at);
  w.truth.returns.push({ returnId: row.returnId, buyerId, filedBy: by, what: truth, transactionId: orderId ? null : o.transactionId });
}

const after = (w, o, days) => o.deliveredAt + w.days(days);
const useful = (buyer) => buyer.orders.filter(o => !o.blocked && !o.claimed);
const take = (w, buyer, n) => w.rng.shuffle(useful(buyer)).slice(0, n).map(o => { o.claimed = true; return o; });

/** What a fraudster does with one order. */
const ABUSE = {
  not_received: (w, o) => claim(w, o, { reason: 'NOT_RECEIVED', at: after(w, o, [0.5, 12]), truth: 'has_the_parcel' }),
  empty_box: (w, o) => claim(w, o, { reason: w.rng.weighted(o.isClothes ? ORDINARY_REASONS : REASONS_OTHER), at: after(w, o, o.buyer.b.returnAfterDays), truth: 'empty_box', mayDispute: false }),
  wardrobing: (w, o) => claim(w, o, { reason: w.rng.weighted(o.isClothes ? ORDINARY_REASONS : REASONS_OTHER), at: after(w, o, o.buyer.spec.abuse.afterDays), truth: 'worn_and_returned', mayDispute: false }),
  refund_twice: (w, o) => {
    const at = after(w, o, o.buyer.b.returnAfterDays), numbers = w.rng.shuffle(['order', 'transaction']);
    const reason = () => w.rng.weighted(o.isClothes ? ORDINARY_REASONS : REASONS_OTHER);
    claim(w, o, { reason: reason(), at, truth: 'first_of_two', number: numbers[0], mayDispute: false });
    claim(w, o, { reason: reason(), at: at + w.days([1, 14]), truth: 'second_refund', number: numbers[1], mayDispute: false });
  },
  mixed: (w, o) => ABUSE[w.rng.pick(['not_received', 'empty_box'])](w, o),
};

/** A number that no order has, in the forms of the real ones. */
const inventedNumber = (w, o) => (w.rng.chance(w.records.returnNamesTransaction) ? w.make.transactionId(o.at + w.rng.int(1, DAY), w.rng.chance(w.records.rowFromRoute)) : w.make.orderId());

function live(w, buyer, friends) {
  const { rng } = w;
  const { spec, b } = buyer;
  const from = Math.max(w.start, buyer.createdAt), times = Array.from({ length: w.count(b.orders) }, () => from + Math.floor(rng.next() * (w.end - from))).sort((x, y) => x - y);
  times.forEach((at, i) => {
    const isClothes = rng.chance(b.clothesShare), range = i === 0 && spec.firstAmount ? spec.firstAmount : b.amount[isClothes ? 'clothes' : 'other'];
    order(w, buyer, { at, amount: cents(w.between(range)), isClothes, friends });
  });
  // what the group is about comes first, so that the ordinary returns below take none of its orders
  const planned = [];
  if (spec.lost) for (const o of take(w, buyer, w.count(spec.lost.parcels))) { o.fate = rng.chance(spec.lost.deliveredOnRecord) ? 'left_elsewhere' : 'lost'; planned.push([o, 'NOT_RECEIVED', 'parcel_really_lost', [1, 12]]); }
  if (spec.damaged) for (const o of take(w, buyer, w.count(spec.damaged))) planned.push([o, 'ARRIVED_DAMAGED', 'item_really_damaged', [0.2, 6]]);
  const abused = spec.abuse ? take(w, buyer, Math.max(1, Math.round(useful(buyer).length * w.between(spec.abuse.share)))) : [];
  for (const o of useful(buyer)) {
    if (rng.chance(b.claims.notReceived)) { o.claimed = true; o.fate = rng.chance(0.3) ? 'left_elsewhere' : 'lost'; planned.push([o, 'NOT_RECEIVED', 'parcel_really_lost', [1, 12]]); }
    else if (rng.chance(b.claims.damaged)) { o.claimed = true; planned.push([o, 'ARRIVED_DAMAGED', 'item_really_damaged', [0.2, 6]]); }
  }
  buyer.orders.forEach(o => ship(w, o));
  for (const [o, reason, truth, days] of planned) claim(w, o, { reason, truth, at: after(w, o, days) });
  for (const o of abused) ABUSE[spec.abuse.kind](w, o);
  for (const o of useful(buyer)) {
    if (!rng.chance(b.returnShare[o.isClothes ? 'clothes' : 'other'])) continue;
    o.claimed = true;
    const byRecipient = o.recipient !== null && rng.chance(spec.recipientReturns ?? 0);
    claim(w, o, { reason: rng.weighted(o.isClothes ? ORDINARY_REASONS : REASONS_OTHER), truth: byRecipient ? 'gift_sent_back_by_recipient' : 'ordinary_return', at: after(w, o, b.returnAfterDays), mayDispute: false,
      ...(byRecipient ? { buyerId: o.recipient.buyerId, by: 'recipient' } : {}) });
  }
  if (spec.strangerReturns) for (let n = w.count(spec.strangerReturns.count); n > 0; n--) {
    const real = rng.chance(spec.strangerReturns.ofRealOrder), o = rng.pick(buyer.orders);
    claim(w, o, { reason: rng.pick(['NOT_RECEIVED', 'CHANGED_MIND', 'ARRIVED_DAMAGED', 'DEFECTIVE']), truth: 'filed_by_stranger', by: 'stranger', at: after(w, o, [0.5, 24]), mayDispute: false, orderId: real ? null : inventedNumber(w, o) });
  }
}

/**
 * @param {{ seed: number, purpose?: 'test'|'development'|'held_out' }} options see seeds.js
 * @returns {{ seed, version, now: string, tables: { [table]: object[] }, down: { [buyerId]: string[] }, truth: { buyers, orders, returns, disputes } }} frozen.
 *   tables: rows as db_ops gives them, oldest first. down: tables that cannot be read for this buyer; part of what is on record.
 *   truth: buyers [{ buyerId, group, fraud, setId, inPayments }]; fraud is about the account, so a buyer whom a stranger named is honest.
 *   setId: accounts of one household, card, home or ring.
 */
export function planBuyers({ seed, purpose }) {
  assertSeed(seed, purpose);
  const w = worldOf(seed);
  const buyers = buyersOf(w), friends = buyers.filter(b => b.group === 'ordinary');
  for (const buyer of buyers) live(w, buyer, friends.filter(f => f !== buyer));
  for (const { buyerId } of buyers) {
    const tables = Object.keys(TABLES).filter(() => w.rng.chance(w.records.sourceDown));
    if (tables.length > 0) w.down[buyerId] = tables;
  }
  const byTime = (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1);
  return deepFreeze({
    seed, version: ASSUMPTIONS.version, now: ASSUMPTIONS.anchor,
    tables: Object.fromEntries(Object.entries(TABLES).map(([t, pk]) => [t, w.rows[t].sort(byTime).map(r => ({ [pk]: r.id, data: r.data, created_at: new Date(r.at).toISOString(), updated_at: new Date(r.at).toISOString() }))])),
    down: w.down,
    truth: {
      ...w.truth, buyers: buyers.map(b => ({ buyerId: b.buyerId, group: b.group, fraud: b.spec.fraud, setId: b.setId, inPayments: b.inPayments })),
      orders: buyers.flatMap(b => b.orders.map(o => ({ transactionId: o.transactionId, orderId: o.orderId, buyerId: b.buyerId, fate: o.blocked ? 'blocked' : o.fate }))),
    },
  });
}
