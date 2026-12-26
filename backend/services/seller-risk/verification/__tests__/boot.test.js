// seller verification Task 3: the parts put together from the environment, and nothing at all while everything is off.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { honestAssessmentView } from '../../view.js';
import { bindingOf } from '../binding.js';
import { createGatewayPart, createVerificationRuntime } from '../boot.js';
import { sellerDb } from './helpers/seller-db.js';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const KEY = 'ab'.repeat(32), STRIPE = 'sk_live_invented0001';
const ON = Object.freeze({ PAYMENTS_HASH_KEY: KEY, SELLER_VERIFY_IDENTITY: 'stripe', SELLER_VERIFY_STRIPE_KEY: STRIPE, SELLER_VERIFY_STRIPE_WEBHOOK_SECRET: 'whsec_invented0001', SELLER_VERIFY_LIVE: 'true' });
const SELLER = { name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', country: 'US' };
const session = (over) => ({ id: 'vs_invented0001', livemode: true, url: 'https://verify.stripe.com/start/invented', ...over });
let warn;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); warn.mockClear(); });
afterEach(() => vi.restoreAllMocks());

/** The provider: gives a session, then says it is verified. */
const stripe = (answer = { status: 'verified', verified_outputs: { first_name: 'Ann', last_name: 'Invented' } }) => vi.fn(async (_url, { method, body }) => new Response(JSON.stringify(
  method === 'POST' ? session({ client_reference_id: new URLSearchParams(body).get('client_reference_id') }) : session(answer))));
function setup({ env = ON, fetch = stripe(), db: options } = {}) {
  const t = sellerDb(options);
  t.put('SLR-1', SELLER);
  return { ...t, fetch, ...createVerificationRuntime({ env, getDb: () => t.db, fetch, now: () => NOW, isPostgres: () => true }) };
}
const identity = { sellerId: 'SLR-1', check: 'identity' };

describe('while everything is off', () => {
  it.each([[{}], [{ PAYMENTS_HASH_KEY: KEY }], [{ SELLER_VERIFY_IDENTITY: 'stripe' }], [{ ...ON, SELLER_VERIFY_LIVE: '' }], [{ SELLER_VERIFY_BANK: 'other', SELLER_VERIFY_LIVE: 'true' }]])('%#: nothing is created, read or logged', async (env) => {
    const getDb = vi.fn(), fetch = vi.fn(), part = createGatewayPart({ env, getDb, fetch });
    expect([part.isOn(), part.service(), part.forAssessment({ sellerId: 'SLR-1' })]).toEqual([false, null, {}]);
    expect([getDb.mock.calls, fetch.mock.calls, warn.mock.calls]).toEqual([[], [], []]);
  });
});

describe('switched on', () => {
  it('is made once and lazily; the parts of a new assessment carry the results and the key', async () => {
    const t = sellerDb(), getDb = vi.fn(() => t.db);
    const part = createGatewayPart({ env: ON, getDb, fetch: vi.fn(), isPostgres: () => true });
    expect(part.isOn()).toBe(true);
    expect(part.service()).toBe(part.service());
    expect(getDb).not.toHaveBeenCalled();
    const { verified, hashKey } = part.forAssessment({ ...SELLER, sellerId: 'SLR-1' });
    expect(hashKey).toBe(KEY);
    expect((await verified).results.map(r => r.reason)).toEqual(['not_run', 'not_run']);
  });
  it('a missing migration, key or database is a code and no crash', async () => {
    const unmigrated = setup({ db: { migrated: false } });
    expect(await unmigrated.service.start(identity)).toEqual({ status: 'refused', reason: 'migration_035_missing' });
    const { PAYMENTS_HASH_KEY: _k, ...keyless } = ON;
    for (const [env, reason] of [[keyless, 'hash_key_missing'], [{ ...ON, PAYMENTS_HASH_KEY: 'short' }, 'hash_key_invalid']]) {
      const s = setup({ env });
      expect(s.keyReason).toBe(reason);
      expect(await s.service.handleWebhook({ provider: 'stripe', headers: {}, rawBody: Buffer.alloc(0) })).toEqual({ http: 404, code: 'off' });
      expect((await s.service.start(identity)).status).toBe('refused');
    }
    const none = createVerificationRuntime({ env: ON, getDb: () => null, fetch: vi.fn(), isPostgres: () => true });
    expect((await none.service.start(identity)).reason).toBe('seller_unreadable');
  });
  it('an answer goes from the provider through the table into the assessment', async () => {
    const s = setup();
    s.put('SLR-1', { ...SELLER, honestAssessment: { version: 'seller-honest-v1', at: '2026-12-25T12:00:00.000Z', claims: { isCompany: true }, checks: [], duplicates: {} } });
    expect((await s.service.start(identity)).status).toBe('started');
    expect(await s.service.refresh()).toMatchObject({ answered: 1, untold: 0 });
    expect(s.sellers.get('SLR-1').honestAssessment.checks).toMatchObject([{ check: 'identity', outcome: 'confirmed', source: 'stripe-identity' }]);
    expect(s.rows()[0].told_at).not.toBeNull();
    expect(JSON.stringify([...s.sellers.get('SLR-1').honestAssessment.checks, s.rows()])).not.toMatch(/Ann|P94837201|sk_live/);
  });
  it('a renewal that failed is done by the next refresh', async () => {
    const s = setup();
    s.put('SLR-1', { ...SELLER, honestAssessment: { version: 'seller-honest-v1', at: '2026-12-25T12:00:00.000Z', claims: { isCompany: true }, checks: [], duplicates: {} } });
    await s.service.start(identity);
    let isDown = true;
    s.hooks.onRenew = () => { if (isDown) throw Object.assign(new Error('Ann Invented'), { code: '57P01' }); };
    await s.service.refresh();
    expect(s.rows()[0]).toMatchObject({ state: 'finished', told_at: null });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Ann/);
    isDown = false;
    expect(await s.service.refresh()).toMatchObject({ told: 1, untold: 0 });
    expect(s.sellers.get('SLR-1').honestAssessment.renewedAt).toBeDefined();
  });
  it('when the seller is deleted meanwhile, the answer counts as told', async () => {
    const s = setup();
    await s.service.start(identity);
    s.sellers.delete('SLR-1');
    expect(await s.service.refresh()).toMatchObject({ answered: 1 });
    expect(s.rows()[0].told_at).not.toBeNull();
  });
});

describe('a stored answer reaches the assessment', () => {
  const HONEST = { version: 'seller-honest-v1', at: '2026-12-25T12:00:00.000Z', claims: { isCompany: true }, checks: [], duplicates: { status: 'done', count: 0, more: false, sellers: [] } };
  const BANK = { SELLER_VERIFY_BANK: 'plaid', SELLER_VERIFY_PLAID_CLIENT_ID: 'invented', SELLER_VERIFY_PLAID_SECRET: 'invented', SELLER_VERIFY_PLAID_ENV: 'production', SELLER_VERIFY_PLAID_WEBHOOK_URL: 'https://shop.invented.example/hook' };
  const WITH_ACCOUNT = { ...SELLER, routingNumber: '110000000', accountNumber: '1111222233', honestAssessment: HONEST };
  const result = (check, outcome) => ({ check, outcome, reason: outcome === 'confirmed' ? 'verified' : 'mismatch', basis: 'provider', source: check === 'bank' ? 'plaid' : 'stripe-identity', simulated: false, checkedAt: '2026-12-26T12:00:00.000Z', facts: outcome === 'confirmed' ? { ownershipMatch: true } : {} });
  const honestOf = (s) => s.sellers.get('SLR-1').honestAssessment;
  const outcomes = (s) => honestOf(s).checks.map(c => `${c.check}/${c.outcome}`);
  /** A finished request under the key, as the store keeps it. */
  async function put(s, { check, outcome, key = KEY, minute, told = null, raw, about = WITH_ACCOUNT }) {
    const id = `11111111-2222-4333-8444-0000000000${minute}`, at = (m) => `2026-12-26T11:${m}:00.000Z`;
    await s.store.reserve({ id, sellerId: 'SLR-1', check, provider: check === 'bank' ? 'plaid' : 'stripe', at: at(minute), endsAt: at(59), bound: bindingOf({ ...about, sellerId: 'SLR-1' }, check, key), live: true, dailyLimit: 20 });
    await s.store.setStarted(id, { ref: `ref${minute}`, box: null, expiresAt: at(59) });
    await s.store.claim(id, { claimId: 'c', at: at(minute), until: at(59), state: 'open' });
    await s.store.saveAnswer(id, 'c', { at: at(minute), result: raw ?? result(check, outcome), live: true });
    if (told) await s.store.setTold(id, told);
  }
  const start = () => { const s = setup({ env: { ...ON, ...BANK } }); s.put('SLR-1', WITH_ACCOUNT); return s; };

  it.each(['confirmed', 'contradicted'])('a bank answer (%s) counts although an older identity answer was made with another key', async (outcome) => {
    const s = start();
    await put(s, { check: 'identity', outcome: 'contradicted', key: 'cd'.repeat(32), minute: 10, told: '2026-12-26T11:11:00.000Z' });
    await put(s, { check: 'bank', outcome, minute: 20 });
    expect(await s.service.refresh()).toMatchObject({ told: 1, untold: 0 });
    expect(outcomes(s)).toEqual([`bank/${outcome}`]);
    expect(honestOf(s).verificationSetAside).toEqual([{ check: 'identity', reason: 'other_key', finding: 'contradicted' }]);
    expect(honestOf(s).contradicted).toEqual(outcome === 'contradicted' ? [{ check: 'bank', reason: 'mismatch' }] : []);
    expect(await s.service.refresh()).toMatchObject({ told: 0, untold: 0, restored: 0, unrestored: 0 });
  });
  it('nor does a stored result that cannot be read stop the other one', async () => {
    const s = start();
    await put(s, { check: 'identity', raw: { outcome: 'confirmed', reason: 'invented' }, minute: 10 });
    await put(s, { check: 'bank', outcome: 'confirmed', minute: 20 });
    expect(await s.service.refresh()).toMatchObject({ told: 2, untold: 0 });
    expect(outcomes(s)).toEqual(['bank/confirmed']);
    expect(honestOf(s).verificationSetAside).toEqual([{ check: 'identity', reason: 'unreadable', finding: null }]);
  });
  it('a finding with this key that is newer than the one with the other key needs no word about it', async () => {
    const s = start();
    await put(s, { check: 'bank', outcome: 'contradicted', key: 'cd'.repeat(32), minute: 10 });
    await put(s, { check: 'bank', outcome: 'confirmed', minute: 20 });
    expect((await s.service.answersFor({ ...WITH_ACCOUNT, sellerId: 'SLR-1' })).setAside).toEqual([]);
    await put(s, { check: 'bank', outcome: 'contradicted', key: 'cd'.repeat(32), minute: 30 });
    expect((await s.service.answersFor({ ...WITH_ACCOUNT, sellerId: 'SLR-1' })).setAside).toEqual([{ check: 'bank', reason: 'other_key', finding: 'contradicted' }]);
  });
  describe('a contradiction about other details', () => {
    const DOT = { ...WITH_ACCOUNT, businessName: 'Invented Crates Ltd.' };
    const NAMED = [{ check: 'bank', reason: 'other_details', finding: 'contradicted' }];
    const asideOf = async (s, seller = DOT) => (await s.service.answersFor({ ...seller, sellerId: 'SLR-1' })).setAside;
    it('is not hidden by a full stop: the next answer names it, outside the decision', async () => {
      const s = start();
      // whole, so that the page can read it
      Object.assign(honestOf(s), { claims: { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true }, duplicates: { status: 'done', count: 0, more: false, sellers: [] } });
      await put(s, { check: 'bank', outcome: 'contradicted', minute: 10 });
      await s.service.refresh();
      s.put('SLR-1', { ...DOT, honestAssessment: honestOf(s) });
      await put(s, { check: 'identity', outcome: 'confirmed', minute: 20, about: DOT });
      expect(await s.service.refresh()).toMatchObject({ told: 1 });
      expect(outcomes(s)).toEqual(['identity/confirmed']);
      expect(honestOf(s)).toMatchObject({ contradicted: [], verificationSetAside: NAMED });
      const { honest } = honestAssessmentView(s.sellers.get('SLR-1'), { key: KEY });
      expect(honest.verificationSetAside).toEqual(NAMED);
      expect(honest.sentences.filter(t => /bank account check spoke against the seller, but it was about other details/.test(t))).toHaveLength(1);
    });
    it('a new sign-up names it too, and so does a refresh after one that could not', async () => {
      const s = start();
      await put(s, { check: 'bank', outcome: 'contradicted', minute: 10, told: '2026-12-26T11:11:00.000Z' });
      const part = createGatewayPart({ env: ON, getDb: () => s.db, fetch: vi.fn(), isPostgres: () => true });
      expect((await part.forAssessment({ ...DOT, sellerId: 'SLR-1' }).verified).setAside).toEqual(NAMED);
      s.put('SLR-1', DOT);
      expect(await s.service.refresh()).toMatchObject({ restored: 1 });
      expect(honestOf(s).verificationSetAside).toEqual(NAMED);
      expect(await s.service.refresh()).toMatchObject({ restored: 0, unrestored: 0 });
    });
    it('not when a newer finding is about the present details, or a newer one about the same old details confirmed them', async () => {
      const s = start();
      await put(s, { check: 'bank', outcome: 'contradicted', minute: 10 });
      expect(await asideOf(s, WITH_ACCOUNT)).toEqual([]);
      expect(await asideOf(s)).toEqual(NAMED);
      await put(s, { check: 'bank', outcome: 'contradicted', minute: 20, about: DOT });
      expect(await asideOf(s)).toEqual([]);
      // back at the old spelling the older one counts again, and the newer one is named
      expect(await asideOf(s, WITH_ACCOUNT)).toEqual(NAMED);
      await put(s, { check: 'bank', outcome: 'confirmed', minute: 30, about: DOT });
      expect(await asideOf(s, WITH_ACCOUNT)).toEqual([]);
      expect(await asideOf(s, { ...DOT, accountNumber: '9999888877' })).toEqual(NAMED);   // the one of minute 10
    });
    it('a confirmation of other details needs no word, and a simulated seller has none', async () => {
      const s = start();
      await put(s, { check: 'bank', outcome: 'confirmed', minute: 10 });
      expect(await asideOf(s)).toEqual([]);
      await put(s, { check: 'bank', outcome: 'contradicted', minute: 20 });
      expect(await asideOf(s, { ...DOT, simulated: true })).toEqual([]);
    });
  });
  it('could not be read now is an error, not an answer', async () => {
    const s = start();
    await put(s, { check: 'bank', outcome: 'confirmed', minute: 20 });
    s.state.down = true;
    await expect(s.service.answersFor({ ...WITH_ACCOUNT, sellerId: 'SLR-1' })).rejects.toMatchObject({ code: 'query_failed' });
    const { PAYMENTS_HASH_KEY: _k, ...keyless } = ON;
    await expect(setup({ env: keyless }).service.answersFor(WITH_ACCOUNT)).rejects.toMatchObject({ code: 'hash_key_missing' });
    const part = createGatewayPart({ env: { ...ON }, getDb: () => s.db, fetch: vi.fn(), isPostgres: () => true });
    expect(await part.forAssessment({ ...WITH_ACCOUNT, sellerId: 'SLR-1' }).verified).toBeUndefined();
  });
  it('one that was told and overwritten is put in again by a refresh, once', async () => {
    const s = start();
    await put(s, { check: 'bank', outcome: 'contradicted', minute: 20 });
    await s.service.refresh();
    expect(outcomes(s)).toEqual(['bank/contradicted']);
    s.put('SLR-1', WITH_ACCOUNT);   // the whole row, as it was before
    expect(await s.service.refresh()).toMatchObject({ told: 0, restored: 1, unrestored: 0 });
    expect(outcomes(s)).toEqual(['bank/contradicted']);
    const written = s.renewals.length;
    expect(await s.service.refresh()).toMatchObject({ restored: 0, unrestored: 0 });
    expect(s.renewals.length).toBe(written);
  });
  it('nothing is written for an answer that does not count any more', async () => {
    const s = start();
    await put(s, { check: 'bank', outcome: 'confirmed', minute: 20, told: '2026-12-26T11:21:00.000Z' });
    s.put('SLR-1', { ...WITH_ACCOUNT, accountNumber: '9999888877' });
    expect(await s.service.refresh()).toMatchObject({ restored: 0, unrestored: 0 });
    expect(s.renewals).toEqual([]);
    expect(honestOf(s)).toEqual(HONEST);
  });
  it('a failure is counted and tried again by the next one', async () => {
    const s = start();
    await put(s, { check: 'bank', outcome: 'confirmed', minute: 20, told: '2026-12-26T11:21:00.000Z' });
    s.hooks.sellersDown = true;
    expect(await s.service.refresh()).toMatchObject({ restored: 0, unrestored: 1 });
    s.hooks.sellersDown = false;
    expect(await s.service.refresh()).toMatchObject({ restored: 1, unrestored: 0 });
  });
});

describe('reading the seller of a request', () => {
  it('a failure of the database keeps the request and its paid answer; only a seller who is gone ends it', async () => {
    const s = setup();
    await s.service.start(identity);
    const asked = s.fetch.mock.calls.length;
    s.hooks.sellersDown = true;
    expect(await s.service.refresh()).toMatchObject({ retry: 1, answered: 0 });
    expect(s.rows()[0]).toMatchObject({ state: 'open', result: null });
    expect(s.fetch.mock.calls.length).toBe(asked);
    s.hooks.sellersDown = false;
    expect(await s.service.refresh()).toMatchObject({ answered: 1 });
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ outcome: 'confirmed' });
  });
  it('a database that is not Postgres, whose reads swallow errors, is a failure too', async () => {
    const t = sellerDb();
    t.db.getById = async () => null;
    const { service } = createVerificationRuntime({ env: ON, getDb: () => t.db, fetch: vi.fn(), now: () => NOW, isPostgres: () => false });
    expect((await service.start(identity)).reason).toBe('seller_unreadable');
  });
  it('a row without data is no missing seller', async () => {
    const s = setup();
    await s.service.start(identity);
    s.db.getById = async () => ({ seller_id: 'SLR-1', data: null });
    expect(await s.service.refresh()).toMatchObject({ retry: 1 });
    expect(s.rows()[0].state).toBe('open');
  });
});
