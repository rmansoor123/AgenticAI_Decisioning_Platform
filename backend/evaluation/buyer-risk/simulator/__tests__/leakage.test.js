// buyer risk B3a: nothing about the form of the rows may tell a fraudster from an honest buyer. A trivial classifier sees ids, the place in
// the table, which fields are there, their types, lengths and spelling, and the clock time. A second one also sees status and amounts, over the
// groups that differ from others in neither. Neither sees what the groups are about: reason, shared values, number and kind of rows. So refunds
// and chargebacks are left out (who claims more has more of them), and the status of shipments (a lost parcel, a return). Planted leaks show that
// both would find one. Seeds 6901-6920 only.
import { describe, it, expect } from 'vitest';
import { ASSUMPTIONS, planBuyers } from '../plan.js';

const TRAIN = Array.from({ length: 10 }, (_, i) => 6901 + i), TEST = Array.from({ length: 10 }, (_, i) => 6911 + i);
const worldsOf = (seeds) => seeds.map(seed => planBuyers({ seed }));
const [train, test] = [worldsOf(TRAIN), worldsOf(TEST)];
const TABLES = ['transactions', 'shipments', 'returns', 'pay_checkouts', 'pay_disputes'];
const ID_FIELDS = { transactions: ['transactionId', 'buyerId', 'sellerId'], shipments: ['shipmentId', 'transactionId', 'orderId', 'trackingNumber'], returns: ['returnId', 'orderId', 'buyerId', 'sellerId'], pay_checkouts: ['checkoutId', 'buyerId', 'eventId', 'cardToken'], pay_disputes: ['disputeId', 'disputeRef', 'checkoutId'] };
const AT = { transactions: d => d.createdAt ?? d.timestamp, shipments: d => d.createdAt, returns: d => d.createdAt, pay_checkouts: d => d.ts, pay_disputes: d => d.openedAt };
/** Whether a delivery has a date is content: a lost parcel has none. plan.test.js compares the missing dates of delivered parcels. */
const CONTENT = new Set(['actualDelivery', 'outcome']);

/** Groups that buy other things than the rest: their amounts are what they are about. */
const OWN_AMOUNTS = new Set(Object.entries(ASSUMPTIONS.groups).filter(([, g]) => g.firstAmount || g.behaviour?.clothesShare).map(([name]) => name));
const isPurchase = (d) => d.type === undefined || d.type === 'SALE';
const size = (amount) => Math.floor(2 * Math.log2(amount));
/** Of a return only the share of the price: clothes come back more often than other things, which is no leak. */
const contentOf = {
  transactions: (d) => ({ word: d.status ?? d.decision, size: size(d.amount) }), pay_checkouts: (d) => ({ word: d.issuer.decision, size: size(d.amount) }),
  returns: (d) => ({ word: d.status, part: Math.floor(d.refundAmount / d.purchaseAmount * 10) }), pay_disputes: (d) => ({ word: d.state, size: size(d.amount) }),
};
const cut = (v, n) => Math.min(n - 1, Math.floor(v * n));
function featuresOf(table, { data }, place) {
  const at = new Date(AT[table](data));
  const f = { keys: Object.keys(data).join(), hour: Math.floor(at.getUTCHours() / 4), weekday: at.getUTCDay(), second: Math.floor(at.getUTCSeconds() / 10), ms: Math.floor(at.getUTCMilliseconds() / 100), roundMs: at.getUTCMilliseconds() === 0 };
  if (place !== null) f.place = cut(place, 8);
  for (const [k, v] of Object.entries(data)) {
    if (CONTENT.has(k)) continue;
    f[`type:${k}`] = v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v;
    if (typeof v === 'number') f[`decimals:${k}`] = (String(v).split('.')[1] ?? '').length;
  }
  for (const k of ID_FIELDS[table]) {
    const id = data[k];
    if (id === undefined) continue;
    const body = id.slice(id.indexOf('-') + 1);
    Object.assign(f, { [`form:${k}`]: `${id.slice(0, 4)}${id.length}${id.replace(/[^-_]/g, '')}`, [`first:${k}`]: cut(body.charCodeAt(0) / 128, 16), [`last:${k}`]: cut(id.charCodeAt(id.length - 1) / 128, 16), [`digits:${k}`]: Math.round(id.replace(/\D/g, '').length / 3), [`case:${k}`]: id === id.toUpperCase() });
  }
  if (table === 'returns') f.reasonForm = `${data.reason === data.reason.toUpperCase()}${/[^A-Za-z_]/.test(data.reason)}`;
  return f;
}
/** Rows with their label; the owner of a shipment or dispute is found over the truth. withPlace false: without the place, which is time. */
function examplesOf(worlds, table, { withPlace = true, content = false, plant = (x) => x } = {}) {
  return worlds.flatMap(({ tables, truth }) => {
    const left = new Set(content ? truth.buyers.filter(b => OWN_AMOUNTS.has(b.group)).map(b => b.buyerId) : []);
    // two returns of one order are what refund_twice and an honest return in parts are about
    const once = new Set([...Map.groupBy(truth.returns, x => x.transactionId ?? x.returnId).values()].filter(l => l.length === 1).map(([x]) => x.returnId));
    const fraud = new Map(truth.buyers.map(b => [b.buyerId, b.fraud]));
    const owner = new Map([...truth.orders.map(o => [o.transactionId, o.buyerId]), ...truth.disputes.map(d => [d.disputeId, d.buyerId])]);
    return tables[table].flatMap((row, i) => {
      const buyerId = row.data.buyerId ?? owner.get(row.data.disputeId ?? row.data.transactionId), label = fraud.get(buyerId);
      if ((table === 'transactions' && !isPurchase(row.data)) || left.has(buyerId) || (content && table === 'returns' && !once.has(row.return_id))) return [];
      const seen = plant(row, label);
      return [{ label, features: { ...featuresOf(table, seen, withPlace ? i / tables[table].length : null), ...(content ? contentOf[table](seen.data) : {}) } }];
    });
  });
}
/** Naive Bayes over the features. */
function learn(examples) {
  const n = { true: 0, false: 0 }, seen = new Map();
  for (const { label, features } of examples) {
    n[label]++;
    for (const [k, v] of Object.entries(features)) { const key = `${k}=${v}`, c = seen.get(key) ?? { true: 0, false: 0 }; c[label]++; seen.set(key, c); }
  }
  return (features) => Object.entries(features).reduce((sum, [k, v]) => { const c = seen.get(`${k}=${v}`) ?? { true: 0, false: 0 }; return sum + Math.log((c.true + 1) / (n.true + 2)) - Math.log((c.false + 1) / (n.false + 2)); }, 0);
}
/** The chance that a row of a fraudster scores higher than one of an honest buyer; 0.5 is guessing. */
function auc(examples, score) {
  const list = examples.map(e => ({ label: e.label, s: score(e.features) })).sort((a, b) => a.s - b.s);
  let rank = 0, sum = 0, positive = 0;
  for (let i = 0; i < list.length;) {
    let j = i;
    while (j < list.length && list[j].s === list[i].s) j++;
    for (let k = i; k < j; k++) if (list[k].label) { sum += rank + (j - i + 1) / 2; positive++; }
    rank += j - i; i = j;
  }
  return (sum - positive * (positive + 1) / 2) / (positive * (list.length - positive));
}
const separation = (table, options) => auc(examplesOf(test, table, options), learn(examplesOf(train, table, options)));

describe('the form of the rows tells nothing', () => {
  for (const table of TABLES) {
    it(`${table}: ids, order, fields and spelling do not separate the groups`, () => {
      const [all, form] = [separation(table), separation(table, { withPlace: false })];
      if (process.env.SHOW_SEPARATION) process.stderr.write(`${table} ${all.toFixed(3)} ${form.toFixed(3)} ${examplesOf(test, table).length}\n`);
      expect(Math.abs(form - 0.5)).toBeLessThan(0.05);
      expect(Math.abs(all - 0.5)).toBeLessThan(0.08);
    });
  }
  for (const table of Object.keys(contentOf)) {
    it(`${table}: neither do status and amounts, where the groups do not differ in them`, () => {
      const seen = separation(table, { content: true, withPlace: false });
      if (process.env.SHOW_SEPARATION) process.stderr.write(`${table} with status and amounts ${seen.toFixed(3)} ${examplesOf(test, table, { content: true }).length}\n`);
      expect(Math.abs(seen - 0.5)).toBeLessThan(table === 'pay_disputes' ? 0.1 : 0.05);
    });
  }
  it('a refund or chargeback has the same form whoever gets it', () => {
    const rows = (worlds) => worlds.flatMap(({ tables, truth }) => { const fraud = new Map(truth.buyers.map(b => [b.buyerId, b.fraud])); return tables.transactions.filter(r => !isPurchase(r.data)).map(r => ({ label: fraud.get(r.data.buyerId), features: { ...featuresOf('transactions', r, null), word: r.data.decision } })); });
    expect(Math.abs(auc(rows(test), learn(rows(train))) - 0.5)).toBeLessThan(0.06);
  });
  it('neither do the id of a buyer, its place in the truth or which sources are down', () => {
    const examples = (worlds) => worlds.flatMap(({ truth, down }) => truth.buyers.map((b, i) => ({ label: b.fraud, features: { place: cut(i / truth.buyers.length, 8), first: b.buyerId[4], last: b.buyerId.at(-1), digits: b.buyerId.replace(/\D/g, '').length, down: String(down[b.buyerId] ?? ''), payments: b.inPayments } })));
    expect(Math.abs(auc(examples(test), learn(examples(train))) - 0.5)).toBeLessThan(0.06);
  });
  it('the classifier does find a leak: a field, a spelling or an id that only some fraudsters have', () => {
    const some = (row) => row.return_id.charCodeAt(row.return_id.length - 1) % 2 === 0;
    const plants = [(d) => ({ ...d, note: null }), (d) => ({ ...d, reason: `${d.reason} ` }), (d) => ({ ...d, returnId: `${d.returnId}0` })];
    for (const change of plants) expect(separation('returns', { plant: (row, label) => (label && some(row) ? { ...row, data: change(row.data) } : row) })).toBeGreaterThan(0.65);
  });
  it('the second classifier finds fraudsters who are never refused, or always refunded in full', () => {
    const always = (change, table = 'returns') => separation(table, { content: true, withPlace: false, plant: (row, label) => (label ? { ...row, data: { ...row.data, ...change(row.data) } } : row) });
    expect(always(d => (['REJECTED', 'DENIED'].includes(d.status) ? { status: 'REFUNDED' } : {}))).toBeGreaterThan(0.51);
    expect(always(d => ({ refundAmount: d.purchaseAmount }))).toBeGreaterThan(0.55);
    expect(always(d => ({ amount: d.amount * 1.5 }), 'transactions')).toBeGreaterThan(0.55);
  });
});
