import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buyerFacts, BUYER_FACT_CODES } from '../index.js';
import { fakeDb, deps, by, day } from './helpers/fake-db.js';

let db, n;
const tx = (over = {}) => { const d = { transactionId: `T${n++}`, buyerId: 'B1', sellerId: 'S1', amount: 10, currency: 'USD', type: 'SALE', decision: 'APPROVED', timestamp: day(-30), ...over }; db.put('transactions', d.transactionId, d); return d.transactionId; };
const ret = (over = {}) => { const id = `R${n++}`; db.put('returns', id, { returnId: id, buyerId: 'B1', sellerId: 'S1', reason: 'WRONG_SIZE', status: 'REQUESTED', refundAmount: 4, createdAt: day(-5), ...over }); };
const checkout = (over = {}) => { const id = `C${n++}`; db.put('pay_checkouts', id, { checkoutId: id, buyerId: 'B1', amount: 10, currency: 'USD', ts: day(-9), accountCreatedAt: day(-400), simulated: true, ...over }); return id; };
const dispute = (checkoutId, over = {}) => { const id = `D${n++}`; db.put('pay_disputes', id, { disputeId: id, checkoutId, reasonCategory: 'fraud', state: 'won', outcome: { state: 'won', decidedBy: 'simulated_issuer' }, openedAt: day(-8), refused: null, simulated: true, ...over }); };
const loss = (checkoutId, over = {}) => { const id = `L${n++}`; db.put('pay_losses', id, { lossId: id, checkoutId, source: 'chargeback_lost', attribution: { reasonCategory: 'fraud', carrier: 'merchant' }, amountUsd: 10.1, posting: { status: 'posted' }, ts: day(-3), simulated: true, ...over }); };
const facts = async (who = {}, d = {}) => by(await buyerFacts({ buyerId: 'B1', sellerId: 'S1', ...who }, deps(db, d)));
beforeEach(() => { db = fakeDb(); n = 1; });
afterEach(() => { db.release(); });

describe('buyerFacts: orders', () => {
  it('has every fact once, in a fixed order', async () => {
    expect(Object.keys(await facts())).toEqual(BUYER_FACT_CODES);
  });
  it('nobody knows the buyer: all unknown, none reads as "none found"', async () => {
    for (const f of Object.values(await facts())) expect(f).toMatchObject({ answer: 'unknown', reason: expect.stringMatching(/^(no_record|no_purchases)$/), rows: 0, since: null, cutOff: false });
    expect((await facts()).known_since.reason).toBe('no_record');
    expect((await facts()).account_created.reason).toBe('no_record');
  });
  it.each([undefined, null, '', 'undefined', 'unknown', {}, ['B1']])('buyer id %j: unknown and nothing is asked', async (buyerId) => {
    tx({ buyerId: 'undefined' });
    for (const f of Object.values(await facts({ buyerId }))) expect(f).toMatchObject({ answer: 'unknown', reason: 'buyer_not_given' });
    expect(db.calls).toEqual([]);
  });
  it('known since, orders and amounts per currency', async () => {
    tx({ timestamp: day(-100) }); tx({ currency: 'EUR', amount: 5 }); tx({ amount: 0.1 }); tx({ amount: 0.2 }); tx({ decision: 'BLOCKED' }); tx({ decision: 'REVIEW' }); tx({ type: 'REFUND' }); tx({ currency: undefined }); tx({ buyerId: 'B2' });
    const f = await facts();
    expect(f.known_since).toMatchObject({ answer: 'yes', value: { at: day(-100), days: 100 }, rows: 8, since: day(-100), source: 'transactions' });
    expect(f.orders).toMatchObject({ answer: 'yes', rows: 7, value: { orders: 5, refused: 1, undecided: 1, amounts: { USD: 10.3, EUR: 5 }, withoutAmount: 1 } });
  });
  it('unreadable dates are counted, not guessed', async () => {
    tx({ timestamp: 'x' });
    expect((await facts()).known_since).toMatchObject({ answer: 'unknown', reason: 'date_unreadable', undated: 1 });
    tx({ timestamp: undefined, createdAt: day(-3) });
    expect((await facts()).known_since).toMatchObject({ answer: 'yes', undated: 1, value: { days: 3 } });
  });
  it.each(['1970-01-01T00:00:00.000Z', '1999-12-31T00:00:00.000Z'])('%s is an empty date, not a customer of that time', async (timestamp) => {
    tx({ timestamp });
    expect((await facts()).known_since).toMatchObject({ answer: 'unknown', reason: 'date_unreadable' });
  });
  it('transactions without a purchase among them: there is a record, but no order', async () => {
    tx({ type: 'PAYOUT' });
    expect((await facts()).orders).toMatchObject({ answer: 'unknown', reason: 'no_purchases' });
    expect((await facts()).orders_with_seller).toMatchObject({ answer: 'unknown', reason: 'no_purchases' });
  });
  it('disputed and charged back orders are a fact of their own and no approved orders', async () => {
    tx(); tx({ status: 'DISPUTED' }); tx({ chargedBack: true });
    const [byNumber, byOriginal, refunded] = [tx({ orderId: 'O5' }), tx(), tx()];
    tx({ type: 'CHARGEBACK', orderId: 'O5' }); tx({ type: 'CHARGEBACK', originalTransactionId: byOriginal }); tx({ type: 'CHARGEBACK' }); tx({ type: 'REFUND', originalTransactionId: refunded }); tx({ type: 'REFUND' });
    ret({ transactionId: byNumber });
    const f = await facts();
    expect(f.orders).toMatchObject({ answer: 'yes', value: { orders: 2, contested: 4, refused: 0, undecided: 0, amounts: { USD: 20 } } });
    expect(f.orders_contested).toMatchObject({ answer: 'yes', source: 'transactions', value: { disputed: 1, chargedBack: 3, refunded: 1, withoutKnownOrder: 2 } });
    expect(f.orders_contested.text).toMatch(/no proof against the buyer/);
    expect(f.return_rate.value).toMatchObject({ orders: 6, returnedOrders: 1 });   // they were orders all the same
    expect(f.returns.value.orders).toBe(6);
  });
  it('only contested orders: not "no order" and not "yes"', async () => {
    tx({ disputed: true });
    const f = await facts();
    for (const code of ['orders', 'orders_with_seller']) expect(f[code]).toMatchObject({ answer: 'unknown', reason: 'all_contested' });
    expect(f.returns.answer).toBe('no');
  });
  it('orders without a dispute: no; without orders or with a cut-off list: unknown', async () => {
    expect((await facts()).orders_contested).toMatchObject({ answer: 'unknown', reason: 'no_record' });
    tx({ decision: 'BLOCKED' });
    expect((await facts()).orders_contested).toMatchObject({ answer: 'unknown', reason: 'no_purchases' });
    tx();
    expect((await facts()).orders_contested).toMatchObject({ answer: 'no', value: { withoutKnownOrder: 0 } });
    tx({ type: 'CHARGEBACK' });
    expect((await facts()).orders_contested).toMatchObject({ answer: 'unknown', reason: 'contested_order_unknown', value: { withoutKnownOrder: 1 } });
  });
  it('a chargeback under the number of a refused attempt is not hidden', async () => {
    tx(); tx({ decision: 'BLOCKED', orderId: 'O1' }); tx({ type: 'CHARGEBACK', orderId: 'O1' });
    expect((await facts()).orders_contested).toMatchObject({ answer: 'unknown', reason: 'contested_order_unknown', value: { withoutKnownOrder: 1 } });
  });
  it('refused purchases only: no order; undecided ones: unknown', async () => {
    tx({ decision: 'BLOCKED' });
    expect((await facts()).orders.answer).toBe('no');
    tx({ decision: 'REVIEW' });
    expect((await facts()).orders).toMatchObject({ answer: 'unknown', reason: 'not_decided' });
  });
  it('a cut-off list without an approved purchase: unknown because of the cut', async () => {
    for (let i = 0; i < 501; i++) tx({ decision: 'REVIEW' });
    expect((await facts()).orders).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
  });
  it('a cut-off list with a chargeback of no known order: unavailable, because the order may be in the rest', async () => {
    for (let i = 0; i < 501; i++) tx({ type: 'CHARGEBACK' });
    expect((await facts()).orders_contested).toMatchObject({ answer: 'unavailable', reason: 'cut_off' });
  });
  it('a list that was read to its end has no remark about more rows', async () => {
    tx();
    for (const f of Object.values(await facts())) expect(f.text).not.toMatch(/Only the newest/);
  });
  it('a cut-off list without any purchase', async () => {
    for (let i = 0; i < 501; i++) tx({ type: 'PAYOUT' });
    expect((await facts()).orders).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
  });
  it('orders with this seller', async () => {
    tx(); tx({ sellerId: 'S2' });
    expect((await facts()).orders_with_seller).toMatchObject({ answer: 'yes', value: { orders: 1 } });
    expect((await facts({ sellerId: 'S3' })).orders_with_seller.answer).toBe('no');
    expect((await facts({ sellerId: 's1' })).orders_with_seller).toMatchObject({ answer: 'unknown', reason: 'differs_in_case' });
    expect((await facts({ sellerId: undefined })).orders_with_seller).toMatchObject({ answer: 'unknown', reason: 'seller_not_given' });
  });
  it('a cut-off list says so and never answers "no"', async () => {
    for (let i = 0; i < 505; i++) tx({ sellerId: 'S2' });
    const f = await facts();
    expect(f.orders).toMatchObject({ answer: 'yes', cutOff: true, rows: 500, value: { orders: 500 } });
    expect(f.orders.text).toMatch(/newest/);
    expect(f.orders_contested).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
    expect(f.orders_with_seller).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
    expect(f.return_rate).toMatchObject({ answer: 'unavailable', reason: 'cut_off' });
  });
});

describe('buyerFacts: returns and refunds', () => {
  it('returns by reason with the orders beside them; not received is apart', async () => {
    const [a, b] = [tx(), tx()]; tx(); tx();
    ret({ transactionId: a }); ret({ transactionId: a, reason: 'DAMAGED' }); ret({ transactionId: b, reason: 'NOT_RECEIVED' });
    const f = await facts();
    expect(f.returns).toMatchObject({ answer: 'yes', source: 'returns', rows: 3, cutOff: false, value: { returns: 3, byReason: { wrong_size: 1, damaged: 1, not_received: 1 }, orders: 4 } });
    expect(f.return_rate).toMatchObject({ answer: 'yes', value: { orders: 4, returnedOrders: 1, rate: 0.25, notReceivedOrders: 1, notReceivedRate: 0.25, unclearReasonOrders: 0, returnsWithoutKnownOrder: 0 } });
    expect(f.returns.text).toMatch(/who filed them is not checked/);
    expect(f.returns.text).toMatch(/seller/);
  });
  it('no return beside known orders: no; without orders: unknown', async () => {
    expect((await facts()).returns.answer).toBe('unknown');
    tx();
    const f = await facts();
    expect(f.returns.answer).toBe('no');
    expect(f.refunds.answer).toBe('no');
    expect(f.return_rate).toMatchObject({ answer: 'yes', value: { rate: 0 } });
  });
  it('without purchases there is no rate', async () => {
    ret();
    const f = await facts();
    expect(f.returns).toMatchObject({ answer: 'yes', value: { returns: 1, orders: 0 } });
    expect(f.return_rate).toMatchObject({ answer: 'unknown', reason: 'no_purchases', value: null });
  });
  it('returns of orders that are not on record are counted beside the rate: anybody could file them', async () => {
    const a = tx(); tx(); ret({ orderId: 'O9' }); ret({ transactionId: a }); ret({ transactionId: 'T999', orderId: a });
    const f = (await facts()).return_rate;
    expect(f).toMatchObject({ answer: 'yes', value: { returnedOrders: 1, rate: 0.5, returnsWithoutKnownOrder: 2 } });
    expect(f.text).toMatch(/not checked/);
  });
  it('"no" speaks only of transactions that name this buyer, and says what was not searched', async () => {
    tx();
    const f = await facts();
    expect(f.orders_contested.text).toMatch(/^No transaction that names this buyer shows/);
    for (const code of ['orders_contested', 'returns', 'refunds']) { expect(f[code].answer).toBe('no'); expect(f[code].text).toMatch(/were not searched/); }
  });
  it('the buyer id with an outer space is the same buyer', async () => {
    tx({ decision: 'BLOCKED' }); tx({ buyerId: 'B1 ' }); ret({ buyerId: ' B1', status: 'REFUNDED' });
    const f = await facts();
    expect(f.orders).toMatchObject({ answer: 'yes', value: { orders: 1, refused: 1 } });
    expect(f.refunds.answer).toBe('yes');
  });
  it('rows under the id in small letters: every "no" is unknown, a "yes" says so', async () => {
    tx(); const c = checkout();
    const codes = ['orders_contested', 'orders_with_seller', 'returns', 'refunds', 'disputes', 'losses'];
    for (const code of codes) expect((await facts({ sellerId: 'S9' }))[code].answer, code).toBe('no');
    tx({ buyerId: 'b1', disputed: true }); ret({ buyerId: 'b1' }); checkout({ buyerId: 'b1' });
    const f = await facts({ sellerId: 'S9' });
    for (const code of codes) expect(f[code], code).toMatchObject({ answer: 'unknown', reason: 'differs_in_case' });
    expect(f.orders).toMatchObject({ answer: 'yes', value: { orders: 1 } });
    expect(f.orders.text).toMatch(/other capital letters/);
    dispute(c); ret({ status: 'REFUNDED' });
    for (const code of ['disputes', 'returns', 'refunds', 'return_rate']) { const x = (await facts())[code]; expect(x.answer).toBe('yes'); expect(x.text, code).toMatch(/other capital letters/); }
  });
  it('everything on record is under the id in small letters: it is not said that there is no record', async () => {
    tx({ buyerId: 'b1' }); ret({ buyerId: 'b1' }); checkout({ buyerId: 'b1' });
    for (const f of Object.values(await facts())) expect(f, f.code).toMatchObject({ answer: 'unknown', reason: 'differs_in_case' });
  });
  it('orders under the other spelling only, returns under this one', async () => {
    tx({ buyerId: 'b1' }); ret();
    expect((await facts()).return_rate.reason).toBe('differs_in_case');
  });
  it('a refused purchase under this id and an order under the other', async () => {
    tx({ decision: 'BLOCKED' }); tx({ buyerId: 'b1' });
    for (const code of ['orders', 'orders_contested', 'returns', 'return_rate']) expect((await facts())[code].reason, code).toBe('differs_in_case');
  });
  it('many rows under another spelling take no place from those under this one', async () => {
    tx(); for (let i = 0; i < 505; i++) tx({ buyerId: 'b1' });
    expect((await facts()).orders).toMatchObject({ answer: 'yes', cutOff: false, value: { orders: 1 } });
  });
  it('no returns, and the orders cannot be read', async () => {
    db.broken.set('transactions', 'fail');
    expect((await facts()).returns).toMatchObject({ answer: 'unavailable', source: 'transactions' });
  });
  it('the texts on disputes say that the buyer may simply be right', async () => {
    tx({ disputed: true }); dispute(checkout());
    const f = await facts();
    for (const code of ['orders_contested', 'disputes']) expect(f[code].text).toMatch(/buyer may simply be right/);
  });
  it('more disputes and losses than are read: no "no"', async () => {
    const c = checkout();
    for (let i = 0; i < 1001; i++) { dispute(c, { refused: 'late' }); loss(c, { posting: { status: 'draft' } }); }
    const f = await facts();
    for (const code of ['disputes', 'losses']) expect(f[code]).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
  });
  it('a return that names the order number of a transaction', async () => {
    tx({ orderId: 'O1' }); tx({ orderId: 'O2' }); tx({ orderId: 'O2' }); ret({ orderId: 'O1' }); ret({ orderId: 'O2' });
    expect((await facts()).return_rate.value).toMatchObject({ orders: 3, returnedOrders: 1, returnsWithoutKnownOrder: 1 });
  });
  it('a refused attempt under the number of a charged back order stays refused', async () => {
    tx({ orderId: 'O1', decision: 'BLOCKED' }); tx({ orderId: 'O1', chargedBack: true });
    expect((await facts()).orders.value).toMatchObject({ orders: 0, contested: 1, refused: 1, undecided: 0 });
  });
  it('a reason that is missing or not known counts apart', async () => {
    const [a, b] = [tx(), tx()]; ret({ transactionId: a, reason: undefined }); ret({ transactionId: b, reason: 'because' });
    expect((await facts()).return_rate.value).toMatchObject({ returnedOrders: 0, rate: 0, notReceivedOrders: 0, unclearReasonOrders: 2 });
    expect((await facts()).returns.value.byReason).toEqual({ none: 1, other: 1 });
  });
  it('more returns than are read: said; no refund among them is unknown, and there is no rate', async () => {
    tx(); for (let i = 0; i < 501; i++) ret();
    const f = await facts();
    expect(f.returns).toMatchObject({ answer: 'yes', cutOff: true, value: { returns: 500 } });
    expect(f.refunds).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
    expect(f.return_rate).toMatchObject({ answer: 'unavailable', reason: 'cut_off', source: 'returns', cutOff: true });
    ret({ status: 'REFUNDED' });
    expect((await facts()).refunds).toMatchObject({ answer: 'yes', cutOff: true });
  });
  it('"no" that rests on simulated orders says so', async () => {
    tx({ simulated: true });
    const f = await facts();
    for (const code of ['returns', 'refunds']) expect(f[code]).toMatchObject({ answer: 'no', simulated: true });
  });
  it('only refused orders: "no return" would say nothing', async () => {
    tx({ decision: 'BLOCKED' });
    expect((await facts()).returns).toMatchObject({ answer: 'unknown', reason: 'no_purchases' });
  });
  it('refunds: only the status refunded; the currency comes from the order', async () => {
    const [a, b] = [tx(), tx({ currency: 'EUR' })];
    ret({ status: 'REFUNDED', transactionId: a }); ret({ status: 'REFUNDED', orderId: b }); ret({ status: 'REFUNDED' }); ret({ status: 'APPROVED' });
    expect((await facts()).refunds).toMatchObject({ answer: 'yes', rows: 3, cutOff: false, value: { refunds: 3, requested: { USD: 4, EUR: 4 }, withoutAmount: 1, orders: 2 } });
  });
  it('returns without a refund: no, also when no order is known', async () => {
    ret({ status: 'REJECTED' });
    expect((await facts()).refunds).toMatchObject({ answer: 'no', rows: 1 });
  });
  it('returns fail: unavailable beside known orders, not "no"', async () => {
    tx(); db.broken.set('returns', 'fail');
    const f = await facts();
    for (const code of ['returns', 'refunds', 'return_rate']) expect(f[code]).toMatchObject({ answer: 'unavailable', source: 'returns' });
    expect(f.orders.answer).toBe('yes');
  });
  it('transactions fail: returns are still counted, the orders beside them are missing', async () => {
    tx(); ret(); db.broken.set('transactions', 'fail');
    const f = await facts();
    expect(f.returns).toMatchObject({ answer: 'yes', value: { returns: 1, orders: null }, unread: 'transactions' });
    for (const code of ['known_since', 'orders', 'orders_contested', 'orders_with_seller', 'return_rate']) expect(f[code]).toMatchObject({ answer: 'unavailable', source: 'transactions' });
    db.sqlite.exec('DELETE FROM returns');
    expect((await facts()).returns).toMatchObject({ answer: 'unavailable', source: 'transactions' });
  });
});

describe('buyerFacts: payments (simulated)', () => {
  it('disputes by reason and outcome', async () => {
    const [a, b] = [checkout(), checkout()];
    dispute(a); dispute(a, { reasonCategory: 'not_received', state: 'submitted', outcome: null }); dispute(b, { state: 'lost', outcome: { state: 'lost', decidedBy: 'deadline_missed' } });
    dispute(b, { state: 'won', outcome: { decidedBy: 'deadline_missed' }, refused: { code: 'x' } }); dispute(checkout({ buyerId: 'B2' }));
    const f = (await facts()).disputes;
    expect(f).toMatchObject({ answer: 'yes', source: 'pay_disputes', rows: 3, simulated: true, value: { disputes: 3, checkouts: 2, byReason: { fraud: 2, not_received: 1 }, byOutcome: { won: 1, open: 1, lost: 1 }, lostWithoutAnswer: 1, notAccepted: 1 } });
    expect(f.text).toMatch(/simulated/);
    expect(f.text).toMatch(/no proof against the buyer/);
  });
  it('losses are on the orders of the buyer, not caused by them', async () => {
    const a = checkout(); loss(a); loss(a, { source: 'refund', attribution: null, amountUsd: 0.2 }); loss(a, { posting: { status: 'refused' } });
    const f = (await facts()).losses;
    expect(f).toMatchObject({ answer: 'yes', value: { losses: 2, amounts: { USD: 10.3 }, bySource: { chargeback_lost: 1, refund: 1 }, byReason: { fraud: 1, none: 1 }, notPosted: 1, checkouts: 1 } });
    expect(f.text).toMatch(/does not say who caused/);
  });
  it('words that Payments does not have are counted as other', async () => {
    const a = checkout(); dispute(a, { reasonCategory: 'Ann said so', state: 'paused' }); loss(a, { source: 'Ann', attribution: { reasonCategory: 'Ann' } });
    const f = await facts();
    expect(f.disputes.value).toMatchObject({ byReason: { other: 1 }, byOutcome: { other: 1 } });
    expect(f.losses.value).toMatchObject({ bySource: { other: 1 }, byReason: { other: 1 } });
  });
  it('only a dispute that Payments did not accept: not "no dispute"', async () => {
    dispute(checkout(), { refused: { code: 'x' } });
    expect((await facts()).disputes).toMatchObject({ answer: 'unknown', reason: 'only_not_accepted', value: { disputes: 0, notAccepted: 1 } });
  });
  it('only a loss that is not booked: not "no loss"', async () => {
    loss(checkout(), { posting: { status: 'pending' } });
    expect((await facts()).losses).toMatchObject({ answer: 'unknown', reason: 'not_posted', value: { losses: 0, notPosted: 1 } });
  });
  it('checkouts without disputes: no; no checkout: unknown', async () => {
    checkout();
    const f = await facts();
    expect(f.disputes).toMatchObject({ answer: 'no', simulated: true });
    expect(f.losses.answer).toBe('no');
    expect((await facts({ buyerId: 'B7' })).disputes).toMatchObject({ answer: 'unknown', reason: 'no_record' });
  });
  it('account created: agreeing records only', async () => {
    checkout();
    expect((await facts()).account_created).toMatchObject({ answer: 'yes', source: 'pay_checkouts', simulated: true, value: { at: day(-400), days: 400 } });
    checkout({ accountCreatedAt: day(-1) });   // after its own checkout
    expect((await facts()).account_created).toMatchObject({ answer: 'yes', value: { days: 400 } });
    checkout({ accountCreatedAt: day(-20) });
    expect((await facts()).account_created).toMatchObject({ answer: 'unknown', reason: 'records_disagree' });
  });
  it('a payments row without a mark counts as simulated; only a marked real one does not', async () => {
    checkout({ simulated: undefined });
    expect((await facts()).account_created.simulated).toBe(true);
    db.sqlite.exec('DELETE FROM pay_checkouts'); checkout({ simulated: false });
    expect((await facts()).account_created.simulated).toBe(false);
  });
  it.each(['fail', 'hang'])('pay_checkouts %s: only the facts of payments are unavailable', async (how) => {
    tx(); checkout(); db.broken.set('pay_checkouts', how);
    const f = await facts();
    for (const code of ['account_created', 'disputes', 'losses']) expect(f[code]).toMatchObject({ answer: 'unavailable', source: 'pay_checkouts' });
    expect(f.orders.answer).toBe('yes');
  });
  it('pay_losses fail: disputes stay', async () => {
    dispute(checkout()); db.broken.set('pay_losses', 'fail');
    const f = await facts();
    expect([f.disputes.answer, f.losses.answer]).toEqual(['yes', 'unavailable']);
  });
  it('more checkouts than are read: said, and never "no"', async () => {
    for (let i = 0; i < 205; i++) checkout();
    expect((await facts()).disputes).toMatchObject({ answer: 'unavailable', reason: 'cut_off', cutOff: true });
  });
  it('labels are never read', async () => {
    tx(); dispute(checkout());
    await facts();
    expect([...new Set(db.calls)].sort()).toEqual(['pay_checkouts', 'pay_disputes', 'pay_losses', 'returns', 'transactions']);
  });
});
