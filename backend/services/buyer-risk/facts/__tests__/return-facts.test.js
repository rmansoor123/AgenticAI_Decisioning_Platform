import { describe, it, expect, beforeEach } from 'vitest';
import { returnFacts, RETURN_FACT_CODES } from '../index.js';
import { fakeDb, deps, by, day } from './helpers/fake-db.js';

let db;
const RET = { returnId: 'R1', orderId: 'O1', transactionId: 'T1', buyerId: 'B1', sellerId: 'S1', reason: 'NOT_RECEIVED', refundAmount: 50, purchaseAmount: 999, createdAt: day(-2) };
const TX = { transactionId: 'T1', buyerId: 'B1', sellerId: 'S1', amount: 50, currency: 'USD', type: 'SALE', decision: 'APPROVED', timestamp: day(-20), deviceFingerprint: 'devfp', ipAddress: '10.1.2.3' };
const SHP = { shipmentId: 'P1', orderId: 'O1', transactionId: 'T1', sellerId: 'S1', status: 'DELIVERED', createdAt: day(-19), estimatedDelivery: day(-12), actualDelivery: day(-10), declaredWeight: 2, actualWeight: 2.1, destination: { city: 'Secretville' }, trackingNumber: 'TRACK1' };
const tx = (over = {}) => { const d = { ...TX, ...over }; db.put('transactions', d.transactionId, d); };
const ship = (over = {}) => { const d = { ...SHP, ...over }; db.put('shipments', d.shipmentId, d); };
const ret = (over = {}) => { const d = { ...RET, ...over }; db.put('returns', d.returnId ?? d.return_id, d); };
const facts = async (over = {}, d = {}) => by(await returnFacts({ ...RET, ...over }, deps(db, d)));
beforeEach(() => { db = fakeDb(); });

describe('returnFacts: a complete order', () => {
  it('answers from the records, with source, rows and since', async () => {
    tx(); ship(); ret();
    const f = await facts();
    expect(Object.keys(f)).toEqual(RETURN_FACT_CODES);
    expect(f.order_known).toMatchObject({ answer: 'yes', source: 'transactions', rows: 1, since: day(-20), reason: null, simulated: false, cutOff: false });
    expect(f.order_of_buyer.answer).toBe('yes');
    expect(f.order_of_seller.answer).toBe('yes');
    expect(f.amount_paid).toMatchObject({ answer: 'yes', value: { amount: 50, currency: 'USD' } });
    expect(f.shipped).toMatchObject({ answer: 'yes', source: 'shipments', value: { shipments: 1, shipped: 1, matchedBy: 'transaction_id' } });
    expect(f.delivered).toMatchObject({ answer: 'yes', value: { shipments: 1, delivered: 1, lastAt: day(-10) } });
    expect(f.weight_as_declared).toMatchObject({ answer: 'yes', value: { parcels: [{ declared: 2, actual: 2.1 }] } });
    expect(f.returned_after_delivery).toMatchObject({ answer: 'yes', value: { days: 8 } });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'no', value: { claim: 'not_received' } });
    expect(f.other_refund_on_order).toMatchObject({ answer: 'no', source: 'returns' });
  });

  it('a delivery on record is not said to be in the hands of the buyer', async () => {
    tx(); ship();
    const f = await facts();
    for (const code of ['delivered', 'claim_agrees_with_record']) expect(f[code].text).toMatch(/does not prove that the buyer has it/);
    expect(f.amount_paid.text).toMatch(/not recorded whether the money was collected/);
  });

  it('what a return never holds is unknown, not good', async () => {
    tx(); ship();
    const f = await facts({ returnWeight: 0.1, photos: ['x'], inspected: true });
    for (const code of ['return_parcel_weight', 'return_inspected', 'return_photos']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'not_recorded', rows: 0, value: null });
  });

  it('takes a row of db_ops as well as its data', async () => {
    tx(); ship();
    expect(by(await returnFacts({ return_id: 'R1', data: RET }, deps(db))).order_known.answer).toBe('yes');
  });
});

describe('returnFacts: which order', () => {
  it.each([[{ orderId: undefined, transactionId: undefined }], [{ orderId: 'undefined', transactionId: 'null' }], [{ orderId: '', transactionId: ' ' }]])('no usable id %j: unknown, and nothing is asked', async (over) => {
    db.put('transactions', 'undefined', { ...TX, transactionId: 'undefined' });
    const f = await facts(over);
    for (const code of ['order_known', 'order_of_buyer', 'amount_paid', 'shipped', 'delivered', 'other_refund_on_order']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'order_not_stated' });
    expect(db.calls).toEqual([]);
  });

  it('no record: unknown, never "no"', async () => {
    const f = await facts();
    for (const x of Object.values(f)) expect(x.answer).toBe('unknown');
    expect(f.order_known.reason).toBe('no_record');
  });

  it('finds the transaction through the shipment when only the order number is stated', async () => {
    tx(); ship();
    const f = await facts({ transactionId: undefined });
    expect(f.order_known.answer).toBe('yes');
    expect(f.order_of_buyer.answer).toBe('yes');
    expect(f.delivered.answer).toBe('yes');
  });

  it('an id stored as a number', async () => {
    tx(); ship({ orderId: 77 });
    expect((await facts({ orderId: 77 })).delivered.answer).toBe('yes');
    expect((await facts({ orderId: '77', transactionId: undefined })).order_of_buyer.answer).toBe('yes');
  });

  it('an order number that is a transaction id', async () => {
    tx();
    expect((await facts({ transactionId: undefined, orderId: 'T1' })).amount_paid.answer).toBe('yes');
  });

  it('a shipment without a transaction: the order is known, its buyer and amount are not', async () => {
    ship({ transactionId: undefined });
    const f = await facts({ transactionId: undefined });
    expect(f.order_known).toMatchObject({ answer: 'yes', source: 'shipments' });
    expect(f.order_of_buyer).toMatchObject({ answer: 'unknown', reason: 'no_transaction' });
    expect(f.amount_paid.answer).toBe('unknown');
    expect(f.order_of_seller).toMatchObject({ answer: 'yes', source: 'shipments' });
    expect(f.delivered.answer).toBe('yes');
    expect(f.shipped.value.matchedBy).toBe('order_id');
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'buyer_of_order_unknown' });
  });

  it('a shipment tied to the transaction only by what the return states is not held against the claim', async () => {
    tx(); ship({ transactionId: undefined });
    const f = await facts();
    expect(f.delivered.answer).toBe('yes');
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'link_only_stated' });
    expect(f.returned_after_delivery).toMatchObject({ answer: 'unknown', reason: 'link_only_stated' });
  });

  it.each([
    ['two transactions', () => { tx(); tx({ transactionId: 'T2', buyerId: 'B2' }); ship(); ship({ shipmentId: 'P2', transactionId: 'T2' }); }, { transactionId: undefined }],
    ['another transaction than the stated one', () => { tx(); ship({ transactionId: 'T2' }); }, {}],
    ['another order number at the shipment of the stated transaction', () => { tx(); ship({ orderId: 'O2' }); }, {}],
    ['two sellers', () => { ship({ transactionId: undefined }); ship({ shipmentId: 'P2', transactionId: undefined, sellerId: 'S2' }); }, { transactionId: undefined }],
    ['a parcel of another seller than the transaction', () => { tx(); ship({ transactionId: undefined, sellerId: 'S2' }); }, {}],
  ])('one order number, %s: no order is picked', async (_name, fill, over) => {
    fill();
    const f = await facts(over);
    for (const code of ['order_known', 'order_of_buyer', 'amount_paid', 'delivered', 'claim_agrees_with_record', 'other_refund_on_order']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'several_orders' });
  });

  it('the order of another buyer: said so, and its delivery is not held against this buyer', async () => {
    tx({ buyerId: 'B2' }); ship();
    const f = await facts();
    expect(f.order_of_buyer.answer).toBe('no');
    expect(f.delivered.answer).toBe('yes');
    for (const code of ['returned_after_delivery', 'claim_agrees_with_record']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'order_of_another_buyer' });
    expect(JSON.stringify(f)).not.toContain('B2');
  });

  it('the order of another seller', async () => {
    tx({ sellerId: 'S2' }); ship({ sellerId: 'S2' });
    const f = await facts();
    expect(f.order_of_seller.answer).toBe('no');
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'order_of_another_seller' });
  });

  it('a buyer that is missing on either side matches nobody', async () => {
    tx({ buyerId: undefined }); ship();
    expect((await facts({ buyerId: undefined })).order_of_buyer).toMatchObject({ answer: 'unknown', reason: 'buyer_not_given' });
    expect((await facts()).order_of_buyer).toMatchObject({ answer: 'unknown', reason: 'not_on_record' });
  });

  it.each(['PAYOUT', 'REFUND', 'CHARGEBACK', 'ADJUSTMENT'])('a %s is not an order', async (type) => {
    tx({ type });
    const f = await facts();
    expect(f.order_known).toMatchObject({ answer: 'unknown', reason: 'not_a_purchase' });
    expect(f.amount_paid.answer).toBe('unknown');
  });
});

describe('returnFacts: amount', () => {
  it.each([
    [{ decision: 'BLOCKED' }, 'no', null], [{ decision: undefined, status: 'BLOCK' }, 'no', null],
    [{ decision: 'REVIEW' }, 'unknown', 'not_decided'], [{ decision: undefined, status: 'EVALUATING' }, 'unknown', 'not_decided'], [{ decision: undefined }, 'unknown', 'not_decided'],
    [{ decision: 'APPROVED', status: 'BLOCK' }, 'unknown', 'not_decided'],
    [{ decision: undefined, status: 'APPROVE' }, 'yes', null], [{ amount: '50' }, 'unknown', 'amount_unreadable'], [{ amount: -5 }, 'unknown', 'amount_unreadable'],
  ])('%j: %s', async (over, answer, reason) => {
    tx(over);
    expect((await facts()).amount_paid).toMatchObject({ answer, reason });
  });
  it('the amount the caller states never fills the gap', async () => {
    expect(JSON.stringify(await facts())).not.toContain('999');
  });
  it('a missing currency stays missing', async () => {
    tx({ currency: undefined });
    expect((await facts()).amount_paid.value).toEqual({ amount: 50, currency: null });
  });
});

describe('returnFacts: shipment and delivery', () => {
  const NONE = { actualDelivery: null };
  it.each([
    [{ status: 'PENDING', ...NONE }, 'no', 'no'], [{ status: 'LABEL_CREATED', ...NONE }, 'no', 'no'],
    [{ status: 'SHIPPED', ...NONE }, 'yes', 'no'], [{ status: 'PICKED_UP', ...NONE }, 'yes', 'no'], [{ status: 'IN_TRANSIT', ...NONE }, 'yes', 'no'],
    [{ status: 'RETURNED_TO_SENDER', ...NONE }, 'yes', 'no'], [{ status: 'FAILED', ...NONE }, 'unknown', 'no'],
    [{ status: 'RETURNED', ...NONE }, 'yes', 'unknown'], [{ status: 'RETURNED' }, 'yes', 'yes'],
    [{ status: 'EVALUATING', ...NONE }, 'unknown', 'unknown'], [{ status: 'ON_HOLD', ...NONE }, 'unknown', 'unknown'], [{ status: 'FLAGGED', ...NONE }, 'unknown', 'unknown'],
    [{ status: 'lost at 5 Main St', ...NONE }, 'unknown', 'unknown'], [{ status: undefined, ...NONE }, 'unknown', 'unknown'],
  ])('%j: shipped %s, delivered %s', async (over, shipped, delivered) => {
    tx(); ship(over);
    const f = await facts();
    expect([f.shipped.answer, f.delivered.answer]).toEqual([shipped, delivered]);
    expect(JSON.stringify(f)).not.toContain('Main St');
  });

  it('a delivery date beside a status that says otherwise: unknown', async () => {
    tx(); ship({ status: 'IN_TRANSIT' });
    expect((await facts()).delivered).toMatchObject({ answer: 'unknown', reason: 'records_disagree' });
  });

  it('a delivery before the shipment: the record contradicts itself, so it proves nothing', async () => {
    tx(); ship({ createdAt: day(-5) });
    const f = await facts();
    expect(f.delivered).toMatchObject({ answer: 'unknown', reason: 'delivery_before_shipment' });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'delivery_before_shipment' });
  });

  it.each(['yesterday', '2026-02-30T10:00:00Z', '2026-12-10', 1765000000000, day(3)])('delivery date %s: delivered, date unknown, nothing is computed from it', async (actualDelivery) => {
    tx(); ship({ actualDelivery });
    const f = await facts();
    expect(f.delivered).toMatchObject({ answer: 'yes', value: { lastAt: null } });
    expect(f.returned_after_delivery).toMatchObject({ answer: 'unknown', reason: 'date_unreadable' });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'date_unreadable' });
  });

  it('two parcels, one delivered: not delivered as a whole', async () => {
    tx(); ship(); ship({ shipmentId: 'P2', status: 'IN_TRANSIT', actualDelivery: null });
    const f = await facts();
    expect(f.delivered).toMatchObject({ answer: 'unknown', reason: 'partly_delivered', rows: 2, value: { shipments: 2, delivered: 1 } });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'partly_delivered' });
  });

  it('two delivered parcels: the last date counts', async () => {
    tx(); ship(); ship({ shipmentId: 'P2', orderId: undefined, actualDelivery: day(-4) });
    const f = await facts();
    expect(f.delivered.value).toMatchObject({ delivered: 2, lastAt: day(-4) });
    expect(f.returned_after_delivery.value.days).toBe(2);
  });

  it.each([[2, 1, 'no'], [2, 2.2, 'yes'], [2, 0, 'unknown'], [undefined, 2, 'unknown'], ['2', 2, 'unknown']])('declared %s, actual %s: %s', async (declaredWeight, actualWeight, answer) => {
    tx(); ship({ declaredWeight, actualWeight });
    const f = (await facts()).weight_as_declared;
    expect(f.answer).toBe(answer);
    if (answer !== 'unknown') expect(f.text).toMatch(/says nothing about the parcel that the buyer sent back/);
  });
});

describe('returnFacts: claim and time', () => {
  it('a return before the delivery: no, and a claim "not received" was right when it was made', async () => {
    tx(); ship({ actualDelivery: day(-1) });
    const f = await facts();
    expect(f.returned_after_delivery).toMatchObject({ answer: 'no', value: { days: -1 } });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'yes' });
  });
  it('not received and nothing delivered agrees with the record', async () => {
    tx(); ship({ status: 'IN_TRANSIT', actualDelivery: null });
    expect((await facts()).claim_agrees_with_record.answer).toBe('yes');
  });
  it('arrived late is compared with the promised date', async () => {
    tx(); ship();
    expect((await facts({ reason: 'ARRIVED_LATE' })).claim_agrees_with_record).toMatchObject({ answer: 'yes', value: { claim: 'late' } });
    db.sqlite.exec('DELETE FROM shipments'); ship({ estimatedDelivery: day(-8) });
    expect((await facts({ reason: 'arrived late' })).claim_agrees_with_record.answer).toBe('no');
    db.sqlite.exec('DELETE FROM shipments'); ship({ estimatedDelivery: 'soon' });
    expect((await facts({ reason: 'ARRIVED_LATE' })).claim_agrees_with_record.answer).toBe('unknown');
  });
  it.each(['WRONG_SIZE', 'DEFECTIVE', 'CHANGED_MIND', 'my name is Ann', undefined, 'constructor'])('reason %s cannot be checked against a shipment', async (reason) => {
    tx(); ship();
    const f = await facts({ reason });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'claim_not_checkable' });
    expect(JSON.stringify(f)).not.toContain('Ann');
  });
  it('an unreadable date of the return', async () => {
    tx(); ship();
    const f = await facts({ createdAt: 'x' });
    expect(f.returned_after_delivery).toMatchObject({ answer: 'unknown', reason: 'date_unreadable' });
    expect(f.claim_agrees_with_record.answer).toBe('unknown');
  });
});

describe('returnFacts: other refunds on the order', () => {
  it('counts refunded returns of the same order, not this one and not open ones', async () => {
    tx(); ret({ status: 'REFUNDED' });
    ret({ returnId: undefined, return_id: 'R2', status: 'REFUNDED', refundAmount: 20.1 });
    ret({ returnId: 'R3', status: 'REFUNDED', orderId: undefined, refundAmount: 10.2 });
    ret({ returnId: 'R4', status: 'APPROVED' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'yes', rows: 2, value: { refunds: 2, amounts: { USD: 30.3 }, withoutAmount: 0 } });
  });
  it('this return is left out whichever name its id has', async () => {
    tx(); ret({ returnId: undefined, return_id: 'R1', status: 'REFUNDED' });
    expect((await facts({ returnId: undefined, return_id: 'R1' })).other_refund_on_order.answer).toBe('no');
    expect((await facts({ returnId: undefined })).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'return_id_missing' });
  });
  it('the same number at another seller or transaction may be another order', async () => {
    tx(); ret({ returnId: 'R2', status: 'REFUNDED', transactionId: undefined, sellerId: 'S2' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'several_orders' });
  });
  it('two currencies are not added up; without a currency there is no sum', async () => {
    tx({ currency: undefined });
    ret({ returnId: 'R2', status: 'REFUNDED', currency: 'EUR', refundAmount: 5 }); ret({ returnId: 'R3', status: 'REFUNDED', currency: 'USD', refundAmount: 7 }); ret({ returnId: 'R4', status: 'REFUNDED', refundAmount: 9 });
    expect((await facts()).other_refund_on_order.value).toEqual({ refunds: 3, amounts: { EUR: 5, USD: 7 }, withoutAmount: 1 });
  });
  it('an unknown order and no other return: unknown, not "no"', async () => {
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'no_record' });
  });
  it('a cut-off list says so and does not answer "no"', async () => {
    tx(); for (let i = 0; i < 60; i++) ret({ returnId: `X${i}`, status: 'REQUESTED' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'cut_off', cutOff: true });
  });
});

describe('returnFacts: sources that fail', () => {
  it.each([['fail', 'source_failed'], ['hang', 'source_timeout']])('shipments %s: only their facts are unavailable', async (how, reason) => {
    tx(); ship(); db.broken.set('shipments', how);
    const f = await facts();
    for (const code of ['shipped', 'delivered', 'weight_as_declared', 'returned_after_delivery', 'claim_agrees_with_record']) expect(f[code]).toMatchObject({ answer: 'unavailable', reason, source: 'shipments', value: null, rows: 0 });
    for (const code of ['order_known', 'order_of_buyer', 'amount_paid']) expect(f[code].answer).toBe('yes');
    expect(JSON.stringify(f)).not.toContain('secret');
  });
  it('transactions fail: the order is known by its shipment, the rest of that table is unavailable', async () => {
    tx(); ship(); db.broken.set('transactions', 'fail');
    const f = await facts();
    expect(f.order_known.answer).toBe('yes');
    expect(f.delivered.answer).toBe('yes');
    for (const code of ['order_of_buyer', 'amount_paid', 'claim_agrees_with_record']) expect(f[code]).toMatchObject({ answer: 'unavailable', source: 'transactions' });
  });
  it('nothing found while a source failed is unavailable, not unknown', async () => {
    db.broken.set('shipments', 'fail');
    expect((await facts()).order_known).toMatchObject({ answer: 'unavailable', source: 'shipments' });
  });
  it('a failure is not remembered', async () => {
    tx(); ship(); db.broken.set('shipments', 'fail');
    expect((await facts()).delivered.answer).toBe('unavailable');
    db.broken.clear();
    expect((await facts()).delivered.answer).toBe('yes');
  });
  it('another database than Postgres swallows errors, so it is not asked', async () => {
    tx(); ship();
    const f = await facts({}, { isPostgres: () => false });
    expect(f.order_known).toMatchObject({ answer: 'unavailable', reason: 'not_postgres' });
    expect(db.calls).toEqual([]);
  });
  it('rows that do not fit the question are a failure', async () => {
    tx(); ship();
    const f = await facts({}, { db: { ...db, query: async (table) => (table === 'shipments' ? [{ shipment_id: 'P9', data: { ...SHP, orderId: 'O9', transactionId: 'T9' } }] : []) } });
    expect(f.delivered).toMatchObject({ answer: 'unavailable', reason: 'source_failed' });
  });
});

describe('returnFacts: stated, simulated, private', () => {
  it('claims are listed as stated; seeded risk flags are not even that', async () => {
    tx(); ship();
    const r = await returnFacts({ ...RET, emptyBox: true, wardrobing: 'yes', riskFlags: { serialReturner: true } }, deps(db));
    expect(r.stated).toEqual([{ code: 'reason', value: 'not_received' }, { code: 'purchaseAmount', value: 999 }, { code: 'refundAmount', value: 50 }, { code: 'emptyBox', value: true }]);
    const plain = await returnFacts(RET, deps(db));
    expect(r.facts).toEqual(plain.facts);
  });
  it('a simulated row says so', async () => {
    tx({ simulated: true }); ship();
    const f = await facts();
    expect(f.amount_paid).toMatchObject({ simulated: true });
    expect(f.amount_paid.text).toMatch(/simulated/);
    expect(f.delivered.simulated).toBe(false);
  });
  it('no address, device, tracking number or id leaves', async () => {
    tx(); ship(); ret({ returnId: 'R2', status: 'REFUNDED', email: 'ann@example.org' });
    const text = JSON.stringify(await returnFacts({ ...RET, email: 'ann@example.org' }, deps(db)));
    expect(text).not.toMatch(/devfp|10\.1\.2\.3|Secretville|TRACK1|ann@|"B1"|"T1"|"O1"/);
  });
  it.each([null, undefined, 'x', [], { data: null }])('input %j does not throw', async (row) => {
    const r = await returnFacts(row, deps(db));
    expect(r.facts.every(f => f.answer === 'unknown')).toBe(true);
  });
});
