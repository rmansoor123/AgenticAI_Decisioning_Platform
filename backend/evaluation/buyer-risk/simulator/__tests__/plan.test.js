// buyer risk B3a: the world of invented buyers: shapes of the platform, what each group is about, missing data. Seeds 6901-6920 only.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { generateReturn, generateShipment, generateTransaction } from '../../../../shared/synthetic-data/generators.js';
import { BUYER_ID_RE } from '../../../../services/payments/constants.js';
import { toStoredCheckout } from '../../../../services/payments/ingestion.js';
import { REASON_CATEGORIES } from '../../../../agents/core/payment-risk/disputes.js';
import { valuesOf } from '../../../../services/buyer-risk/links/kinds.js';
import { ASSUMPTIONS, GROUPS, planBuyers } from '../plan.js';

const SEEDS = [6901, 6902, 6903, 6904, 6905, 6906];
const worlds = SEEDS.map(seed => planBuyers({ seed }));
const [first] = worlds;
const all = (f) => worlds.flatMap(f);
const share = (list, f) => list.filter(f).length / list.length;
const keys = (o) => Object.keys(o).sort();
const inGroup = (w, group) => new Set(w.truth.buyers.filter(b => b.group === group).map(b => b.buyerId));
const byId = (rows, field) => new Map(rows.map(r => [r.data[field], r.data]));

describe('the world', () => {
  it('is the same for the same seed, another for another one, and frozen', () => {
    expect(planBuyers({ seed: 6901 })).toEqual(first);
    expect(worlds[1].tables.transactions[0]).not.toEqual(first.tables.transactions[0]);
    expect(() => { first.tables.returns[0].data.reason = 'x'; }).toThrow();
  });
  it('has every group, honest and fraudulent, and unique ids', () => {
    for (const w of worlds) {
      expect(new Set(w.truth.buyers.map(b => b.group))).toEqual(new Set(GROUPS));
      expect(new Set(w.truth.buyers.map(b => b.buyerId)).size).toBe(w.truth.buyers.length);
      for (const [table, rows] of Object.entries(w.tables)) expect([table, new Set(rows.map(r => Object.values(r)[0])).size]).toEqual([table, rows.length]);
    }
    expect(GROUPS.filter(g => ASSUMPTIONS.groups[g].fraud)).toEqual(['serial_not_received', 'empty_box', 'wardrobing', 'ring', 'refund_twice']);
  });
  it('keeps the truth out of the rows', () => {
    const text = JSON.stringify([first.tables, first.down]);
    // "wardrobing" is also the name of a flag that the platform itself stores on every return
    const words = [...GROUPS.filter(g => !['ordinary', 'ring', 'wardrobing'].includes(g)), '"ring', 'has_the_parcel', 'worn_and', 'stranger', 'setId', 'filedBy', 'fate', 'recipient'];
    expect(words.filter(word => text.includes(word))).toEqual([]);
  });
  it('nothing lies in the future, and rows are in the order of time', () => {
    const now = Date.parse(first.now);
    for (const [table, field] of [['transactions', null], ['returns', 'createdAt'], ['pay_checkouts', 'ts'], ['pay_disputes', 'openedAt']]) for (const { data } of first.tables[table]) expect(Date.parse(data[field] ?? data.createdAt ?? data.timestamp)).toBeLessThanOrEqual(now);
    for (const { data } of first.tables.shipments) if (data.actualDelivery) expect(Date.parse(data.actualDelivery)).toBeLessThanOrEqual(now);
    for (const rows of Object.values(first.tables)) expect(rows.map(r => r.created_at)).toEqual(rows.map(r => r.created_at).sort());
  });
});

describe('shapes of the platform', () => {
  const source = (path) => readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');
  const shapes = (table) => new Set(all(w => w.tables[table].map(r => keys(r.data).join())));
  it('transactions: the seeded shape and that of the route', () => {
    const route = ['transactionId', 'sellerId', 'amount', 'buyerId', 'paymentMethod', 'itemId', 'shippingAddress', 'deviceFingerprint', 'status', 'riskScore', 'riskLevel', 'createdAt'];
    const text = source('services/business/transaction-processing/index.js');
    const record = text.slice(text.indexOf('const record = {'), text.indexOf('};', text.indexOf('const record = {')));
    for (const f of route) expect(record).toContain(f);
    expect(shapes('transactions')).toEqual(new Set([keys(generateTransaction()).join(), [...route, 'riskAssessment'].sort().join()]));
  });
  it('shipments, returns, checkouts', () => {
    const shipment = keys(generateShipment());
    expect(shapes('shipments')).toEqual(new Set([shipment.join(), [...shipment, 'orderId'].sort().join()]));
    expect(shapes('returns').has(keys(generateReturn()).join())).toBe(true);
    expect(shapes('returns').size).toBe(2);   // the other one is that of the returns route of B1
    const o = {}, event = { account: o, card: o, cardInfo: o, network: o, billing: o, shipping: o, items: o };
    expect(shapes('pay_checkouts')).toEqual(new Set([keys(toStoredCheckout(event, null, '')).join()]));
    for (const { buyerId } of first.truth.buyers) expect(buyerId).toMatch(BUYER_ID_RE);
  });
  it('disputes have the fields that the dispute service stores', () => {
    const text = source('services/payments/disputes/dispute-service.js');
    const from = text.indexOf('const row = {', text.indexOf('async intake('));
    const block = text.slice(from + 13, text.indexOf('};', from)).replace(/\[\{.*?\}\]/s, '[]');
    const fields = [...block.matchAll(/(?:^|,|\{)\s*([a-zA-Z]+)(?=\s*[:,}]|\s*$)/gm)].map(m => m[1]);
    expect(shapes('pay_disputes')).toEqual(new Set([[...new Set(fields)].sort().join()]));
    for (const { data } of first.tables.pay_disputes) expect(REASON_CATEGORIES).toContain(data.reasonCategory);
  });
  it('the links can read every device, address and hash', () => {
    const now = Date.parse(first.now);
    for (const table of ['transactions', 'pay_checkouts']) expect(valuesOf(table, first.tables[table], { now }).unreadable).toEqual([]);
  });
});

describe('what each group is about', () => {
  const returnsBy = (w, group) => { const ids = inGroup(w, group); return w.truth.returns.filter(r => ids.has(r.buyerId)); };
  const rowOf = (w, r) => w.tables.returns.find(x => x.return_id === r.returnId).data;
  const shipmentOf = (w, transactionId) => w.tables.shipments.find(s => s.data.transactionId === transactionId)?.data;
  it('serial not received: the parcel was delivered on record; parcel lost: mostly it was not', () => {
    const delivered = (group, what) => { const known = all(w => returnsBy(w, group).filter(r => r.what === what).map(r => shipmentOf(w, r.transactionId)).filter(Boolean)); return share(known, s => s.status === 'DELIVERED'); };
    expect(delivered('serial_not_received', 'has_the_parcel')).toBe(1);
    expect(delivered('parcel_lost', 'parcel_really_lost')).toBeGreaterThan(0.1);
    expect(delivered('parcel_lost', 'parcel_really_lost')).toBeLessThan(0.5);
  });
  it('wardrobing: late, after more than two weeks', () => {
    const days = all(w => returnsBy(w, 'wardrobing').filter(r => r.what === 'worn_and_returned').map(r => (Date.parse(rowOf(w, r).createdAt) - Date.parse(shipmentOf(w, r.transactionId)?.actualDelivery)) / 86400000)).filter(Number.isFinite);
    expect(days.length).toBeGreaterThan(50);
    expect(Math.min(...days)).toBeGreaterThanOrEqual(17.9);
  });
  it('refund twice: two returns of one order under its two numbers', () => {
    for (const w of worlds) {
      const second = returnsBy(w, 'refund_twice').filter(r => r.what === 'second_refund');
      expect(second.length).toBeGreaterThan(5);
      for (const r of second) {
        const one = w.truth.returns.find(o => o.transactionId === r.transactionId && o.what === 'first_of_two');
        const numbers = [rowOf(w, one).orderId, rowOf(w, r).orderId].sort();
        expect(numbers).toEqual([w.truth.orders.find(o => o.transactionId === r.transactionId).orderId, r.transactionId].sort());
      }
    }
  });
  it('named by a stranger: the buyer is honest, some returns name an order that does not exist', () => {
    const filed = all(w => { const ids = inGroup(w, 'named_by_stranger'), orders = new Set(w.truth.orders.flatMap(o => [o.orderId, o.transactionId])); return w.truth.returns.filter(r => r.filedBy === 'stranger').map(r => ({ named: ids.has(r.buyerId), known: orders.has(rowOf(w, r).orderId) })); });
    expect(filed.every(f => f.named)).toBe(true);
    expect(share(filed, f => f.known)).toBeGreaterThan(0.3);
    expect(share(filed, f => f.known)).toBeLessThan(0.7);
    expect(all(w => w.truth.buyers).filter(b => b.group === 'named_by_stranger' && b.fraud)).toEqual([]);
  });
  it('accounts share device, card and address in homes as well as in rings; ordinary buyers hardly do', () => {
    const sharing = (group, field) => share(all(w => {
      const ids = inGroup(w, group), holders = Map.groupBy(w.tables.pay_checkouts, r => r.data[field]);
      return [...ids].filter(id => w.truth.buyers.find(b => b.buyerId === id).inPayments).map(id => w.tables.pay_checkouts.some(r => r.data.buyerId === id && holders.get(r.data[field]).some(o => o.data.buyerId !== id)));
    }), Boolean);
    for (const group of ['ring', 'household']) expect(sharing(group, 'deviceKey')).toBeGreaterThan(0.3);
    expect(sharing('family_card', 'cardFingerprint')).toBeGreaterThan(0.3);
    expect(sharing('student_home', 'shippingHash')).toBeGreaterThan(0.9);
    expect(sharing('student_home', 'deviceKey')).toBeLessThan(0.15);
    expect(sharing('ordinary', 'cardFingerprint')).toBe(0);
    expect(sharing('ordinary', 'deviceKey')).toBeLessThan(0.1);
  });
  it('clothes, gifts, damage, moving house and a large first order', () => {
    const rate = (group) => { const [r, o] = [all(w => returnsBy(w, group)).length, all(w => w.truth.orders.filter(x => inGroup(w, group).has(x.buyerId))).length]; return r / o; };
    expect(rate('frequent_clothes')).toBeGreaterThan(2 * rate('ordinary'));
    expect(all(w => w.truth.returns).some(r => r.what === 'gift_sent_back_by_recipient')).toBe(true);
    expect(all(w => returnsBy(w, 'damaged_item')).filter(r => r.what === 'item_really_damaged').length).toBeGreaterThan(20);
    const addresses = (w, group) => [...inGroup(w, group)].map(id => new Set(w.tables.pay_checkouts.filter(r => r.data.buyerId === id).map(r => r.data.billingHash)).size);
    expect(share(all(w => addresses(w, 'moved_house')).filter(n => n > 0), n => n === 2)).toBeGreaterThan(0.6);
    expect(Math.max(...all(w => addresses(w, 'ordinary')))).toBe(1);
    for (const id of inGroup(first, 'new_large_first')) expect(byId(first.tables.transactions.filter(r => r.data.buyerId === id).slice(0, 1), 'buyerId').get(id).amount).toBeGreaterThanOrEqual(700);
  });
});

describe('missing data', () => {
  it('orders without shipment, deliveries without date, sources that are down: as assumed, for fraudsters as for others', () => {
    const { orderWithoutShipment, deliveredWithoutDate, sourceDown } = ASSUMPTIONS.records;
    for (const fraud of [true, false]) {
      const parts = worlds.map(w => ({ w, ids: new Set(w.truth.buyers.filter(b => b.fraud === fraud).map(b => b.buyerId)), sent: new Map(w.tables.shipments.map(s => [s.data.transactionId, s.data])) }));
      const orders = parts.flatMap(({ w, ids, sent }) => w.truth.orders.filter(o => ids.has(o.buyerId) && o.fate !== 'blocked').map(o => sent.get(o.transactionId)));
      expect(Math.abs(share(orders, s => !s) - orderWithoutShipment)).toBeLessThan(0.03);
      expect(Math.abs(share(orders.filter(s => s?.status === 'DELIVERED'), s => s.actualDelivery === null) - deliveredWithoutDate)).toBeLessThan(0.03);
      const down = parts.flatMap(({ w, ids }) => [...ids].map(id => (w.down[id] ?? []).length / 5));
      expect(Math.abs(down.reduce((a, b) => a + b, 0) / down.length - sourceDown)).toBeLessThan(0.015);
    }
  });
});
