// seller verification Task 2: start, answer, refresh and what an answer is worth later.
import { describe, it, expect, vi } from 'vitest';
import { answered, failed, pending } from '../contract.js';
import { createVerificationService } from '../service.js';
import { createVerificationStore, MAX_LATEST, MAX_OPEN } from '../store.js';
import { verificationDb } from './helpers/verification-db.js';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const MIN = 60_000, HOUR = 60 * MIN;
const KEY = 'ab'.repeat(32);
const SELLER = Object.freeze({ sellerId: 'SLR-1', name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', routingNumber: '110000000', accountNumber: '1111222233', country: 'US' });
const TOKEN = 'link-production-invented-0001';
const FACTS = { bank: { ownershipMatch: true }, identity: { nameMatch: true } };
const confirmed = (check, over = {}) => answered(check, { outcome: 'confirmed', reason: 'verified', facts: FACTS[check], live: true, ...over });
const NO_COUNTS = { open: 0, answered: 0, pending: 0, retry: 0, busy: 0, off: 0, ended: 0, lost: 0, cleaned: 0, cleanupLeft: 0, told: 0, untold: 0, restored: 0, unrestored: 0 };
const mismatch = (check) => answered(check, { outcome: 'contradicted', reason: 'mismatch', live: true });

function setup({ config, sellers = { 'SLR-1': SELLER }, key = KEY, live = true, ...options } = {}) {
  const v = verificationDb();
  const clock = { now: NOW };
  let n = 0;
  const adapter = (check, name) => ({
    name, check, live,
    start: vi.fn(async () => ({ providerRef: check === 'bank' ? (n++ ? `${TOKEN}${n}` : TOKEN) : `vs_invented${n++}`, url: 'https://provider.example/start', expiresAt: new Date(clock.now + 24 * HOUR).toISOString() })),
    verifyWebhook: vi.fn(async ({ rawBody }) => (rawBody === 'forged' ? null : { providerRef: rawBody, eventId: 'e' })),
    fetchResult: vi.fn(async () => confirmed(check)), close: vi.fn(async () => ({ ok: true, code: null })), forget: vi.fn(async () => ({ ok: true, code: null })),
  });
  const adapters = { identity: adapter('identity', 'stripe-identity'), bank: adapter('bank', 'plaid') };
  const on = (provider) => ({ status: 'on', reason: null, provider, live });
  const readSeller = vi.fn(async (id) => sellers[id] ?? null);
  const onAnswered = vi.fn(async () => {});
  const store = createVerificationStore({ db: v.db, isPostgres: () => true });
  const service = createVerificationService({ store, adapters, config: { identity: on('stripe'), bank: on('plaid'), dailyLimit: 20, ...config }, readSeller, key, now: () => clock.now, onAnswered, ...options });
  const hook = (provider, ref) => service.handleWebhook({ provider, headers: {}, rawBody: ref });
  return { ...v, store, service, adapters, clock, sellers, readSeller, onAnswered, hook };
}
const bank = { sellerId: 'SLR-1', check: 'bank' }, identity = { sellerId: 'SLR-1', check: 'identity' };

describe('start', () => {
  it('reserves, asks, saves and gives the link away once', async () => {
    const s = setup();
    s.adapters.bank.start.mockImplementationOnce(async (request) => {
      expect(s.rows()).toMatchObject([{ id: request.reference, state: 'reserved', provider_ref: null }]);
      return { providerRef: TOKEN, url: 'https://provider.example/start', expiresAt: '2026-12-27T12:00:00.000Z' };
    });
    const said = await s.service.start(bank);
    expect(said).toEqual({ status: 'started', id: s.rows()[0].id, url: 'https://provider.example/start', expiresAt: '2026-12-27T12:00:00.000Z' });
    expect(s.adapters.bank.start.mock.calls).toEqual([[{ reference: said.id, simulated: false }]]);
    expect(s.rows()).toMatchObject([{ state: 'open', live: 1, started_at: '2026-12-26T12:00:00.000Z' }]);
  });
  it('keeps no name, number, token or link, neither in the table nor in any statement', async () => {
    const s = setup();
    await s.service.start(bank); await s.service.start(identity);
    await s.hook('plaid', TOKEN);
    expect(JSON.stringify([s.rows(), s.log])).not.toMatch(/Ann|Invented Crates|1111222233|110000000|P94837201|link-|provider\.example/);
    expect(s.rows().find(r => r.provider === 'plaid').provider_ref).toMatch(/^slv_[a-p]{32}$/);
  });
  it.each([
    [{ config: { bank: { status: 'off', reason: 'key_missing', provider: 'plaid', live: false } } }, bank, 'key_missing'],
    [{ sellers: {} }, bank, 'seller_missing'],
    [{ sellers: { 'SLR-1': { ...SELLER, simulated: true } } }, bank, 'simulated_seller'],
    [{ sellers: { 'SLR-1': { ...SELLER, simulated: 'yes' } } }, bank, 'simulated_seller'],
    [{ sellers: { 'SLR-1': { ...SELLER, accountNumber: '****2233' } } }, bank, 'account_missing'],
    [{ sellers: { 'SLR-1': { ...SELLER, name: 'N/A', businessName: '' } } }, bank, 'name_missing'],
    [{ sellers: { 'SLR-1': { ...SELLER, name: undefined } } }, identity, 'name_missing'],
    [{ sellers: { 'SLR-1': { ...SELLER, name: 'Invented Crates' } } }, identity, 'name_missing'],
    [{ sellers: { 'SLR-1': { ...SELLER, name: '李 安' } } }, identity, 'name_not_comparable'],
    [{ sellers: { 'SLR-1': { ...SELLER, name: 'Ann' } } }, identity, 'name_not_comparable'],
    [{ sellers: { 'SLR-1': { ...SELLER, name: 'John Jr' } } }, identity, 'name_not_comparable'],
    [{ key: null }, bank, 'hash_key_missing'],
    [{ config: { dailyLimit: 0 } }, bank, 'daily_limit'],
    [{}, { sellerId: 'SLR-1', check: 'constructor' }, 'check_unknown'],
  ])('%#: refuses before anybody is asked', async (options, request, reason) => {
    const s = setup(options);
    expect(await s.service.start(request)).toEqual({ status: 'refused', reason });
    expect(s.adapters.bank.start.mock.calls.length + s.adapters.identity.start.mock.calls.length + s.rows().length).toBe(0);
    expect((await s.service.preview(request))).toMatchObject({ possible: false, reason });
  });
  it('a sole trader who trades under their own name can be checked', async () => {
    const s = setup({ sellers: { 'SLR-1': { ...SELLER, businessName: 'Ann Invented', businessType: 'Sole Trader' } } });
    expect((await s.service.start(identity)).status).toBe('started');
  });
  it('a suffix is no surname', async () => {
    const s = setup({ sellers: { 'SLR-1': { ...SELLER, name: 'Ann Invented Jr.' } } });
    expect((await s.service.start(identity)).status).toBe('started');
  });
  it('several at once lead to one call', async () => {
    const s = setup();
    const said = await Promise.all([1, 2, 3].map(() => s.service.start(bank)));
    expect(said.map(r => r.reason ?? r.status).toSorted()).toEqual(['open_request', 'open_request', 'started']);
    expect(s.adapters.bank.start).toHaveBeenCalledTimes(1);
  });
  it('a provider that refuses ends the request with its code, and the seller can start again', async () => {
    const s = setup();
    s.adapters.bank.start.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'timeout' }));
    expect(await s.service.start(bank)).toEqual({ status: 'refused', reason: 'timeout' });
    expect(s.rows()).toMatchObject([{ state: 'finished', code: 'timeout', result: null }]);
    expect((await s.service.start(bank)).status).toBe('started');
  });
  it('without a saved reference no link is given, and the session is closed', async () => {
    const s = setup();
    s.state.onRun = (sql) => { s.state.down = /state = 'open'/.test(sql) && sql.startsWith('UPDATE'); };
    expect(await s.service.start(identity)).toEqual({ status: 'refused', reason: 'query_failed' });
    expect(s.adapters.identity.close).toHaveBeenCalledWith('vs_invented0');
    expect(s.rows()).toMatchObject([{ state: 'finished', code: 'query_failed' }]);
  });
  it('a reference that was saved without a reply ends too', async () => {
    const s = setup();
    const setStarted = s.store.setStarted;
    s.store.setStarted = async (...args) => { await setStarted(...args); throw Object.assign(new Error('x'), { code: 'query_failed' }); };
    expect(await s.service.start(bank)).toEqual({ status: 'refused', reason: 'query_failed' });
    expect(s.rows()).toMatchObject([{ state: 'finished', code: 'query_failed', link_box: null }]);
    s.store.setStarted = setStarted;
    expect((await s.service.start(bank)).status).toBe('started');
  });
  it('after a crash the reservation blocks for ten minutes and no longer', async () => {
    const s = setup();
    s.adapters.bank.start.mockImplementationOnce(() => new Promise(() => {}));
    s.service.start(bank);
    await vi.waitFor(() => expect(s.adapters.bank.start).toHaveBeenCalled());
    s.clock.now += 9 * MIN;
    expect(await s.service.start(bank)).toEqual({ status: 'refused', reason: 'open_request' });
    s.clock.now += 2 * MIN;
    expect((await s.service.preview(bank)).possible).toBe(true);
    expect((await s.service.start(bank)).status).toBe('started');
  });
  it('a database that is down is a refusal with a code', async () => {
    const s = setup(); s.state.down = true;
    expect(await s.service.start(bank)).toEqual({ status: 'refused', reason: 'query_failed' });
    s.readSeller.mockRejectedValue(new Error('Ann Invented'));
    expect(await s.service.start(bank)).toEqual({ status: 'refused', reason: 'seller_unreadable' });
  });
});

describe('start with an expired request', () => {
  const expired = async (reply, options) => {
    const s = setup(options);
    await s.service.start(identity);
    s.clock.now += 25 * HOUR;
    s.adapters.identity.start.mockClear();
    if (reply) s.adapters.identity.fetchResult.mockResolvedValueOnce(reply);
    return s;
  };
  it('reads it first; a finding is an answer and no new check is paid for', async () => {
    for (const reply of [confirmed('identity'), mismatch('identity')]) {
      const s = await expired(reply);
      expect(await s.service.start(identity)).toEqual({ status: 'refused', reason: 'answered_now' });
      expect(s.adapters.identity.start).not.toHaveBeenCalled();
      expect(s.adapters.identity.close).toHaveBeenCalledTimes(1);
      expect(s.rows()).toMatchObject([{ state: 'finished', told_at: expect.any(String) }]);
    }
  });
  it('without a finding the new one starts', async () => {
    const s = await expired(answered('identity', { outcome: 'unknown', reason: 'not_answered', live: true }));
    expect((await s.service.start(identity)).status).toBe('started');
    expect(s.rows().map(r => r.state)).toEqual(['finished', 'open']);
  });
  it('nor does it start while the old one may still be answered', async () => {
    const waiting = await expired(pending({ live: true }));
    expect(await waiting.service.start(identity)).toEqual({ status: 'refused', reason: 'pending' });
    const later = await expired(failed('timeout', { live: true }));
    expect(await later.service.start(identity)).toEqual({ status: 'refused', reason: 'retry', code: 'timeout' });
    const held = await expired();
    await held.store.claim(held.rows()[0].id, { claimId: 'x', at: new Date(held.clock.now).toISOString(), until: new Date(held.clock.now + MIN).toISOString(), state: 'open' });
    expect(await held.service.start(identity)).toEqual({ status: 'refused', reason: 'busy' });
    for (const s of [waiting, later, held]) { expect(s.rows()).toMatchObject([{ state: 'open' }]); expect(s.adapters.identity.start).not.toHaveBeenCalled(); }
  });
  it('one that somebody else has just answered is looked up, not paid for again', async () => {
    const s = await expired();
    const saveAnswer = s.store.saveAnswer;
    s.store.saveAnswer = async (...args) => { await saveAnswer(...args); return false; };
    expect(await s.service.start(identity)).toEqual({ status: 'refused', reason: 'answered_now' });
  });
  it('every other refusal comes before the read', async () => {
    const s = await expired(null, { config: { dailyLimit: 1 } });
    s.sellers['SLR-1'] = { ...SELLER, name: undefined };
    expect((await s.service.start(identity)).reason).toBe('name_missing');
    s.sellers['SLR-1'] = SELLER;
    s.sellers['SLR-2'] = { ...SELLER, sellerId: 'SLR-2' };
    expect((await s.service.start({ sellerId: 'SLR-2', check: 'identity' })).status).toBe('started');
    expect((await s.service.start(identity)).reason).toBe('daily_limit');
    expect(s.adapters.identity.fetchResult).not.toHaveBeenCalled();
  });
  it('preview says so and reads nothing', async () => {
    const s = await expired();
    expect(await s.service.preview(identity)).toMatchObject({ possible: true, reason: 'expired_request', readsFirst: true });
    expect(s.adapters.identity.fetchResult).not.toHaveBeenCalled();
  });
});

describe('preview', () => {
  it('says what would go where, without a call or a write', async () => {
    const s = setup();
    expect(await s.service.preview(bank)).toEqual({ possible: true, reason: null, check: 'bank', provider: 'plaid', live: true, costs: true, readsFirst: false, sentAtStart: ['random_reference'], sentWithAnswer: ['person_name', 'business_name'], startedToday: 0, dailyLimit: 20 });
    expect(await s.service.preview(identity)).toMatchObject({ provider: 'stripe', sentAtStart: ['random_reference'], sentWithAnswer: [] });
    expect(s.adapters.bank.start).not.toHaveBeenCalled();
    expect(s.log.every(l => l.sql.startsWith('SELECT'))).toBe(true);
    await s.service.start(bank);
    expect(await s.service.preview(bank)).toMatchObject({ possible: false, reason: 'open_request', startedToday: 1 });
  });
});

describe('webhook', () => {
  it('reads the answer from the provider, stores it and tells', async () => {
    const s = setup();
    await s.service.start(bank);
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 200, code: 'answered' });
    expect(s.adapters.bank.fetchResult).toHaveBeenCalledWith(TOKEN, { personName: 'Ann Invented', businessName: 'Invented Crates Ltd', routingNumber: '110000000', accountNumber: '1111222233' });
    expect(s.rows()).toMatchObject([{ state: 'finished', link_box: null, live: 1, answered_at: '2026-12-26T12:00:00.000Z', claim_id: null }]);
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ check: 'bank', outcome: 'confirmed', basis: 'provider', source: 'plaid', simulated: false });
    expect(s.onAnswered.mock.calls).toEqual([['SLR-1']]);
  });
  it('off is 404, forged 400, unknown 200, no key to check 503', async () => {
    const s = setup({ config: { identity: { status: 'off', reason: 'not_configured', provider: null, live: false } } });
    expect(await s.hook('stripe', 'x')).toEqual({ http: 404, code: 'off' });
    expect(await s.hook('constructor', 'x')).toEqual({ http: 404, code: 'off' });
    expect(await s.hook(null, 'x')).toEqual({ http: 404, code: 'off' });
    expect(await s.hook('plaid', 'forged')).toEqual({ http: 400, code: 'signature_invalid' });
    expect(await s.hook('plaid', null)).toEqual({ http: 200, code: 'not_about_a_request' });
    expect(await s.hook('plaid', 'link-production-invented-9999')).toEqual({ http: 200, code: 'unknown_reference' });
    s.adapters.bank.verifyWebhook.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'key_unavailable' }));
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 503, code: 'key_unavailable' });
    s.state.down = true;
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 503, code: 'query_failed' });
    expect(s.adapters.bank.fetchResult).not.toHaveBeenCalled();
  });
  it('a repeated one changes nothing and does not read again', async () => {
    const s = setup();
    await s.service.start(bank); await s.hook('plaid', TOKEN);
    await vi.waitFor(() => expect(s.rows()[0].told_at).not.toBeNull());
    const before = s.rows();
    s.adapters.bank.fetchResult.mockResolvedValue(mismatch('bank'));
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 200, code: 'already_answered' });
    expect(s.rows()).toEqual(before);
    expect(s.adapters.bank.fetchResult).toHaveBeenCalledTimes(1);
  });
  it('a late one for an old request does not touch the newer one', async () => {
    const s = setup();
    await s.service.start(bank); await s.hook('plaid', TOKEN);
    s.clock.now += MIN; await s.service.start(bank);
    await s.hook('plaid', TOKEN);
    expect(s.rows().map(r => r.state)).toEqual(['finished', 'open']);
  });
  it('two at the same time read once', async () => {
    const s = setup();
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockImplementationOnce(async () => { await new Promise(r => { setTimeout(r, 20); }); return confirmed('bank'); });
    const said = await Promise.all([s.hook('plaid', TOKEN), s.hook('plaid', TOKEN)]);
    expect(s.adapters.bank.fetchResult).toHaveBeenCalledTimes(1);
    expect(said).toContainEqual({ http: 200, code: 'answered' });
    expect(said).toContainEqual({ http: 503, code: 'busy' });
  });
  it('pending leaves it open for the next one', async () => {
    const s = setup();
    await s.service.start(identity);
    s.adapters.identity.fetchResult.mockResolvedValueOnce(pending({ live: true }));
    expect(await s.hook('stripe', 'vs_invented0')).toEqual({ http: 200, code: 'pending' });
    expect(s.rows()).toMatchObject([{ state: 'open', claim_id: null, result: null }]);
    expect(s.onAnswered).not.toHaveBeenCalled();
    expect(await s.hook('stripe', 'vs_invented0')).toEqual({ http: 200, code: 'answered' });
  });
  it('a failure that may pass is sent again, a final one ends as unknown', async () => {
    const s = setup();
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockResolvedValueOnce(failed('timeout', { live: true })).mockResolvedValueOnce(failed('token_expired', { live: true, retry: false, cleanup: 'item_not_removed' }));
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 503, code: 'timeout' });
    expect(s.rows()[0]).toMatchObject({ state: 'open', claim_id: null });
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 200, code: 'answered' });
    expect(s.rows()[0]).toMatchObject({ state: 'finished', code: 'token_expired', cleanup: 'item_not_removed', link_box: null });
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ outcome: 'unknown', reason: 'unavailable' });
  });
  it('a holder that comes back too late stores nothing', async () => {
    const s = setup();
    await s.service.start(identity);
    let slow;
    s.adapters.identity.fetchResult.mockImplementationOnce(() => new Promise(r => { slow = r; })).mockResolvedValueOnce(mismatch('identity'));
    const first = s.hook('stripe', 'vs_invented0');
    await vi.waitFor(() => expect(slow).toBeTypeOf('function'));
    s.clock.now += 3 * MIN;
    expect((await s.hook('stripe', 'vs_invented0')).code).toBe('answered');
    slow(confirmed('identity'));
    expect(await first).toEqual({ http: 200, code: 'already_answered' });
    expect(JSON.parse(s.rows()[0].result).outcome).toBe('contradicted');
    expect(s.onAnswered).toHaveBeenCalledTimes(1);
  });
  it('an answer that was read is stored although the database fails once', async () => {
    const s = setup();
    await s.service.start(bank);
    let fails = 1;
    s.state.onRun = (sql) => { s.state.down = /SET state = 'finished'/.test(sql) && fails-- > 0; };
    expect((await s.hook('plaid', TOKEN)).code).toBe('answered');
    expect(s.adapters.bank.fetchResult).toHaveBeenCalledTimes(1);
  });
  it('what is told afterwards cannot spoil the answer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const onAnswered of [() => { throw new Error('Ann Invented'); }, async () => { throw new Error('Ann Invented'); }, () => new Promise(() => {})]) {
      const s = setup({ onAnswered, tellLimitMs: 20 });
      await s.service.start(bank);
      expect(await s.hook('plaid', TOKEN)).toEqual({ http: 200, code: 'answered' });
    }
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(3));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Ann/);
    warn.mockRestore();
  });
  it('a box that cannot be opened ends the request as unknown, and nobody is asked', async () => {
    const s = setup();
    await s.service.start(bank);
    s.sqlite.prepare("UPDATE seller_verifications SET link_box = 'v1.AAAA'").run();
    expect((await s.hook('plaid', TOKEN)).code).toBe('answered');
    expect(s.rows()[0]).toMatchObject({ state: 'finished', code: 'box_unreadable' });
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ outcome: 'unknown', reason: 'unavailable' });
    expect(s.adapters.bank.fetchResult).not.toHaveBeenCalled();
  });
  it('an answer about other details is none, and the stated ones are not sent', async () => {
    const s = setup();
    await s.service.start(bank);
    s.sellers['SLR-1'] = { ...SELLER, accountNumber: '9999888877' };
    s.adapters.bank.fetchResult.mockResolvedValueOnce(mismatch('bank'));
    await s.hook('plaid', TOKEN);
    expect(s.adapters.bank.fetchResult).toHaveBeenCalledWith(TOKEN, null);
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ outcome: 'unknown', reason: 'not_run' });
  });
  it('a seller who became simulated in between is not sent either', async () => {
    const s = setup();
    await s.service.start(bank);
    s.sellers['SLR-1'] = { ...SELLER, simulated: true };
    await s.hook('plaid', TOKEN);
    expect(s.adapters.bank.fetchResult).toHaveBeenCalledWith(TOKEN, null);
  });
  it('a seller that cannot be read now is asked for again', async () => {
    const s = setup();
    await s.service.start(bank);
    s.readSeller.mockRejectedValueOnce(new Error('x'));
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 503, code: 'seller_unreadable' });
    expect(s.adapters.bank.fetchResult).not.toHaveBeenCalled();
    expect((await s.hook('plaid', TOKEN)).code).toBe('answered');
  });
  it('a test answer is stored as one', async () => {
    const s = setup({ live: false });
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockResolvedValueOnce(answered('bank', { outcome: 'confirmed', reason: 'verified', facts: FACTS.bank, live: false }));
    await s.hook('plaid', TOKEN);
    expect(s.rows()[0].live).toBe(0);
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ outcome: 'unknown', reason: 'simulated_source', simulated: true });
  });
});

describe('webhook that takes long', () => {
  it('503 while the read goes on; its answer is stored and the next delivery gets 200', async () => {
    const s = setup({ webhookWaitMs: 20 });
    await s.service.start(bank);
    let finish;
    s.adapters.bank.fetchResult.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 503, code: 'still_reading' });
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 503, code: 'busy' });
    finish(confirmed('bank'));
    await vi.waitFor(() => expect(s.rows()[0].state).toBe('finished'));
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 200, code: 'already_answered' });
    expect(s.adapters.bank.fetchResult).toHaveBeenCalledTimes(1);
  });
  it('a failure in the background is caught there', async () => {
    const s = setup({ webhookWaitMs: 20 });
    const unhandled = vi.fn(); process.on('unhandledRejection', unhandled);
    await s.service.start(bank);
    let finish;
    s.adapters.bank.fetchResult.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    await s.hook('plaid', TOKEN);
    s.state.down = true;
    finish(confirmed('bank'));
    await new Promise(r => { setTimeout(r, 30); });
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
  it('a slow assessment does not hold up the reply', async () => {
    const s = setup({ webhookWaitMs: 50, onAnswered: () => new Promise(() => {}), tellLimitMs: 100 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await s.service.start(bank);
    expect(await s.hook('plaid', TOKEN)).toEqual({ http: 200, code: 'answered' });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();
  });
});

describe('refresh without the right key', () => {
  it('a missing or malformed key is refused before any read or write', async () => {
    const s = setup();
    await s.service.start(bank); await s.service.start(identity);
    const before = s.rows();
    s.log.length = 0;
    for (const key of [null, undefined, '', 'xyz']) {
      const service = createVerificationService({ store: s.store, adapters: s.adapters, config: { identity: { status: 'on', provider: 'stripe' }, bank: { status: 'on', provider: 'plaid' }, dailyLimit: 20 }, readSeller: s.readSeller, key, now: () => NOW + 60 * HOUR });
      await expect(service.refresh()).rejects.toMatchObject({ code: 'hash_key_missing' });
    }
    expect(s.log).toEqual([]);
    expect(s.rows()).toEqual(before);
    expect(s.adapters.bank.fetchResult.mock.calls.length + s.adapters.identity.fetchResult.mock.calls.length).toBe(0);
  });
  it('under another key an identity request waits unread, and the old key brings its answer back', async () => {
    const s = setup();
    await s.service.start(identity);
    const renewed = (now) => createVerificationService({ store: s.store, adapters: s.adapters, config: { identity: { status: 'on', provider: 'stripe' }, bank: { status: 'off' }, dailyLimit: 20 }, readSeller: s.readSeller, key: 'cd'.repeat(32), now: () => now });
    expect(await renewed(NOW).refresh()).toMatchObject({ retry: 1, answered: 0 });
    expect(await renewed(NOW).handleWebhook({ provider: 'stripe', headers: {}, rawBody: 'vs_invented0' })).toEqual({ http: 503, code: 'key_changed' });
    expect(s.adapters.identity.fetchResult).not.toHaveBeenCalled();
    expect(s.rows()[0]).toMatchObject({ state: 'open', claim_id: null });
    expect(await s.service.refresh()).toMatchObject({ answered: 1 });
    expect(JSON.parse(s.rows()[0].result).outcome).toBe('confirmed');
    // an answer of the old key cannot be compared: that is not "not run"
    expect((await renewed(NOW).resultsFor(SELLER))[0]).toMatchObject({ outcome: 'unknown', reason: 'unavailable' });
  });
  it('when it is over it ends with that code', async () => {
    const s = setup();
    await s.service.start(identity);
    const renewed = createVerificationService({ store: s.store, adapters: s.adapters, config: { identity: { status: 'on', provider: 'stripe' }, bank: { status: 'off' }, dailyLimit: 20 }, readSeller: s.readSeller, key: 'cd'.repeat(32), now: () => NOW + 49 * HOUR });
    expect(await renewed.refresh()).toMatchObject({ answered: 1 });
    expect(s.rows()[0]).toMatchObject({ state: 'finished', code: 'key_changed' });
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ outcome: 'unknown', reason: 'unavailable' });
  });
});

describe('telling', () => {
  it('what could not be told is told by the next refresh, once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = setup();
    await s.service.start(bank);
    s.onAnswered.mockRejectedValueOnce(new Error('Ann Invented')).mockRejectedValueOnce(new Error('Ann Invented'));
    await s.hook('plaid', TOKEN);
    expect(await s.service.refresh()).toEqual({ ...NO_COUNTS, untold: 1 });
    expect(s.rows()[0].told_at).toBeNull();
    expect(await s.service.refresh()).toEqual({ ...NO_COUNTS, told: 1 });
    expect(s.rows()[0].told_at).toBe('2026-12-26T12:00:00.000Z');
    expect(await s.service.refresh()).toEqual(NO_COUNTS);
    expect(s.onAnswered).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
  it('an answer whose save reply was lost is told', async () => {
    for (const lost of [1, 3]) {
      const s = setup();
      await s.service.start(bank);
      const saveAnswer = s.store.saveAnswer;
      let n = 0;
      s.store.saveAnswer = async (...args) => { const saved = await saveAnswer(...args); if (n++ < lost) throw Object.assign(new Error('x'), { code: 'query_failed' }); return saved; };
      expect((await s.hook('plaid', TOKEN)).http).toBe(lost === 1 ? 200 : 503);
      await s.service.refresh();
      expect(s.onAnswered).toHaveBeenCalledWith('SLR-1');
      expect(s.rows()[0]).toMatchObject({ state: 'finished', told_at: expect.any(String) });
      expect(await s.hook('plaid', TOKEN)).toEqual({ http: 200, code: 'already_answered' });
    }
  });
});

describe('refresh', () => {
  it('asks for each open request', async () => {
    const s = setup();
    await s.service.start(bank); await s.service.start(identity);
    s.adapters.identity.fetchResult.mockResolvedValueOnce(pending({ live: true }));
    expect(await s.service.refresh()).toEqual({ ...NO_COUNTS, open: 2, answered: 1, pending: 1 });
    expect(s.adapters.identity.close).not.toHaveBeenCalled();
  });
  it('with a new hash key every open bank request ends as unknown', async () => {
    const s = setup();
    await s.service.start(bank);
    const renewed = createVerificationService({ store: s.store, adapters: s.adapters, config: { identity: { status: 'off' }, bank: { status: 'on', provider: 'plaid', live: true }, dailyLimit: 20 }, readSeller: s.readSeller, key: 'cd'.repeat(32), now: () => NOW });
    expect(await renewed.refresh()).toMatchObject({ answered: 1 });
    expect(s.rows()[0]).toMatchObject({ code: 'box_unreadable', state: 'finished' });
  });
  it('closes an expired one before it reads once more', async () => {
    const s = setup();
    await s.service.start(identity);
    s.clock.now += 25 * HOUR;
    s.adapters.identity.fetchResult.mockImplementationOnce(async () => { expect(s.adapters.identity.close).toHaveBeenCalledTimes(1); return answered('identity', { outcome: 'contradicted', reason: 'not_verified', live: true }); });
    expect(await s.service.refresh()).toMatchObject({ answered: 1 });
    expect(JSON.parse(s.rows()[0].result)).toMatchObject({ outcome: 'contradicted', reason: 'not_verified' });
  });
  it('an expired one that still gives no answer gets one more day, then it ends', async () => {
    const s = setup();
    await s.service.start(identity); await s.service.start(bank);
    s.adapters.identity.fetchResult.mockResolvedValue(pending({ live: true }));
    s.adapters.bank.fetchResult.mockResolvedValue(failed('unavailable', { live: true }));
    s.clock.now += 25 * HOUR;
    expect(await s.service.refresh()).toMatchObject({ pending: 1, retry: 1, answered: 0 });
    s.clock.now += 24 * HOUR;
    expect(await s.service.refresh()).toMatchObject({ answered: 2 });
    expect(s.rows().map(r => JSON.parse(r.result).reason).toSorted()).toEqual(['not_answered', 'unavailable']);
    expect(s.rows().every(r => r.link_box === null)).toBe(true);
  });
  it('tries a removal again while that is possible', async () => {
    const s = setup();
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockResolvedValueOnce(confirmed('bank', { cleanup: 'item_not_removed' }));
    await s.hook('plaid', TOKEN);
    expect(s.rows()[0]).toMatchObject({ cleanup: 'item_not_removed', link_box: expect.any(String) });
    s.adapters.bank.forget.mockResolvedValueOnce({ ok: false, code: 'unavailable' });
    expect(await s.service.refresh()).toMatchObject({ cleaned: 0, cleanupLeft: 1 });
    expect(await s.service.refresh()).toMatchObject({ cleaned: 1, cleanupLeft: 0 });
    expect(s.adapters.bank.forget).toHaveBeenCalledWith(TOKEN);
    expect(s.rows()[0]).toMatchObject({ cleanup: null, link_box: null });
    expect(JSON.parse(s.rows()[0].result).outcome).toBe('confirmed');
  });
  it('when it is no longer possible the code stays and the box goes', async () => {
    for (const late of [false, true]) {
      const s = setup();
      await s.service.start(bank);
      s.adapters.bank.fetchResult.mockResolvedValueOnce(confirmed('bank', { cleanup: 'item_not_removed' }));
      await s.hook('plaid', TOKEN);
      if (late) s.clock.now += 31 * MIN; else s.adapters.bank.forget.mockResolvedValueOnce({ ok: false, code: 'token_expired' });
      await s.service.refresh();
      expect(s.rows()[0]).toMatchObject({ cleanup: late ? 'item_not_removed' : 'token_expired', link_box: null });
      await s.service.refresh();
      expect(s.adapters.bank.forget).toHaveBeenCalledTimes(late ? 0 : 1);
    }
  });
  it('with a switched-off provider nobody is asked', async () => {
    const s = setup();
    await s.service.start(bank);
    const off = createVerificationService({ store: s.store, adapters: {}, config: { identity: { status: 'off' }, bank: { status: 'off' }, dailyLimit: 20 }, readSeller: s.readSeller, key: KEY, now: () => NOW });
    expect(await off.refresh()).toMatchObject({ open: 1, off: 1, answered: 0 });
    expect(s.rows()[0].state).toBe('open');
  });
  it('with a switched-off provider what is over ends, without asking', async () => {
    const s = setup();
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockResolvedValueOnce(confirmed('bank', { cleanup: 'item_not_removed' }));
    await s.hook('plaid', TOKEN);
    s.clock.now += MIN;
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockClear();
    const off = createVerificationService({ store: s.store, adapters: {}, config: { identity: { status: 'off' }, bank: { status: 'off' }, dailyLimit: 20 }, readSeller: s.readSeller, key: KEY, now: () => s.clock.now, onAnswered: s.onAnswered });
    expect(await off.refresh()).toMatchObject({ off: 1, ended: 0, cleanupLeft: 1 });
    expect(s.rows().every(r => r.link_box !== null)).toBe(true);
    s.clock.now += 49 * HOUR;
    expect(await off.refresh()).toMatchObject({ off: 0, ended: 1, cleanupLeft: 1 });
    expect(s.rows()).toMatchObject([{ link_box: null, cleanup: 'item_not_removed' }, { link_box: null, state: 'finished', code: 'provider_off', live: 1 }]);
    expect(JSON.parse(s.rows()[1].result)).toMatchObject({ outcome: 'unknown', reason: 'unavailable' });
    expect(s.adapters.bank.fetchResult.mock.calls.length + s.adapters.bank.close.mock.calls.length + s.adapters.bank.forget.mock.calls.length).toBe(0);
  });
  it('says when the database fails', async () => {
    const s = setup(); s.state.down = true;
    await expect(s.service.refresh()).rejects.toMatchObject({ code: 'query_failed' });
  });
});

describe('assessments that lack an answer', () => {
  const page = (from, n) => Array.from({ length: n }, (_, i) => `S${String(from + i).padStart(5, '0')}`);
  it('all of them are looked at, a page after the other', async () => {
    const onMissing = vi.fn(async (id) => id === 'S00001'), s = setup({ onMissing });
    s.store.lacking = vi.fn(async (after) => (after === '' ? page(0, MAX_OPEN) : after === `S${String(MAX_OPEN - 1).padStart(5, '0')}` ? page(MAX_OPEN, 3) : []));
    expect(await s.service.refresh()).toEqual({ ...NO_COUNTS, restored: 1 });
    expect([onMissing.mock.calls.length, s.store.lacking.mock.calls.length]).toEqual([MAX_OPEN + 3, 2]);
  });
  it('nobody to tell: nobody is looked for', async () => {
    const s = setup(); s.store.lacking = vi.fn();
    await s.service.refresh();
    expect(s.store.lacking).not.toHaveBeenCalled();
  });
});

describe('resultsFor', () => {
  const reasons = (list) => list.map(r => `${r.check}/${r.outcome}/${r.reason}`);
  it('nothing asked is not run', async () => {
    expect(reasons(await setup().service.resultsFor(SELLER))).toEqual(['identity/unknown/not_run', 'bank/unknown/not_run']);
  });
  it('gives the answer while it is about the same details', async () => {
    const s = setup();
    await s.service.start(bank); await s.hook('plaid', TOKEN);
    expect(reasons(await s.service.resultsFor(SELLER))).toEqual(['identity/unknown/not_run', 'bank/confirmed/verified']);
    for (const change of [{ accountNumber: '9999888877' }, { name: 'Berta Fictional' }, { simulated: true }]) expect(reasons(await s.service.resultsFor({ ...SELLER, ...change }))[1]).toBe('bank/unknown/not_run');
  });
  it('the newest one counts; one that never reached the provider does not', async () => {
    const s = setup();
    await s.service.start(bank); await s.hook('plaid', TOKEN);
    s.clock.now += MIN;
    s.adapters.bank.start.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'timeout' }));
    await s.service.start(bank);
    expect(reasons(await s.service.resultsFor(SELLER))[1]).toBe('bank/confirmed/verified');
    s.clock.now += MIN;
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockResolvedValueOnce(mismatch('bank'));
    await s.service.refresh();
    expect(reasons(await s.service.resultsFor(SELLER))[1]).toBe('bank/contradicted/mismatch');
  });
  /** One bank check after the other, a minute apart, with these answers. */
  async function answers(s, ...list) {
    for (const one of list) {
      s.clock.now += MIN;
      expect((await s.service.start(bank)).status).toBe('started');
      s.adapters.bank.fetchResult.mockResolvedValueOnce(one);
      await s.service.refresh();
    }
    return reasons(await s.service.resultsFor(SELLER))[1];
  }
  const nothing = (live = true) => answered('bank', { outcome: 'unknown', reason: 'not_answered', live });
  const YES = 'bank/confirmed/verified', NO = 'bank/contradicted/mismatch';
  it.each([
    ['a finding stays when a later check finds nothing', () => [mismatch('bank'), nothing()], NO],
    ['also when the provider failed, and after several', () => [mismatch('bank'), failed('item_gone', { live: true, retry: false }), nothing(), nothing()], NO],
    ['a confirmation stays too', () => [confirmed('bank'), nothing()], YES],
    ['a later confirmation takes the place of a contradiction, also with nothing between them', () => [mismatch('bank'), nothing(), confirmed('bank')], YES],
    ['a later contradiction takes the place of a confirmation', () => [confirmed('bank'), nothing(), mismatch('bank')], NO],
    ['a test answer never takes the place of a live finding', () => [mismatch('bank'), nothing(false)], NO],
    ['nor of a live answer that found nothing', () => [nothing(), nothing(false)], 'bank/unknown/not_answered'],
    ['without a finding the newest counts', () => [nothing(), failed('item_gone', { live: true, retry: false })], 'bank/unknown/unavailable'],
    ['a test answer alone is told as one', () => [nothing(false)], 'bank/unknown/simulated_source'],
  ])('%s', async (_name, list, expected) => { expect(await answers(setup(), ...list())).toBe(expected); });
  it('a finding stays while a second request is open, and only for the same details', async () => {
    const s = setup();
    await answers(s, mismatch('bank'));
    s.clock.now += MIN;
    await s.service.start(bank);
    expect(reasons(await s.service.resultsFor(SELLER))[1]).toBe(NO);
    s.sellers['SLR-1'] = { ...SELLER, accountNumber: '9999888877' };
    expect(reasons(await s.service.resultsFor(s.sellers['SLR-1']))[1]).toBe('bank/unknown/not_run');
  });
  it('a finding is not lost behind more answers than are looked at', async () => {
    const s = setup({ config: { dailyLimit: 1000 } });
    expect(await answers(s, mismatch('bank'), ...Array.from({ length: MAX_LATEST + 1 }, () => nothing()))).toBe(NO);
  });
  it('a row that was changed by hand confirms nothing', async () => {
    const s = setup({ live: false });
    await s.service.start(bank);
    s.adapters.bank.fetchResult.mockResolvedValueOnce(answered('bank', { outcome: 'unknown', reason: 'not_answered', live: false }));
    await s.hook('plaid', TOKEN);
    const set = (result) => s.sqlite.prepare('UPDATE seller_verifications SET result = ?').run(JSON.stringify(result));
    const good = { check: 'bank', outcome: 'confirmed', reason: 'verified', basis: 'provider', source: 'plaid', simulated: false, checkedAt: '2026-12-26T12:00:00.000Z', facts: { ownershipMatch: true } };
    for (const result of [good, { ...good, check: 'identity' }, { ...good, facts: {} }, { outcome: 'confirmed' }]) { set(result); expect(reasons(await s.service.resultsFor(SELLER))[1]).toBe('bank/unknown/unavailable'); }
  });
  it('a database or key that is missing is unavailable, never "not run"', async () => {
    const s = setup(); s.state.down = true;
    expect(reasons(await s.service.resultsFor(SELLER))).toEqual(['identity/unknown/unavailable', 'bank/unknown/unavailable']);
    expect(reasons(await setup({ key: null }).service.resultsFor(SELLER))[0]).toBe('identity/unknown/unavailable');
  });
});
