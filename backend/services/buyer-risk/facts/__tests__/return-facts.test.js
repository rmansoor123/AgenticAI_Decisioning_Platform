import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
afterEach(() => { db.release(); });

describe('returnFacts: a complete order', () => {
  it('answers from the records, with source, rows and since', async () => {
    tx(); ship(); ret();
    const f = await facts();
    expect(Object.keys(f)).toEqual(RETURN_FACT_CODES);
    expect(f.order_known).toMatchObject({ answer: 'yes', source: 'transactions', rows: 1, since: day(-20), reason: null, simulated: false, cutOff: false });
    expect(f.order_of_buyer.answer).toBe('yes');
    expect(f.order_of_seller.answer).toBe('yes');
    expect(f.approved_amount).toMatchObject({ answer: 'yes', value: { amount: 50, currency: 'USD' } });
    expect(f.shipped).toMatchObject({ answer: 'yes', source: 'shipments', value: { shipments: 1, shipped: 1, matchedBy: 'transaction_id' } });
    expect(f.delivered).toMatchObject({ answer: 'yes', value: { shipments: 1, delivered: 1, lastAt: day(-10) } });
    expect(f.returned_after_delivery).toMatchObject({ answer: 'yes', value: { days: 8 } });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'no', value: { claim: 'not_received' } });
    expect(f.other_refund_on_order).toMatchObject({ answer: 'no', source: 'returns' });
  });

  it('a delivery on record is not said to be in the hands of the buyer', async () => {
    tx(); ship();
    const f = await facts();
    for (const code of ['delivered', 'claim_agrees_with_record']) expect(f[code].text).toMatch(/does not prove that the buyer has it/);
    expect(f.approved_amount.text).toMatch(/not recorded whether the money was collected/);
  });

  it('what a return never holds is unknown, not good', async () => {
    tx(); ship();
    const f = await facts({ returnWeight: 0.1, photos: ['x'], inspected: true });
    expect(f.weight_as_declared).toMatchObject({ answer: 'unknown', reason: 'no_real_source', rows: 0, value: null });
    expect(f.weight_as_declared.text).toMatch(/random/);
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
    for (const code of ['order_known', 'order_of_buyer', 'approved_amount', 'shipped', 'delivered', 'other_refund_on_order']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'order_not_stated' });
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

  it('only the transaction is stated: nothing is missing from the answer', async () => {
    tx(); ship();
    const f = await facts({ orderId: undefined });
    expect(f.order_known).toMatchObject({ answer: 'yes', unread: null });
    expect(f.delivered).toMatchObject({ answer: 'yes', cutOff: false, unread: null });
    expect(f.other_refund_on_order.answer).toBe('no');
  });

  it('a stated transaction that is not on record is still a number of the order', async () => {
    ship({ transactionId: undefined }); ret({ returnId: 'R2', status: 'REFUNDED', orderId: undefined });
    const f = await facts();
    expect(f.order_known).toMatchObject({ answer: 'yes', source: 'shipments' });
    expect(f.other_refund_on_order.answer).toBe('yes');
  });

  it('an id with a control character is not asked for', async () => {
    expect((await facts({ orderId: 'O\u00001', transactionId: undefined })).order_known.reason).toBe('order_not_stated');
    expect(db.calls).toEqual([]);
  });

  it('an order number that is a transaction id', async () => {
    tx();
    expect((await facts({ transactionId: undefined, orderId: 'T1' })).approved_amount.answer).toBe('yes');
  });

  it('a shipment without a transaction: the order is known, its buyer and amount are not', async () => {
    ship({ transactionId: undefined });
    const f = await facts({ transactionId: undefined });
    expect(f.order_known).toMatchObject({ answer: 'yes', source: 'shipments' });
    expect(f.order_of_buyer).toMatchObject({ answer: 'unknown', reason: 'no_transaction' });
    expect(f.approved_amount.answer).toBe('unknown');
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
    ['two sellers', () => { ship({ transactionId: undefined }); ship({ shipmentId: 'P2', transactionId: undefined, sellerId: 'S2' }); }, { transactionId: undefined }],
    ['a parcel of another seller than the transaction', () => { tx(); ship({ transactionId: undefined, sellerId: 'S2' }); }, {}],
  ])('one order number, %s: no order is picked', async (_name, fill, over) => {
    fill(); ret({ returnId: 'R2', status: 'REFUNDED' });
    const f = await facts(over);
    for (const code of ['order_known', 'order_of_buyer', 'approved_amount', 'delivered', 'claim_agrees_with_record', 'other_refund_on_order']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'several_orders' });
  });

  it.each([
    ['the shipment of the order names another transaction', () => { tx(); ship({ transactionId: 'T2' }); }],
    ['the same, and the stated transaction does not exist', () => { ship({ transactionId: 'T2' }); }],
    ['the shipment of the transaction has another order number', () => { tx(); ship({ orderId: 'O2' }); }],
  ])('stated order and transaction do not belong together: %s', async (_name, fill) => {
    fill(); ret({ returnId: 'R2', status: 'REFUNDED' });
    const f = await facts();
    for (const code of ['order_known', 'order_of_buyer', 'delivered', 'other_refund_on_order']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'numbers_do_not_match' });
    expect(f.order_known.text).not.toMatch(/more than one/);
  });

  it.each([['buyerId', 'order_of_buyer', 'b1'], ['sellerId', 'order_of_seller', 's1']])('%s: outer spaces do not count, a difference in case is unknown', async (field, code, lower) => {
    tx(); ship();
    expect((await facts({ [field]: ` ${lower.toUpperCase()} ` }))[code].answer).toBe('yes');
    expect((await facts({ [field]: lower }))[code]).toMatchObject({ answer: 'unknown', reason: 'differs_in_case' });
  });

  it('an id of 200 characters is asked for, a longer one is not', async () => {
    await facts({ orderId: undefined, transactionId: 'x'.repeat(200) });
    expect(db.calls.length).toBeGreaterThan(0);
    db.calls.length = 0;
    expect((await facts({ orderId: undefined, transactionId: 'x'.repeat(201) })).order_known.reason).toBe('order_not_stated');
    expect(db.calls).toEqual([]);
  });

  it('the order of another buyer: said so, and its delivery is not held against this buyer', async () => {
    tx({ buyerId: 'B2' }); ship();
    const f = await facts();
    expect(f.order_of_buyer.answer).toBe('no');
    expect(f.order_of_buyer.text).toMatch(/gift|family/);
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

  it.each(['PAYOUT', 'REFUND', 'adjustment', 'CHARGEBACK'])('a %s is not an order', async (type) => {
    tx({ type });
    const f = await facts();
    expect(f.order_known).toMatchObject({ answer: 'unknown', reason: 'not_a_purchase' });
    expect(f.approved_amount.answer).toBe('unknown');
  });
});

describe('returnFacts: amount', () => {
  it.each([
    [{ decision: 'BLOCKED' }, 'no', null], [{ decision: undefined, status: 'BLOCK' }, 'no', null],
    [{ decision: 'REVIEW' }, 'unknown', 'not_decided'], [{ decision: undefined, status: 'EVALUATING' }, 'unknown', 'not_decided'], [{ decision: undefined }, 'unknown', 'not_decided'],
    [{ decision: 'APPROVED', status: 'BLOCK' }, 'no', null], [{ decision: 'BLOCKED', status: 'APPROVE' }, 'yes', null], [{ status: 'COMPLETED' }, 'yes', null], [{ decision: { action: 'APPROVE' } }, 'yes', null], [{ status: 'DISPUTED' }, 'unknown', 'contested'], [{ status: 'chargeback' }, 'unknown', 'contested'], [{ status: 'BLOCKED', disputed: true }, 'unknown', 'contested'], [{ status: 'whatever' }, 'unknown', 'not_decided'], [{ amount: 0 }, 'unknown', 'amount_zero'],
    [{ decision: undefined, status: 'APPROVE' }, 'yes', null], [{ amount: '50' }, 'unknown', 'amount_unreadable'], [{ amount: -5 }, 'unknown', 'amount_unreadable'],
  ])('%j: %s', async (over, answer, reason) => {
    tx(over);
    expect((await facts()).approved_amount).toMatchObject({ answer, reason });
  });
  it('the amount the caller states never fills the gap', async () => {
    expect(JSON.stringify(await facts())).not.toContain('999');
  });
  it('a missing currency stays missing', async () => {
    tx({ currency: undefined });
    expect((await facts()).approved_amount.value).toEqual({ amount: 50, currency: null });
    db.sqlite.exec('DELETE FROM transactions'); tx({ currency: 'Dollar' });
    expect((await facts()).approved_amount.value.currency).toBe(null);
  });
});

describe('returnFacts: disputed, charged back, refunded in transactions', () => {
  it('nothing of the kind: no, and the text names its limit', async () => {
    tx(); ship();
    const f = (await facts()).order_contested;
    expect(f).toMatchObject({ answer: 'no', source: 'transactions', rows: 1, value: null });
    expect(f.text).toMatch(/Payments/);
  });
  it.each([
    ['status DISPUTED', { status: 'DISPUTED' }, { disputed: true, chargedBack: false, refunded: false }],
    ['mark disputed', { disputed: true }, { disputed: true, chargedBack: false, refunded: false }],
    ['decision CHARGEBACK', { decision: 'CHARGEBACK' }, { disputed: false, chargedBack: true, refunded: false }],
    ['mark chargedBack', { chargedBack: true }, { disputed: false, chargedBack: true, refunded: false }],
  ])('%s on the order itself: a fact of its own, and the amount is no plain "yes"', async (_name, over, value) => {
    tx(over); ship();
    const f = await facts();
    expect(f.order_known.answer).toBe('yes');
    expect(f.order_contested).toMatchObject({ answer: 'yes', value });
    expect(f.order_contested.text).toMatch(/no proof against the buyer/);
    expect(f.approved_amount).toMatchObject({ answer: 'unknown', reason: 'contested', value: { amount: 50, currency: 'USD' } });
  });
  it.each([
    ['CHARGEBACK', { originalTransactionId: 'T1' }, 'chargedBack'], ['CHARGEBACK', { orderId: 'O1' }, 'chargedBack'], ['REFUND', { originalTransactionId: 'T1' }, 'refunded'],
    ['REFUND', { orderId: 'O1' }, 'refunded'], ['REFUND', { orderId: 'T1' }, 'refunded'],
  ])('a separate row %s with %j', async (type, link, field) => {
    tx(); ship(); tx({ transactionId: 'X1', type, ...link });
    for (const mine of [{}, { transactionId: undefined }, { orderId: undefined }]) {
      const f = await facts(mine);
      expect(f.order_known).toMatchObject({ answer: 'yes', rows: 1 });
      expect(f.order_contested).toMatchObject({ answer: 'yes', rows: 1, value: { disputed: false, chargedBack: false, refunded: false, [field]: true } });
      expect(f.approved_amount).toMatchObject({ answer: 'unknown', reason: 'contested' });
    }
  });
  it('a row of another order does not count', async () => {
    tx(); ship(); tx({ transactionId: 'X1', type: 'REFUND', originalTransactionId: 'T9' });
    expect((await facts()).order_contested.answer).toBe('no');
  });
  it('a refused order has no amount, contested or not known', async () => {
    tx({ decision: 'REVIEW' }); tx({ transactionId: 'X1', type: 'REFUND', originalTransactionId: 'T1' });
    expect((await facts()).approved_amount.reason).toBe('contested');
    db.sqlite.exec('DELETE FROM transactions'); tx({ decision: 'BLOCKED' }); tx({ transactionId: 'X1', type: 'REFUND', originalTransactionId: 'T1' });
    expect((await facts()).approved_amount.answer).toBe('no');
  });
  it('without the transaction nothing is known about it', async () => {
    ship({ transactionId: undefined });
    expect((await facts({ transactionId: undefined })).order_contested).toMatchObject({ answer: 'unknown', reason: 'no_transaction' });
    db.broken.set('transactions', 'fail');
    expect((await facts({ transactionId: undefined })).order_contested).toMatchObject({ answer: 'unavailable', source: 'transactions' });
  });
  it('shipments cannot be read: numbers may be missing, so there is no "no"', async () => {
    tx(); db.broken.set('shipments', 'fail');
    expect((await facts()).order_contested).toMatchObject({ answer: 'unavailable', source: 'shipments' });
  });
  it('more rows than are read: no "no"', async () => {
    tx(); for (let i = 0; i < 51; i++) tx({ transactionId: `A${i}`, type: 'ADJUSTMENT', orderId: 'O1' });
    expect((await facts()).order_contested).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
  });
});

describe('returnFacts: numbers of an order in transactions', () => {
  it('the order number stands in the transaction', async () => {
    tx({ orderId: 'O1' });
    expect((await facts({ transactionId: undefined })).approved_amount.answer).toBe('yes');
  });
  it('a refused attempt beside the approved one under the same number', async () => {
    tx({ transactionId: 'T0', orderId: 'O1', decision: 'BLOCKED', amount: 70 }); tx({ orderId: 'O1' });
    expect((await facts({ transactionId: undefined })).approved_amount).toMatchObject({ answer: 'yes', value: { amount: 50 } });
    expect((await facts({ transactionId: 'T0' })).order_known).toMatchObject({ answer: 'unknown', reason: 'several_orders' });
  });
  it('two approved ones under the same number', async () => {
    tx({ orderId: 'O1' }); tx({ transactionId: 'T2', orderId: 'O1' });
    expect((await facts({ transactionId: undefined })).order_known.reason).toBe('several_orders');
  });
  it('the shipment is found through the order number in the transaction, and the records tie them', async () => {
    tx({ orderId: 'O1' }); ship({ transactionId: undefined });
    const f = await facts({ orderId: undefined });
    expect(f.delivered.answer).toBe('yes');
    expect(f.claim_agrees_with_record.answer).toBe('no');
  });
  it('the stated number is that of the refund: the order is found through it', async () => {
    tx(); tx({ transactionId: 'X1', type: 'REFUND', originalTransactionId: 'T1' });
    const f = await facts({ orderId: undefined, transactionId: 'X1' });
    expect(f.order_known.answer).toBe('yes');
    expect(f.order_contested.answer).toBe('yes');
  });
  it.each([
    ['the order number belongs to another transaction', () => { tx({ orderId: 'O2' }); tx({ transactionId: 'T2', orderId: 'O1' }); }],
    ['the transaction has another order number', () => { tx({ orderId: 'O2' }); ship({ transactionId: undefined }); }],
  ])('stated numbers that do not belong together by the transactions: %s', async (_name, fill) => {
    fill();
    expect((await facts()).order_known).toMatchObject({ answer: 'unknown', reason: 'numbers_do_not_match' });
  });
  it('a shipment and a refund row, but no order in the transactions', async () => {
    ship({ transactionId: undefined }); tx({ transactionId: 'X1', type: 'REFUND', orderId: 'O1' });
    const f = await facts({ transactionId: undefined });
    expect(f.order_known).toMatchObject({ answer: 'yes', source: 'shipments' });
    expect(f.order_contested).toMatchObject({ answer: 'yes', value: { refunded: true } });
    expect(f.approved_amount).toMatchObject({ answer: 'unknown', reason: 'no_transaction' });
  });
  it('a list that is cut off is said beside order and amount, and there is no "no other refund"', async () => {
    tx(); for (let i = 0; i < 51; i++) tx({ transactionId: `A${i}`, type: 'ADJUSTMENT', orderId: 'O1' });
    const f = await facts();
    for (const code of ['order_known', 'approved_amount']) expect(f[code]).toMatchObject({ answer: 'yes', cutOff: true });
    expect(f.other_refund_on_order).toMatchObject({ answer: 'unavailable', reason: 'cut_off', source: 'transactions' });
  });
  it('a failed read is not repeated for the numbers found later', async () => {
    tx(); ship(); db.broken.set('transactions', 'fail');
    await facts({ transactionId: undefined });
    expect(db.calls.filter(t => t === 'transactions')).toHaveLength(3);
  });
  it('disputed first and refunded later: both are said', async () => {
    tx({ disputed: true }); ship(); tx({ transactionId: 'X1', type: 'REFUND', originalTransactionId: 'T1' });
    expect((await facts()).order_contested).toMatchObject({ rows: 2, value: { disputed: true, chargedBack: false, refunded: true } });
  });
  it.each([['named by the shipment', { transactionId: undefined }], ['stated by the return', {}]])('a payout %s is no order, also beside a shipment', async (_name, mine) => {
    tx({ type: 'PAYOUT' }); ship(mine.transactionId === undefined && 'transactionId' in mine ? {} : { transactionId: undefined });
    expect((await facts(mine)).order_known).toMatchObject({ answer: 'unknown', reason: 'not_a_purchase' });
  });
  it('the shipment names another transaction than the one that has the order number', async () => {
    tx({ orderId: 'O1' }); ship({ transactionId: 'T8' });
    expect((await facts({ transactionId: undefined })).order_known.reason).toBe('several_orders');
  });
  it('a refunded return that names the transaction counts whatever seller it names', async () => {
    tx(); ret({ returnId: 'R2', status: 'REFUNDED', sellerId: 'S2' });
    expect((await facts()).other_refund_on_order.answer).toBe('yes');
  });
  it.each([
    ['a shipment', () => ship({ buyerId: 'B2' })], ['a chargeback', () => tx({ transactionId: 'X1', type: 'CHARGEBACK', originalTransactionId: 'T1', buyerId: 'B2' })], ['a refund', () => tx({ transactionId: 'X1', type: 'REFUND', originalTransactionId: 'T1', buyerId: 'B2' })],
  ])('%s that names another buyer: not known whose record it is', async (_name, fill) => {
    tx(); fill();
    const f = await facts();
    for (const code of ['order_known', 'order_of_buyer', 'order_contested']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'several_buyers' });
    expect(JSON.stringify(f)).not.toContain('B2');
  });
  it('a record whose buyer differs only in capital letters', async () => {
    tx(); ship({ buyerId: 'b1' });
    expect((await facts()).order_known).toMatchObject({ answer: 'unknown', reason: 'differs_in_case' });
    ship({ shipmentId: 'P2', buyerId: 'B2' });
    expect((await facts()).order_known.reason).toBe('several_buyers');
  });
  it('stated numbers that do not match: the source is the table that shows it, and the text names no table', async () => {
    tx({ orderId: 'O2' }); tx({ transactionId: 'T2', orderId: 'O1' });
    expect((await facts()).order_known).toMatchObject({ reason: 'numbers_do_not_match', source: 'transactions' });
    db.sqlite.exec('DELETE FROM transactions'); ship({ transactionId: 'T2' });
    const f = (await facts()).order_known;
    expect(f).toMatchObject({ reason: 'numbers_do_not_match', source: 'shipments' });
    expect(f.text).not.toMatch(/shipment/);
  });
  it.each([[false], ['false'], [' No '], ['0'], [0], [''], [null]])('a mark of %j is no mark', async (mark) => {
    tx({ disputed: mark, chargedBack: mark }); ship();
    expect((await facts()).order_contested.answer).toBe('no');
  });
  it.each([[true], ['true'], ['2026-01-02'], [1], [{ id: 1 }]])('a mark of %j is one', async (mark) => {
    tx({ disputed: mark }); ship();
    expect((await facts()).order_contested.value.disputed).toBe(true);
  });
  it.each([[4, 'yes'], [5, 'unknown']])('records linked in a row of %i more', async (more, answer) => {
    tx({ orderId: undefined });
    for (let i = 1; i <= more; i++) tx({ transactionId: `A${i}`, type: 'ADJUSTMENT', originalTransactionId: i === 1 ? 'T1' : `A${i - 1}` });
    const f = (await facts({ orderId: undefined })).order_known;
    expect(f.answer).toBe(answer);
    expect(f.reason).toBe(answer === 'yes' ? null : 'too_many_records');
  });
  it('the texts say that the buyer may be right and that the refund may be that of this return', async () => {
    tx(); ship(); tx({ transactionId: 'X1', type: 'REFUND', originalTransactionId: 'T1' });
    const f = await facts();
    for (const code of ['order_contested', 'approved_amount']) { expect(f[code].text).toMatch(/buyer may simply be right/); expect(f[code].text).toMatch(/this very return/); }
  });
  it('a chain of records without end is not followed', async () => {
    for (let i = 0; i < 30; i++) tx({ transactionId: `C${i}`, type: 'ADJUSTMENT', originalTransactionId: `C${i + 1}` });
    expect((await facts({ orderId: undefined, transactionId: 'C0' })).order_known).toMatchObject({ answer: 'unknown', reason: 'too_many_records' });
    expect(db.calls.length).toBeLessThan(30);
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

  it('one parcel tied to the transaction, one only to the stated number: not compared', async () => {
    tx(); ship(); ship({ shipmentId: 'P2', transactionId: undefined });
    expect((await facts()).claim_agrees_with_record.reason).toBe('link_only_stated');
  });
  it('two delivered parcels, one without a date: nothing is computed', async () => {
    tx(); ship({ estimatedDelivery: day(-8) }); ship({ shipmentId: 'P2', actualDelivery: null });
    const f = await facts({ reason: 'ARRIVED_LATE' });
    expect(f.delivered).toMatchObject({ answer: 'yes', value: { lastAt: null } });
    expect(f.returned_after_delivery.reason).toBe('date_unreadable');
    expect(f.claim_agrees_with_record.reason).toBe('date_unreadable');
  });
  it('one waiting parcel and one with an unclear status: unknown', async () => {
    tx(); ship({ status: 'PENDING', ...NONE }); ship({ shipmentId: 'P2', status: 'ON_HOLD', ...NONE });
    expect((await facts()).shipped).toMatchObject({ answer: 'unknown', reason: 'status_unclear' });
  });
  it('a delivery at the moment of the shipment record is possible', async () => {
    tx(); ship({ createdAt: day(-10) });
    expect((await facts()).delivered.answer).toBe('yes');
  });
  it('two delivered parcels: the last date counts', async () => {
    tx(); ship(); ship({ shipmentId: 'P2', orderId: undefined, actualDelivery: day(-4) });
    const f = await facts();
    expect(f.delivered.value).toMatchObject({ delivered: 2, lastAt: day(-4) });
    expect(f.returned_after_delivery.value.days).toBe(2);
  });

  it.each([['DELIVERED', 'yes'], ['PENDING', 'unavailable']])('more parcels than are read, all %s: shipped %s, delivered unavailable', async (status, shipped) => {
    tx(); for (let i = 0; i < 51; i++) ship({ shipmentId: `M${i}`, status, ...(status === 'PENDING' && NONE) });
    const f = await facts();
    expect(f.shipped).toMatchObject({ answer: shipped, reason: shipped === 'yes' ? null : 'cut_off', cutOff: true });
    expect(f.delivered).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
    expect(f.other_refund_on_order).toMatchObject({ answer: 'unavailable', reason: 'cut_off' });   // their order numbers are not all known
  });
  it('one of the two lists of parcels cut off is enough', async () => {
    tx(); for (let i = 0; i < 51; i++) ship({ shipmentId: `M${i}`, orderId: undefined });
    expect((await facts()).delivered).toMatchObject({ answer: 'unavailable', reason: 'cut_off' });
  });
  it('exactly as many parcels as are read are all of them', async () => {
    tx(); for (let i = 0; i < 50; i++) ship({ shipmentId: `M${i}` });
    expect((await facts()).delivered).toMatchObject({ answer: 'yes', cutOff: false, rows: 50 });
  });
});

describe('returnFacts: claim and time', () => {
  it('a return before the delivery: no, and a claim "not received" was right when it was made', async () => {
    tx(); ship({ actualDelivery: day(-1) });
    const f = await facts();
    expect(f.returned_after_delivery).toMatchObject({ answer: 'no', value: { days: -1 } });
    expect(f.claim_agrees_with_record).toMatchObject({ answer: 'yes' });
  });
  it('between two deliveries: unknown, before the first and after the last: known', async () => {
    tx(); ship({ actualDelivery: day(-10) }); ship({ shipmentId: 'P2', actualDelivery: day(-4) });
    const at = async (n) => { const f = await facts({ createdAt: day(n) }); return [f.returned_after_delivery, f.claim_agrees_with_record].map(x => x.reason ?? x.answer); };
    expect(await at(-12)).toEqual(['no', 'yes']);
    expect(await at(-6)).toEqual(['between_deliveries', 'between_deliveries']);
    expect(await at(-4)).toEqual(['yes', 'no']);
  });
  it('nothing delivered: said so, not "there is no record"', async () => {
    tx(); ship({ status: 'IN_TRANSIT', actualDelivery: null });
    expect((await facts()).returned_after_delivery).toMatchObject({ answer: 'unknown', reason: 'not_delivered', rows: 1 });
    expect((await facts({ reason: 'ARRIVED_LATE' })).claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'not_delivered' });
  });
  it('a delivery date in the future does not confirm "late"', async () => {
    tx(); ship({ actualDelivery: day(3), estimatedDelivery: day(1) });
    expect((await facts({ reason: 'ARRIVED_LATE' })).claim_agrees_with_record).toMatchObject({ answer: 'unknown', reason: 'date_unreadable' });
  });
  it.each(['never arrived', 'Missing', 'lost in transit', 'package not received', "didn't arrive", 'Didn\u2019t arrive.'])('reason "%s" is "not received"', async (reason) => {
    tx(); ship();
    expect((await facts({ reason })).claim_agrees_with_record).toMatchObject({ answer: 'no', value: { claim: 'not_received' } });
  });
  it('both answers about the claim say how weak a shipment status is', async () => {
    tx(); ship();
    const no = (await facts()).claim_agrees_with_record;
    db.sqlite.exec('DELETE FROM shipments'); ship({ status: 'IN_TRANSIT', actualDelivery: null });
    const yes = (await facts()).claim_agrees_with_record;
    expect([no.answer, yes.answer]).toEqual(['no', 'yes']);
    for (const f of [no, yes]) expect(f.text).toMatch(/changed by hand/);
  });
  it('not received and nothing delivered agrees with the record', async () => {
    tx(); ship({ status: 'IN_TRANSIT', actualDelivery: null });
    expect((await facts()).claim_agrees_with_record.answer).toBe('yes');
  });
  it('arrived late is compared with the promised date', async () => {
    tx(); ship();
    expect((await facts({ reason: 'ARRIVED_LATE' })).claim_agrees_with_record).toMatchObject({ answer: 'yes', value: { claim: 'late' } });
    ship({ shipmentId: 'P2', estimatedDelivery: day(-9) });   // one of two parcels came late
    expect((await facts({ reason: 'ARRIVED_LATE' })).claim_agrees_with_record.answer).toBe('yes');
    db.sqlite.exec('DELETE FROM shipments'); ship({ estimatedDelivery: day(-10) });
    expect((await facts({ reason: 'ARRIVED_LATE' })).claim_agrees_with_record.answer).toBe('no');   // on the day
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
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'yes', rows: 2, value: { refunds: 2, requested: { USD: 30.3 }, withoutAmount: 0 } });
    expect((await facts()).other_refund_on_order.text).toMatch(/asked for/);
  });
  it.each([
    ['O1 here, T1 there', { transactionId: undefined }, { orderId: 'T1', transactionId: undefined }],
    ['O1 here, transaction T1 there', { transactionId: undefined }, { orderId: undefined }],
    ['T1 here, O1 there', { orderId: 'T1', transactionId: undefined }, { transactionId: undefined }],
    ['transaction T1 here, O1 there', { orderId: undefined }, { transactionId: undefined }],
    ['transaction T1 here, T1 as the order number there', { orderId: undefined }, { orderId: 'T1', transactionId: undefined }],
  ])('the same order under another name: %s', async (_name, mine, theirs) => {
    tx(); ship(); ret({ returnId: 'R2', status: 'REFUNDED', ...theirs });
    expect((await facts(mine)).other_refund_on_order).toMatchObject({ answer: 'yes', value: { refunds: 1 } });
  });
  it('a return that has an order number in the field of the transaction', async () => {
    tx(); ship(); ret({ returnId: 'R2', status: 'REFUNDED', orderId: undefined, transactionId: 'O1' });
    expect((await facts()).other_refund_on_order.answer).toBe('yes');
  });
  it('the same number with another transaction is not taken for the same order', async () => {
    tx(); ret({ returnId: 'R2', status: 'REFUNDED', transactionId: 'T9' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'refund_of_unclear_order' });
  });
  it('the seller of the record counts, not the stated one', async () => {
    tx(); ret({ returnId: 'R2', status: 'REFUNDED', transactionId: undefined });
    expect((await facts({ sellerId: 'S9' })).other_refund_on_order.answer).toBe('yes');
  });
  it('a stated id cannot hide a refund', async () => {
    tx(); ret({ returnId: 'R-old', status: 'REFUNDED', createdAt: day(-9) });
    const ask = async (row) => by(await returnFacts(row, deps(db))).other_refund_on_order;
    expect(await ask({ ...RET, return_id: 'R-new', returnId: 'R-old' })).toMatchObject({ answer: 'unknown', reason: 'return_ids_differ' });
    expect(await ask({ return_id: 'R-new', data: { ...RET, returnId: 'R-old' } })).toMatchObject({ answer: 'unknown', reason: 'return_ids_differ' });
    expect(await ask({ ...RET, returnId: 'R-old' })).toMatchObject({ answer: 'unknown', reason: 'return_ids_differ' });   // that row was made at another time
    ret({ returnId: 'R-older', status: 'REFUNDED' });
    expect(await ask({ ...RET, return_id: 'R-new', returnId: 'R-old' })).toMatchObject({ answer: 'yes', value: { refunds: 1 } });
  });
  it('the id inside a stored row does not count, its key does', async () => {
    tx(); db.put('returns', 'R2', { ...RET, returnId: 'R1', status: 'REFUNDED' });
    expect((await facts()).other_refund_on_order.answer).toBe('yes');
  });
  it('the returns cannot be read: unavailable, not "no"', async () => {
    tx(); db.broken.set('returns', 'fail');
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unavailable', source: 'returns' });
  });
  it('shipments cannot be read: their order numbers are missing, so there is no "no"', async () => {
    tx(); db.broken.set('shipments', 'fail');
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unavailable', source: 'shipments' });
    ret({ returnId: 'R2', status: 'REFUNDED' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'yes', unread: 'shipments' });
  });
  it('this return is left out whichever name its id has', async () => {
    tx(); ret({ returnId: undefined, return_id: 'R1', status: 'REFUNDED' });
    expect((await facts({ returnId: undefined, return_id: 'R1' })).other_refund_on_order.answer).toBe('no');
    expect((await facts({ returnId: undefined })).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'return_id_missing' });
  });
  it('the same number at another seller or transaction may be another order', async () => {
    tx(); ret({ returnId: 'R2', status: 'REFUNDED', transactionId: undefined, sellerId: 'S2' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'refund_of_unclear_order' });
  });
  it('two currencies are not added up; without a currency there is no sum', async () => {
    tx({ currency: undefined });
    ret({ returnId: 'R2', status: 'REFUNDED', currency: 'EUR', refundAmount: 5 }); ret({ returnId: 'R3', status: 'REFUNDED', currency: 'USD', refundAmount: 7 }); ret({ returnId: 'R4', status: 'REFUNDED', refundAmount: 9 });
    expect((await facts()).other_refund_on_order.value).toEqual({ refunds: 3, approvedOrReceived: 0, open: 0, requested: { EUR: 5, USD: 7 }, withoutAmount: 1 });
  });
  it('this return without an id: with a refund in sight nobody knows whose it is', async () => {
    tx(); ret({ status: 'REFUNDED' });
    expect((await facts({ returnId: 'undefined' })).other_refund_on_order.reason).toBe('return_id_missing');
  });
  it('the same with an approved return', async () => {
    tx(); ret({ status: 'APPROVED' });
    expect((await facts({ returnId: undefined })).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'return_id_missing', rows: 1 });
  });
  it('an unknown order and no other return: unknown, not "no"', async () => {
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'no_record' });
  });
  it('a cut-off list says so and does not answer "no"', async () => {
    tx(); for (let i = 0; i < 60; i++) ret({ returnId: `X${i}`, status: 'REQUESTED' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
    ret({ returnId: 'R2', status: 'REFUNDED', transactionId: undefined });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'yes', cutOff: true });
  });
  it('one of two lists cut off is enough', async () => {
    tx(); for (let i = 0; i < 60; i++) ret({ returnId: `X${i}`, status: 'REQUESTED', transactionId: undefined });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unavailable', reason: 'cut_off' });
  });
  it('without its transaction the order gives no currency', async () => {
    ship({ transactionId: undefined }); ret({ returnId: 'R2', status: 'REFUNDED', transactionId: undefined });
    expect((await facts({ transactionId: undefined })).other_refund_on_order.value).toEqual({ refunds: 1, approvedOrReceived: 0, open: 0, requested: {}, withoutAmount: 1 });
  });
});

describe('returnFacts: sources that fail', () => {
  it.each([['fail', 'source_failed'], ['hang', 'source_timeout']])('shipments %s: only their facts are unavailable', async (how, reason) => {
    tx(); ship(); db.broken.set('shipments', how);
    const f = await facts();
    for (const code of ['shipped', 'delivered', 'returned_after_delivery', 'claim_agrees_with_record']) expect(f[code]).toMatchObject({ answer: 'unavailable', reason, source: 'shipments', value: null, rows: 0 });
    for (const code of ['order_known', 'order_of_buyer', 'approved_amount']) expect(f[code]).toMatchObject({ answer: 'yes', unread: 'shipments' });
    expect(f.order_known.text).toMatch(/would not be seen/);
    expect(JSON.stringify(f)).not.toContain('secret');
  });
  it('transactions fail: the order is known by its shipment, the rest of that table is unavailable', async () => {
    tx(); ship(); db.broken.set('transactions', 'fail');
    const f = await facts();
    expect(f.order_known.answer).toBe('yes');
    expect(f.delivered).toMatchObject({ answer: 'yes', unread: 'transactions' });
    for (const code of ['order_of_buyer', 'approved_amount', 'claim_agrees_with_record']) expect(f[code]).toMatchObject({ answer: 'unavailable', source: 'transactions' });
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

describe('returnFacts: other returns that are approved, received or open', () => {
  it.each(['APPROVED', 'received'])('%s: no "no", and it is counted', async (status) => {
    tx(); ret({ returnId: 'R2', status });
    const f = (await facts()).other_refund_on_order;
    expect(f).toMatchObject({ answer: 'unknown', reason: 'granted_not_refunded', rows: 1, value: { refunds: 0, approvedOrReceived: 1, open: 0 } });
    expect(f.text).toMatch(/approved or received/);
  });
  it('counts by status; rejected ones are not open', async () => {
    tx(); ret({ returnId: 'R2', status: 'REFUNDED' }); ret({ returnId: 'R3', status: 'APPROVED' }); ret({ returnId: 'R4', status: 'RECEIVED' }); ret({ returnId: 'R5', status: 'REQUESTED' }); ret({ returnId: 'R6', status: 'REJECTED' }); ret({ returnId: 'R7', status: 'DENIED' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'yes', rows: 1, value: { refunds: 1, approvedOrReceived: 2, open: 1 } });
  });
  it('only open ones: no, with their number', async () => {
    tx(); ret({ returnId: 'R2', status: 'REQUESTED' }); ret();
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'no', value: { refunds: 0, approvedOrReceived: 0, open: 1 } });
  });
  it('an approved one of an unclear order, or under a stated id that does not fit', async () => {
    tx(); ret({ returnId: 'R2', status: 'APPROVED', transactionId: 'T9' });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'refund_of_unclear_order' });
    ret({ returnId: 'R-old', status: 'APPROVED', createdAt: day(-9) });
    expect((await facts({ returnId: 'R-old' })).other_refund_on_order.reason).toBe('return_ids_differ');
  });
});

describe('returnFacts: other spellings of a number', () => {
  it.each([['orderId', 'o1'], ['transactionId', 't1']])('a refund under %s %s: unknown, not "no"', async (field, value) => {
    tx(); ship(); ret({ returnId: 'R2', status: 'REFUNDED', orderId: undefined, transactionId: undefined, [field]: value });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'unknown', reason: 'differs_in_case' });
  });
  it('the return itself writes it in small letters, the refund in capitals', async () => {
    ship({ transactionId: undefined, orderId: 'o1' }); ret({ returnId: 'R2', status: 'REFUNDED', transactionId: undefined });
    expect((await facts({ orderId: 'o1', transactionId: undefined })).other_refund_on_order.reason).toBe('differs_in_case');
  });
  it.each([' O1', 'O1 '])('outer spaces do not count: %j is the same number', async (orderId) => {
    tx(); ship(); ret({ returnId: 'R2', status: 'REFUNDED', orderId, transactionId: undefined });
    expect((await facts()).other_refund_on_order).toMatchObject({ answer: 'yes', value: { refunds: 1 } });
  });
  it('this return under another spelling is not another return', async () => {
    tx(); ship(); ret({ orderId: 'o1' });
    expect((await facts()).other_refund_on_order.answer).toBe('no');
  });
  it.each([
    ['a shipment', () => ship({ shipmentId: 'P2', orderId: 'o1' })], ['a chargeback', () => tx({ transactionId: 'X1', type: 'CHARGEBACK', originalTransactionId: 't1' })],
    ['a transaction', () => tx({ transactionId: 't1' })], ['a transaction with the order number', () => tx({ transactionId: 'X1', type: 'REFUND', orderId: 'o1' })],
    ['a shipment of the transaction', () => ship({ shipmentId: 'P2', orderId: undefined, transactionId: 't1' })],
  ])('%s under another spelling: nobody knows whether it is this order', async (_name, fill) => {
    tx(); ship(); fill();
    const f = await facts();
    for (const code of ['order_known', 'approved_amount', 'order_contested', 'other_refund_on_order']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'differs_in_case' });
  });
  it('the texts of "no" say which spellings were not searched', async () => {
    tx(); ship();
    const f = await facts();
    for (const code of ['order_contested', 'other_refund_on_order']) { expect(f[code].answer).toBe('no'); expect(f[code].text).toMatch(/were not searched/); }
  });
});

describe('returnFacts: a "no" needs every read', () => {
  const failing = (name) => ({ ...db, query: async (table, where, ...rest) => { if (name(table, where)) throw new Error('x'); return db.query(table, where, ...rest); } });
  it('a failed read turns every "no" about the order into unavailable, and a "yes" keeps its note', async () => {
    tx({ buyerId: 'B2', sellerId: 'S2', decision: 'BLOCKED' }); ship({ sellerId: 'S2', status: 'PENDING', actualDelivery: undefined });
    const plain = await facts();
    const codes = ['order_of_buyer', 'order_of_seller', 'approved_amount', 'order_contested', 'shipped', 'delivered', 'other_refund_on_order'];
    for (const code of codes) expect(plain[code].answer, code).toBe('no');
    const f = await facts({}, { db: failing((table, where) => table === 'transactions' && where.includes('originalTransactionId')) });
    for (const code of codes) expect(f[code], code).toMatchObject({ answer: 'unavailable', reason: 'source_failed', source: 'transactions' });
    expect(f.order_known).toMatchObject({ answer: 'yes', unread: 'transactions' });
  });
  it('every "no" says which spellings were not searched, a "yes" does not', async () => {
    tx({ buyerId: 'B2' }); ship();
    const f = await facts();
    expect(f.order_of_buyer.text).toMatch(/were not searched/);
    expect(f.order_of_seller.text).not.toMatch(/were not searched/);
  });
  it('a shipment was found first, then transactions and shipments fail: nothing to rest on, and no error', async () => {
    tx(); ship(); ret({ returnId: 'R2', status: 'REFUNDED' });
    let asked = 0;
    const d = { db: { ...db, query: async (table, ...rest) => { if (table !== 'returns' && ++asked > 5) throw new Error('gone'); return db.query(table, ...rest); } } };
    const f = await facts({ transactionId: undefined }, d);
    for (const code of ['order_known', 'order_of_buyer', 'order_of_seller', 'approved_amount', 'order_contested', 'shipped', 'delivered', 'returned_after_delivery', 'claim_agrees_with_record']) expect(f[code], code).toMatchObject({ answer: 'unavailable', reason: 'source_failed' });
    expect(f.other_refund_on_order).toMatchObject({ answer: 'yes', unread: 'transactions' });
  });
  it('only a refund was found because the sale could not be read: that is a failed read, not "no purchase"', async () => {
    tx(); tx({ transactionId: 'X1', type: 'REFUND', orderId: undefined, originalTransactionId: 'T1' });
    const d = { db: { ...db, query: async (table, where, ...rest) => { if (where.startsWith('transaction_id') || where.includes("'orderId'")) throw new Error('gone'); return db.query(table, where, ...rest); } } };
    expect((await facts({}, d)).order_known).toMatchObject({ answer: 'unavailable', reason: 'source_failed' });
  });
  it('the same when the time is over between two searches', async () => {
    tx(); ship();
    const d = { totalMs: 60, db: { ...db, query: async (...a) => { await new Promise(r => { setTimeout(r, 40); }); return db.query(...a); } } };
    const f = await facts({ transactionId: undefined }, d);
    expect(f.order_known).toMatchObject({ answer: 'unavailable', reason: 'source_timeout' });
    await new Promise(r => { setTimeout(r, 50); });
  });
  it('claim and moment of the return are unavailable, also where they would say yes', async () => {
    tx(); ship();
    const d = { db: failing((table, where) => table === 'transactions' && where.includes('originalTransactionId')) };
    expect((await facts()).returned_after_delivery.answer).toBe('yes');
    for (const code of ['returned_after_delivery', 'claim_agrees_with_record']) expect((await facts({}, d))[code]).toMatchObject({ answer: 'unavailable', source: 'transactions' });
  });
  it('one list of returns failed', async () => {
    tx(); ship();
    expect((await facts({}, { db: failing((table, where) => table === 'returns' && where.includes('orderId')) })).other_refund_on_order).toMatchObject({ answer: 'unavailable', source: 'returns' });
  });
  it('more shipments than are read', async () => {
    tx(); for (let i = 0; i < 51; i++) ship({ shipmentId: `Q${i}` });
    const f = await facts();
    for (const code of ['order_contested', 'delivered', 'claim_agrees_with_record', 'other_refund_on_order']) expect(f[code], code).toMatchObject({ answer: 'unavailable', reason: 'cut_off', source: 'shipments', cutOff: true });
  });
});

describe('returnFacts: stated, simulated, private', () => {
  it('claims are listed as stated; seeded risk flags are not even that', async () => {
    tx(); ship();
    const r = await returnFacts({ ...RET, emptyBox: true, serialReturner: false, claims: { fundsWithdrawn: true, wardrobing: false }, wardrobing: 'yes', riskFlags: { serialReturner: true } }, deps(db));
    expect(r.stated).toEqual([{ code: 'reason', value: 'not_received' }, { code: 'purchaseAmount', value: 999 }, { code: 'refundAmount', value: 50 }, { code: 'emptyBox', value: true }, { code: 'fundsWithdrawn', value: true }]);
    const plain = await returnFacts(RET, deps(db));
    expect(r.facts).toEqual(plain.facts);
  });
  it('a simulated row says so', async () => {
    tx({ simulated: true }); ship();
    const f = await facts();
    expect(f.approved_amount).toMatchObject({ simulated: true });
    expect(f.approved_amount.text).toMatch(/simulated/);
    expect(f.delivered.simulated).toBe(false);
    db.sqlite.exec('DELETE FROM transactions'); tx();
    expect((await facts()).claim_agrees_with_record.simulated).toBe(false);
    expect((await facts({ simulated: true })).claim_agrees_with_record.simulated).toBe(true);
    for (const code of ['returned_after_delivery', 'claim_agrees_with_record', 'other_refund_on_order']) expect(f[code].simulated, code).toBe(true);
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
