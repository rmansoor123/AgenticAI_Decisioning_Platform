// seller verification Task 4: what the seller page gets about outside checks: an explicit list of fields, and nothing of the rest of a row.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { against, answerOf, confirmed, CONFIG, doubtful, nothing, SELLER, STATES } from '../../__tests__/helpers/outside-world.js';
import { toCheckResult } from '../contract.js';
import { ach, AUTH, auth, flow, LINK, link, makePlaid, MATCH, match, plaidError, REF as PLAID_REF, STATED } from './helpers/plaid-harness.js';
import { makeStripe, READ, REF as STRIPE_REF, session, verified } from './helpers/stripe-harness.js';
import { createGatewayPart } from '../boot.js';
import { createVerificationStore } from '../store.js';
import { sellerDb } from './helpers/seller-db.js';

let warn;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());
const of = async (state) => (await answerOf(state)).verification;
const one = async (check, state) => (await of(state)).checks.find(c => c.check === check);
/** What the real adapters make of these replies of the providers. */
async function fromAdapter(check, table, stated) {
  const { adapter } = check === 'bank' ? makePlaid({ table: flow(table) }) : makeStripe({ table: { [READ]: table } });
  const said = await adapter.fetchResult(check === 'bank' ? PLAID_REF : STRIPE_REF, { ...STATED, ...stated });
  return toCheckResult(said, { check, source: adapter.name, checkedAt: '2026-12-25T07:00:00.000Z' });
}
const EMPTY = { asked: null, until: null, isOver: false, answered: null, isTest: false, answer: null, notCounted: null, counted: null, setAside: [] };

describe('verificationView', () => {
  it('has these fields only, in every state, and never a reference, hash, box, code or id', async () => {
    for (const [name, state] of Object.entries(STATES)) {
      const data = await answerOf(state);
      expect([name, JSON.stringify(data)]).toEqual([name, expect.not.stringMatching(/secret|slv_|11111111|link-|Ann|P94837201|1111222233|claimId|"bound"|"about"/)]);
      for (const c of data.verification?.checks ?? []) {
        expect(Object.keys(c)).toEqual(['check', 'provider', 'state', ...Object.keys(EMPTY)]);
        for (const said of [c.answer, c.counted]) if (said) expect(Object.keys(said)).toEqual(['outcome', 'reason', 'at', 'doubt']);
        for (const aside of c.setAside) expect(Object.keys(aside)).toEqual(['reason', 'finding']);
      }
    }
  });
  it('nothing at all when it is off and the seller was never asked, also when that cannot be read', async () => {
    for (const failing of [false, true]) expect(await answerOf({ config: CONFIG.off, failing })).not.toHaveProperty('verification');
  });
  it('off, but asked before: the old requests stay to be seen', async () => {
    expect(await of(STATES['off-with-old-answers'])).toMatchObject({ state: 'off', checks: [{ check: 'identity', provider: 'stripe', state: 'answered', notCounted: null }, { check: 'bank', state: 'not_set_up' }] });
  });
  it('never asked, and not set up; without the hash key no check can be started', async () => {
    expect(await of(STATES['one-not-set-up'])).toEqual({ state: 'on', checks: [{ check: 'identity', provider: 'stripe', state: 'never_asked', ...EMPTY }, { check: 'bank', provider: null, state: 'not_set_up', ...EMPTY }] });
    expect(await one('bank', STATES['key-is-missing'])).toMatchObject({ state: 'not_set_up' });
  });
  it('waiting, over and being started', async () => {
    expect(await one('identity', STATES['waiting-for-the-seller'])).toEqual({ check: 'identity', provider: 'stripe', state: 'waiting', ...EMPTY, asked: '2026-12-26T07:00:00.000Z', until: '2026-12-28T07:00:00.000Z' });
    expect(await one('identity', STATES['time-is-over'])).toMatchObject({ state: 'waiting', isOver: true });
    expect(await one('identity', STATES['waiting-with-test-keys'])).toMatchObject({ state: 'waiting', isTest: true });
    expect(await one('bank', STATES['being-started'])).toMatchObject({ state: 'starting', until: null, isOver: false });
  });
  it('an answer that counts, and one that found nothing', async () => {
    expect(await one('bank', STATES['both-against'])).toMatchObject({ state: 'answered', asked: '2026-12-25T06:00:00.000Z', answered: '2026-12-25T07:00:00.000Z', answer: { outcome: 'contradicted', reason: 'mismatch', at: '2026-12-25T07:00:00.000Z' }, notCounted: null, counted: null });
    for (const reason of ['not_answered', 'unavailable', 'not_run']) expect(await one('bank', { requests: [nothing('bank', 30, reason)] })).toMatchObject({ state: 'ended', answer: { outcome: 'unknown', reason }, notCounted: null });
    for (const reason of ['not_supported', 'not_provided']) expect((await one('bank', { requests: [nothing('bank', 30, reason)] })).state).toBe('answered');
    expect(await one('bank', STATES['test-answers'])).toMatchObject({ state: 'answered', isTest: true, answer: { outcome: 'unknown', reason: 'simulated_source' } });
  });
  it('an earlier finding that counts stands beside a newer request', async () => {
    expect((await of(STATES['earlier-finding-counts'])).checks).toMatchObject([
      { state: 'ended', counted: { outcome: 'contradicted', reason: 'mismatch', at: '2026-12-24T21:00:00.000Z' } }, { state: 'waiting', counted: { outcome: 'confirmed', reason: 'verified', at: '2026-12-24T21:00:00.000Z' } },
    ]);
    // the newest is about other details, the one before is about these
    expect(await one('bank', { ...STATES['details-changed-since'], requests: [confirmed('bank', 40), against('bank', 20)], now: {} })).toMatchObject({ answer: { outcome: 'contradicted' }, notCounted: null, counted: null });
  });
  it.each([
    ['details-changed-since', 'bank', 'other_details'], ['full-stop-after-a-contradiction', 'bank', 'other_details'], ['full-stop-then-another-answer', 'bank', 'other_details'], ['key-just-changed', 'identity', 'other_key'], ['key-changed-and-renewed', 'identity', 'other_key'],
    ['key-is-missing', 'identity', 'no_key'], ['answer-unreadable', 'identity', 'unreadable'], ['marked-as-simulated', 'identity', 'simulated_seller'],
  ])('%s: why %s is not counted, said once', async (name, check, why) => {
    expect(await one(check, STATES[name])).toMatchObject({ notCounted: why, counted: null, setAside: [] });
  });
  it('a finding that is set aside behind a newer answer is named', async () => {
    expect(await one('identity', STATES['set-aside-behind-a-newer-answer'])).toMatchObject({ state: 'ended', notCounted: null, setAside: [{ reason: 'other_key', finding: 'contradicted' }] });
  });
  it('the assessment names each check whose answer it leaves out or sets aside', async () => {
    const honestOf = async (name) => (await answerOf(STATES[name])).honest;
    expect((await honestOf('key-just-changed')).verificationDropped).toEqual([{ check: 'identity', finding: 'contradicted' }, { check: 'bank', finding: 'confirmed' }]);
    expect((await honestOf('details-changed-since')).verificationDropped).toEqual([{ check: 'bank', finding: 'confirmed' }]);
    expect((await honestOf('full-stop-after-a-contradiction')).verificationDropped).toEqual([{ check: 'bank', finding: 'contradicted' }]);
    expect((await honestOf('full-stop-then-another-answer')).verificationSetAside).toEqual([{ check: 'bank', reason: 'other_details', finding: 'contradicted' }]);
  });
  it('a failed read says so and leaves the rest as it is', async () => {
    const { verification, ...rest } = await answerOf(STATES['could-not-be-read']), { verification: _v, ...same } = await answerOf(STATES['never-asked']);
    expect(verification).toEqual({ state: 'unavailable', checks: [] });
    expect(rest).toEqual(same);
  });
});

describe('an answer that leaves the comparison in doubt', () => {
  const CASES = [
    ['a short form of the name', 'identity', verified('Bob', 'Invented'), { personName: 'Robert Invented' }, 'answered', 'names_not_compared', 'document-with-a-short-form'],
    ['a name in another script', 'identity', verified('安', '李'), {}, 'answered', 'names_not_compared', 'document-in-another-script'],
    ['an owner score of 78', 'bank', { [MATCH]: match(78) }, {}, 'answered', 'owner_unclear', 'account-with-a-doubtful-owner'],
    ['the number under another code', 'bank', { [AUTH]: auth(ach({ routing: '888888888' })) }, {}, 'answered', 'account_unclear', 'account-under-another-code'],
    ['names that are no longer there', 'identity', verified(null, null), {}, 'answered', 'names_not_compared'],
    ['the name of a company', 'identity', verified('Berta', 'Fictional'), { personName: 'Invented Crates Ltd' }, 'answered', 'names_not_compared'],
    ['a stated name that Plaid cannot read', 'bank', { [MATCH]: match(5) }, { personName: '李 安' }, 'answered', 'owner_unclear'],
    ['no stated name', 'bank', {}, { personName: 'N/A', businessName: null }, 'answered', 'owner_unclear'],
    ['a substitute number', 'bank', { [AUTH]: auth(ach({ is_tokenized_account_number: true })) }, {}, 'answered', 'account_unclear'],
    // here nothing says more than the code
    ['more banks than are read', 'bank', { [LINK]: link(...Array.from({ length: 6 }, (_, i) => `public-${i}`)), [AUTH]: auth(ach({ account: '9999888877' })) }, {}, 'ended', null],
    ['no US account', 'bank', { [AUTH]: plaidError('NO_AUTH_ACCOUNTS') }, {}, 'answered', null],
    ['a cancelled session', 'identity', session({ status: 'canceled', last_error: { code: 'consent_declined' } }), {}, 'ended', null],
    ['an unsupported document', 'identity', session({ status: 'canceled', last_error: { code: 'document_type_not_supported' } }), {}, 'answered', null],
  ];
  it.each(CASES)('%s', async (_name, check, table, stated, state, doubt, fixture) => {
    const result = await fromAdapter(check, table, stated);
    expect(result.outcome).toBe('unknown');
    if (fixture) expect(STATES[fixture].requests[0].result).toEqual({ ...result, checkedAt: STATES[fixture].requests[0].result.checkedAt });
    const data = await answerOf({ requests: [nothing(check, 30, 'not_answered', { result })] });
    expect(data.verification.checks.find(c => c.check === check)).toMatchObject({ state, answer: { outcome: 'unknown', reason: result.reason, doubt }, notCounted: null, counted: null });
    expect(JSON.stringify(data.verification)).not.toMatch(/facts|accountFound|nameMatch|documentVerified|nameScore/);
    // neither for nor against, in the assessment too
    expect(data.honest).toMatchObject({ action: 'REVIEW', contradicted: [] });
  });
  it('a finding has none, whatever its facts', async () => {
    expect((await one('identity', STATES['both-confirmed'])).answer.doubt).toBeNull();
    expect((await one('bank', STATES['both-against'])).answer.doubt).toBeNull();
    expect((await one('bank', { requests: [doubtful('bank', 'not_answered', {})] })).answer.doubt).toBeNull();
  });
});

describe('from the gateway', () => {
  const ON = { PAYMENTS_HASH_KEY: 'ab'.repeat(32), SELLER_VERIFY_IDENTITY: 'stripe', SELLER_VERIFY_STRIPE_KEY: 'sk_live_invented0001', SELLER_VERIFY_STRIPE_WEBHOOK_SECRET: 'whsec_invented0001', SELLER_VERIFY_LIVE: 'true' };
  const partOf = (env, t, over = {}) => createGatewayPart({ env, getDb: () => t.db, fetch: vi.fn(), isPostgres: () => true, ...over });
  it('reads the table; a missing migration, another database or a hanging one never rejects, and is no word while off', async () => {
    const t = sellerDb();
    expect(await partOf(ON, t).viewOf(SELLER)).toMatchObject({ state: 'on', checks: [{ state: 'never_asked' }, { state: 'not_set_up' }] });
    expect(await partOf({}, t).viewOf(SELLER)).toBeNull();
    const none = sellerDb({ migrated: false }), hanging = { db: { raw: () => new Promise(() => {}) } };
    const cases = [[none, {}], [t, { isPostgres: () => false }], [hanging, { viewLimitMs: 20 }], [{ db: null }, {}]];
    for (const [db, over] of cases) expect(await partOf({}, db, over).viewOf(SELLER)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    for (const [db, over] of cases) expect(await partOf(ON, db, over).viewOf(SELLER)).toEqual({ state: 'unavailable', checks: [] });
    expect(warn.mock.calls[0]).toEqual(['[SellerVerification] requests not read:', 'migration_035_missing']);
  });
  it('looking while it is off does not make the parts for later', async () => {
    const env = {}, part = partOf(env, sellerDb());
    await part.viewOf(SELLER);
    Object.assign(env, ON);
    expect((await part.service().preview({ sellerId: 'NONE', check: 'identity' })).reason).toBe('seller_missing');
  });
  it('the newest request of a check, without starts that led nowhere', async () => {
    const t = sellerDb(), store = createVerificationStore({ db: t.db, isPostgres: () => true });
    const at = (m) => `2026-12-26T11:${m}:00.000Z`, id = (n) => `11111111-2222-4333-8444-0000000000${n}`;
    const reserve = (n, check = 'bank') => store.reserve({ id: id(n), sellerId: 'SLR-1', check, provider: 'plaid', at: at(n), endsAt: at(59), bound: { a: 'x' }, live: true, dailyLimit: 20 });
    expect(await store.newestFor('SLR-1', 'bank')).toBeNull();
    await reserve(10); await store.finish(id(10), { at: at(11), code: 'timeout' });
    expect(await store.newestFor('SLR-1', 'bank')).toBeNull();
    await reserve(12); await reserve(13, 'identity');
    expect(await store.newestFor('SLR-1', 'bank')).toMatchObject({ id: id(12), state: 'reserved' });
    await store.setStarted(id(12), { ref: 'r', box: null, expiresAt: at(59) });
    await store.claim(id(12), { claimId: 'c', at: at(14), until: at(15), state: 'open' });
    await store.saveAnswer(id(12), 'c', { at: at(14), result: { outcome: 'unknown' }, live: true });
    await reserve(16); await store.finish(id(16), { at: at(17), code: 'timeout' });
    expect(await store.newestFor('SLR-1', 'bank')).toMatchObject({ id: id(12), state: 'finished' });
    expect(await store.newestFor('SLR-2', 'bank')).toBeNull();
  });
});
