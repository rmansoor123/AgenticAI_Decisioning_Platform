// plan K3 Task 3 (R11, S3): the optional promo code of a signed agent checkout. It is part of the signed body, only its keyed
// hash is stored, and a checkout without one is answered and stored as before.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startKyaWorld } from './helpers/kya-world.js';

const CODE = 'prm_abcdefghijklmnop';
let n = 0;
const body = (mandateId, extra = {}) => ({ mandateId, checkoutRef: `chk_promo_${String(n++).padStart(4, '0')}`, amountCents: 30, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics', ...extra });

describe('promoCode on a signed agent checkout', () => {
  let w; let a; let m;
  beforeAll(async () => {
    w = await startKyaWorld();
    a = await w.onboard();
    m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });
  });
  afterAll(() => w.close());
  const checkout = (extra, id = m.mandateId) => w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: body(id, extra) });
  const rowOf = (r) => w.db.tables.get('kya_requests').get(r.requestId).data;

  it('is accepted, and the row holds its keyed hash', async () => {
    const r = await checkout({ promoCode: CODE });
    expect([r.status, r.codes]).toEqual([200, ['reservation_ok']]);
    expect(rowOf(r).promoKey).toBe(w.hasher.hash('promo', CODE));
  });
  it('one that names an unknown mandate, or is refused by it, keeps the hash too', async () => {
    const unknown = await checkout({ promoCode: CODE }, 'KMD-AAAAAAAAAAAAAAAA');
    const over = await checkout({ promoCode: CODE, amountCents: 501 });
    expect([unknown.codes, over.codes]).toEqual([['mandate_not_found'], ['over_per_purchase_cap']]);
    for (const r of [unknown, over]) expect(rowOf(r).promoKey).toBe(w.hasher.hash('promo', CODE));
  });
  it('is covered by the content digest: a changed code is refused', async () => {
    const s = w.sign('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: body(m.mandateId, { promoCode: CODE }) });
    const changed = Buffer.from(s.bytes.toString().replace(CODE, 'prm_ponmlkjihgfedcba'));
    const r = await w.resend({ ...s, bytes: changed });
    expect([r.verdict, r.codes]).toEqual(['invalid', ['content_digest_mismatch']]);
  });
  it.each([['short', 'prm_abc'], ['upper case', 'prm_ABCDEFGHIJKLMNOP'], ['a digit', 'prm_abcdefghijklmno1'], ['trailing newline', `${CODE}\n`], ['empty', ''], ['a number', 5], ['null', null], ['a list', [CODE]], ['an object', { code: CODE }]])('%s is body_invalid, reserves nothing and stores no hash', async (_name, promoCode) => {
    const before = (await w.stores.mandates.get(m.mandateId)).spentCents;
    const r = await checkout({ promoCode });
    expect([r.verdict, r.codes]).toEqual(['invalid', ['body_invalid']]);
    expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(before);
    expect(rowOf(r)).not.toHaveProperty('promoKey');
  });
  it('any other extra field is still refused, beside a good code too', async () => {
    expect((await checkout({ coupon: CODE })).codes).toEqual(['body_invalid']);
    expect((await checkout({ promoCode: CODE, coupon: CODE })).codes).toEqual(['body_invalid']);
  });
  it('without one the answer and the row are as before', async () => {
    const r = await checkout({});
    expect(r.codes).toEqual(['reservation_ok']);
    expect(rowOf(r)).not.toHaveProperty('promoKey');
  });
  it('the code is in no row, event, log line or answer', async () => {
    const good = await checkout({ promoCode: CODE });
    const bad = await checkout({ promoCode: `${CODE}x` });
    const { sent: _a, ...goodAnswer } = good; const { sent: _b, ...badAnswer } = bad;
    const rows = [...w.db.tables.values()].flatMap(t => [...t.values()]);
    const everywhere = JSON.stringify([rows, w.produced, w.logs, w.audits, goodAnswer, badAnswer]);
    expect(rows.length).toBeGreaterThan(5);
    expect(w.produced.filter(p => p.topic === 'kya.requests').length).toBeGreaterThan(5);
    expect(everywhere).not.toContain('prm_');
    expect(JSON.stringify(w.produced)).not.toMatch(/promo|kpm_/);
  });
});
