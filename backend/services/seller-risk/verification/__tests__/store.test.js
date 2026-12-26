// seller verification Task 2: the table seller_verifications. Who may start, who may read, who may store is decided by the database.
import { describe, it, expect } from 'vitest';
import { createVerificationStore } from '../store.js';
import { verificationDb } from './helpers/verification-db.js';

const at = (min) => new Date(Date.UTC(2026, 11, 26, 12, min)).toISOString();
const ID = (n) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
const request = (n, over = {}) => ({ id: ID(n), sellerId: `SLR-${n}`, check: 'identity', provider: 'stripe', at: at(0), endsAt: at(10), bound: { person: 'slv_x' }, live: false, dailyLimit: 20, ...over });
const RESULT = { check: 'identity', outcome: 'unknown' };
const setup = (options) => { const v = verificationDb(options); return { ...v, store: createVerificationStore({ db: v.db, isPostgres: () => true }) }; };
const codeOf = (p) => p.then(() => 'no error', e => e.code);
const started = async (store, n = 1, over = {}) => { await store.reserve(request(n, over)); await store.setStarted(ID(n), { ref: `ref-${n}`, box: null, expiresAt: at(60) }); };

describe('reserve', () => {
  it('writes the row before anybody is asked', async () => {
    const { store, rows } = setup();
    expect(await store.reserve(request(1))).toBe('reserved');
    expect(rows()).toMatchObject([{ id: ID(1), seller_id: 'SLR-1', check_name: 'identity', provider: 'stripe', provider_ref: null, state: 'reserved', started_day: '2026-12-26', day_slot: 1, live: 0, result: null }]);
  });
  it('one open request per seller and check', async () => {
    const { store } = setup();
    await store.reserve(request(1));
    expect(await store.reserve(request(2, { sellerId: 'SLR-1' }))).toBe('open_request');
    expect(await store.reserve(request(3, { sellerId: 'SLR-1', check: 'bank', provider: 'plaid' }))).toBe('reserved');
    await store.finish(ID(1), { at: at(1), code: 'timeout' });
    expect(await store.reserve(request(4, { sellerId: 'SLR-1' }))).toBe('reserved');
  });
  it('two at once: one wins', async () => {
    const { store, rows } = setup();
    const said = await Promise.all([1, 2, 3].map(n => store.reserve(request(n, { sellerId: 'SLR-1' }))));
    expect(said.toSorted()).toEqual(['open_request', 'open_request', 'reserved']);
    expect(rows()).toHaveLength(1);
  });
  it('the daily limit counts every start of the day, also those that led nowhere', async () => {
    const { store } = setup();
    const said = await Promise.all(Array.from({ length: 10 }, (_, i) => store.reserve(request(i + 1, { dailyLimit: 3 }))));
    expect(said.filter(s => s === 'reserved')).toHaveLength(3);
    expect(said.filter(s => s === 'daily_limit')).toHaveLength(7);
    await store.finish(ID(1), { at: at(1), code: 'timeout' });
    expect(await store.reserve(request(11, { dailyLimit: 3 }))).toBe('daily_limit');
    expect(await store.reserve(request(12, { dailyLimit: 3, at: '2026-12-27T00:00:00.000Z' }))).toBe('reserved');
    expect(await store.reserve(request(13, { dailyLimit: 0 }))).toBe('daily_limit');
    expect(await store.startedToday(at(5))).toBe(3);
  });
  it('a slot that was taken in between is tried again, not refused', async () => {
    const { store, state } = setup();
    // as when another start commits after this statement has counted
    let first = true;
    state.onRun = async (sql) => { if (first && sql.startsWith('INSERT')) { first = false; await store.reserve(request(9)); } };
    expect(await store.reserve(request(1))).toBe('reserved');
  });
  it('a lost reservation ends by its own time and lets the seller start again', async () => {
    const { store, rows } = setup();
    await store.reserve(request(1));
    expect(await store.endLost(at(9))).toBe(0);
    expect(await store.endLost(at(10))).toBe(1);
    expect(rows()[0]).toMatchObject({ state: 'finished', code: 'start_lost', result: null });
    expect(await store.reserve(request(2, { sellerId: 'SLR-1', at: at(11), endsAt: at(21) }))).toBe('reserved');
    expect(await codeOf(store.setStarted(ID(1), { ref: 'late', box: null, expiresAt: at(60) }))).toBe('not_reserved');
  });
});

describe('claim and answer', () => {
  it('one holder at a time, for two minutes', async () => {
    const { store } = setup();
    await started(store);
    const claim = (claimId, now, until) => store.claim(ID(1), { claimId, at: now, until, state: 'open' });
    const [a, b] = await Promise.all([claim('a', at(1), at(3)), claim('b', at(1), at(3))]);
    expect(a).toMatchObject({ id: ID(1), sellerId: 'SLR-1', check: 'identity', ref: 'ref-1', state: 'open', expiresAt: at(60) });
    expect(b).toBeNull();
    expect(await claim('c', at(2), at(4))).toBeNull();
    expect(await claim('d', at(3), at(5))).not.toBeNull();
    // the first holder was too slow
    expect(await store.saveAnswer(ID(1), 'a', { at: at(4), result: RESULT, live: false })).toBe(false);
    expect(await store.saveAnswer(ID(1), 'd', { at: at(4), result: RESULT, live: false })).toBe(true);
    expect(await store.saveAnswer(ID(1), 'd', { at: at(5), result: RESULT, live: false })).toBe(false);
    expect(await claim('e', at(9), at(11))).toBeNull();
  });
  it('a holder who gives it back lets the next one in', async () => {
    const { store } = setup();
    await started(store);
    await store.claim(ID(1), { claimId: 'a', at: at(1), until: at(3), state: 'open' });
    expect(await store.release(ID(1), 'x')).toBe(false);
    expect(await store.release(ID(1), 'a')).toBe(true);
    expect(await store.claim(ID(1), { claimId: 'b', at: at(1), until: at(3), state: 'open' })).not.toBeNull();
  });
  it('an answer empties the box, unless something is left to remove', async () => {
    const { store, rows } = setup();
    for (const n of [1, 2]) { await store.reserve(request(n)); await store.setStarted(ID(n), { ref: `r${n}`, box: 'v1.box', expiresAt: at(60) }); await store.claim(ID(n), { claimId: 'a', at: at(1), until: at(3), state: 'open' }); }
    await store.saveAnswer(ID(1), 'a', { at: at(2), result: RESULT, live: false });
    await store.saveAnswer(ID(2), 'a', { at: at(2), result: RESULT, live: false, cleanup: 'item_not_removed', keepBox: true });
    expect(rows().map(r => [r.link_box, r.cleanup])).toEqual([[null, null], ['v1.box', 'item_not_removed']]);
    expect((await store.openCleanups()).map(r => r.id)).toEqual([ID(2)]);
    await store.claim(ID(2), { claimId: 'b', at: at(4), until: at(6), state: 'finished' });
    expect(await store.saveCleanup(ID(2), 'b', { cleanup: 'token_expired', keepBox: false })).toBe(true);
    expect(rows()[1]).toMatchObject({ link_box: null, cleanup: 'token_expired', claim_id: null });
    expect(await store.openCleanups()).toEqual([]);
  });
});

describe('told', () => {
  it('answered requests wait until somebody was told', async () => {
    const { store, rows } = setup();
    for (const n of [1, 2]) { await started(store, n); await store.claim(ID(n), { claimId: 'a', at: at(1), until: at(3), state: 'open' }); await store.saveAnswer(ID(n), 'a', { at: at(n), result: RESULT, live: false }); }
    await store.reserve(request(3)); await store.finish(ID(3), { at: at(1), code: 'timeout' });   // nothing to tell
    expect((await store.untold()).map(r => r.id)).toEqual([ID(1), ID(2)]);
    expect(await store.setTold(ID(1), at(5))).toBe(true);
    expect(await store.setTold(ID(1), at(6))).toBe(false);
    expect(rows()[0].told_at).toBe(at(5));
    expect((await store.untold()).map(r => r.id)).toEqual([ID(2)]);
  });
  it('a start that failed ends also when its reference was saved after all', async () => {
    const { store, rows } = setup();
    await store.reserve(request(1)); await store.setStarted(ID(1), { ref: 'r', box: 'v1.box', expiresAt: at(60) });
    expect(await store.finish(ID(1), { at: at(1), code: 'query_failed' })).toBe(true);
    expect(rows()[0]).toMatchObject({ state: 'finished', link_box: null, code: 'query_failed', result: null });
  });
});

describe('reading', () => {
  it('by reference within the provider, open ones, and the finished ones of a seller, newest first', async () => {
    const { store } = setup();
    await started(store, 1); await started(store, 2, { at: at(1) });
    expect((await store.findByRef('stripe', 'ref-2')).id).toBe(ID(2));
    expect(await store.findByRef('plaid', 'ref-2')).toBeNull();
    expect((await store.openRequests()).map(r => r.id)).toEqual([ID(1), ID(2)]);
    expect((await store.openFor('SLR-1', 'identity')).id).toBe(ID(1));
    await store.claim(ID(1), { claimId: 'a', at: at(1), until: at(3), state: 'open' });
    await store.saveAnswer(ID(1), 'a', { at: at(2), result: RESULT, live: true });
    await store.reserve(request(3, { sellerId: 'SLR-1', at: at(5) })); await store.finish(ID(3), { at: at(6), code: 'timeout' });
    // a start that failed answered nothing
    expect(await store.latestFor('SLR-1')).toMatchObject([{ id: ID(1), result: RESULT, live: true, answeredAt: at(2), bound: { person: 'slv_x' } }]);
  });
});

describe('failures', () => {
  it('codes only', async () => {
    expect(await codeOf(setup({ migrated: false }).store.latestFor('SLR-1'))).toBe('migration_035_missing');
    const v = setup(); v.state.down = true;
    const error = await v.store.latestFor('SLR-1').catch(e => e);
    expect([error.code, error.message]).toEqual(['query_failed', 'seller_verifications_store: query_failed']);
    const off = createVerificationStore({ db: v.db, isPostgres: () => false });
    expect(await codeOf(off.latestFor('SLR-1'))).toBe('not_postgres');
  });
  it('refuses what is not a request, and a link token as reference', async () => {
    const { store } = setup();
    for (const over of [{ id: 'SLR-1' }, { sellerId: '' }, { check: 'address' }, { provider: null }, { at: 'now' }, { bound: null }, { live: 1 }, { dailyLimit: '5' }]) expect(await codeOf(store.reserve(request(1, over)))).toBe('input_invalid');
    await store.reserve(request(1));
    expect(await codeOf(store.setStarted(ID(1), { ref: 'link-sandbox-invented-0001', box: null, expiresAt: at(60) }))).toBe('input_invalid');
  });
  it('refuses an answer that is not the one to its question', async () => {
    const ask = (rows) => createVerificationStore({ db: { raw: async () => rows, run: async () => ({}) }, isPostgres: () => true });
    for (const rows of [null, [{ n: 1 }], [{ id: ID(1), seller_id: 'SLR-2' }]]) expect(await codeOf(ask(rows).latestFor('SLR-1'))).toBe('not_the_query');
    expect(await codeOf(ask([]).endLost(at(1)))).toBe('not_the_query');
  });
});
