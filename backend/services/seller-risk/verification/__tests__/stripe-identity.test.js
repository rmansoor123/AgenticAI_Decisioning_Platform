// seller verification Task 1: Stripe Identity against its published documentation, with invented answers.
import { describe, it, expect } from 'vitest';
import { createStripeIdentity } from '../stripe-identity.js';
import { caught, json, NOW, REFERENCE, REQUEST } from './helpers/fake-fetch.js';
import { CANCEL, event, KEYS, makeStripe, READ, REDACT, REF, session, signed, START, STATED, verified } from './helpers/stripe-harness.js';

const read = (body, stated = STATED, options = {}) => makeStripe({ table: { [READ]: body }, ...options }).adapter.fetchResult(REF, stated);
const closed = (code) => session({ status: 'canceled', last_error: { code, reason: 'Ann Invented' } });
const open = (code) => session({ last_error: { code, reason: 'Ann Invented' } });

describe('start', () => {
  it('sends the documented form and nothing about the seller', async () => {
    const { adapter, calls } = makeStripe({ table: { [START]: session() } });
    expect(await adapter.start(REQUEST)).toEqual({ providerRef: REF, url: 'https://verify.stripe.com/start/invented', expiresAt: '2026-12-28T12:00:00.000Z' });
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      type: 'document', client_reference_id: REFERENCE, return_url: REQUEST.returnUrl, 'options[document][require_matching_selfie]': 'true', 'options[document][require_live_capture]': 'true',
    });
    expect(calls[0].init.headers).toEqual({
      authorization: `Basic ${Buffer.from(`${KEYS.live}:`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded', 'stripe-version': '2026-12-16.endive', 'idempotency-key': `seller-verify-${REFERENCE}`,
    });
  });
  it('without a return address', async () => {
    const { adapter, calls } = makeStripe({ table: { [START]: session() } });
    await adapter.start({ reference: REFERENCE, simulated: false });
    expect(calls[0].body).not.toContain('return_url');
  });
  it('refuses an answer that is not the session asked for', async () => {
    for (const over of [{ id: 'cus_1' }, { client_reference_id: 'other' }, { livemode: false }, { url: 'https://evil.example/x' }, { url: 'http://verify.stripe.com/x' }, { url: 'https://xstripe.com/x' }, { url: null }]) {
      expect((await caught(makeStripe({ table: { [START]: session(over) } }).adapter.start(REQUEST))).code).toBe('answer_invalid');
    }
  });
  it('refuses a key that is none', () => {
    for (const secretKey of ['pk_live_invented0000', '', undefined]) expect(() => createStripeIdentity({ secretKey, fetch: async () => {} })).toThrow('key_invalid');
  });
});

describe('fetchResult', () => {
  it('reads the session with its verified name', async () => {
    const { adapter, calls } = makeStripe({ table: { [READ]: verified('Ann', 'Invented') } });
    expect(await adapter.fetchResult(REF, STATED)).toMatchObject({ outcome: 'confirmed', reason: 'verified', facts: { documentVerified: true, nameMatch: true } });
    expect(new URLSearchParams(calls[0].search).getAll('expand[]')).toEqual(['verified_outputs']);
  });
  it('another name is a mismatch, a name that cannot be compared is unknown', async () => {
    expect(await read(verified('Berta', 'Fictional'))).toMatchObject({ outcome: 'contradicted', reason: 'mismatch', facts: { nameMatch: false } });
    expect(await read(verified('安', '李'))).toMatchObject({ outcome: 'unknown', reason: 'not_supported' });
    for (const personName of [undefined, '', 'N/A', 'Invented Crates Ltd']) expect(await read(verified('Berta', 'Fictional'), { ...STATED, personName })).toMatchObject({ outcome: 'unknown', reason: 'not_provided' });
    expect(await read(verified('Berta', 'Fictional'), undefined)).toMatchObject({ outcome: 'contradicted' });
    expect(await read(verified('Berta', 'Fictional'), null)).toMatchObject({ outcome: 'unknown', reason: 'not_provided' });
  });
  it.each([
    ['Invented Crates Ltd', 'Invented Crates Limited'], ['Invented Crates', 'Invented Crates Ltd'], ['Acme Trading LLC', undefined], ['Acme Trading L.L.C.', null], ['INVENTED-CRATES GmbH & Co. KG', 'Other'], ['Invented Crates', 'The Invented Crates, Inc.'], ['Crates S.A.', undefined],
  ])('the company "%s" (business %s) in the person field is not another person', async (personName, businessName) => {
    expect(await read(verified('Ann', 'Invented'), { personName, businessName })).toMatchObject({ outcome: 'unknown', reason: 'not_provided', facts: { nameMatch: null } });
  });
  it('a company with the name of the person does not confirm the person', async () => {
    expect(await read(verified('Ann', 'Invented'), { personName: 'Invented Ann LLC' })).toMatchObject({ outcome: 'unknown', reason: 'not_provided' });
  });
  it('a surname that looks like a legal form still confirms', async () => {
    for (const surname of ['Co', 'Sas', 'Spa']) expect(await read(verified('Ann', surname), { personName: `Ann ${surname}`, businessName: 'Invented Crates Ltd' })).toMatchObject({ outcome: 'confirmed' });
    for (const personName of ['Invented Crates SAS', 'Invented Crates S.p.A.']) expect(await read(verified('Ann', 'Fictional'), { personName })).toMatchObject({ outcome: 'unknown', reason: 'not_provided' });
  });
  it('a person beside a company is still compared', async () => {
    expect(await read(verified('Berta', 'Fictional'), { personName: 'Ann Invented', businessName: 'Invented Crates Ltd' })).toMatchObject({ outcome: 'contradicted', reason: 'mismatch' });
  });
  it('a sole trader who trades under their own name is confirmed', async () => {
    expect(await read(verified('Ann', 'Invented'), { personName: 'Ann Invented', businessName: 'Ann Invented' })).toMatchObject({ outcome: 'confirmed' });
  });
  it('verified without a name (redacted) is unknown', async () => {
    for (const verified_outputs of [null, undefined, {}, { first_name: null, last_name: null }]) expect(await read(session({ status: 'verified', verified_outputs }))).toMatchObject({ state: 'done', outcome: 'unknown', reason: 'unavailable' });
  });
  it('the present state of a session that is still open', async () => {
    expect(await read(session({ status: 'processing' }))).toMatchObject({ state: 'pending' });
    expect(await read(session())).toMatchObject({ state: 'pending' });
  });
  it.each(['document_unverified_other', 'document_expired', 'selfie_face_mismatch', 'selfie_manipulated', 'selfie_unverified_other', 'id_number_mismatch'])('%s: pending while open, not_verified once closed', async (code) => {
    expect(await read(open(code))).toMatchObject({ state: 'pending', outcome: null });
    expect(await read(closed(code))).toMatchObject({ state: 'done', outcome: 'contradicted', reason: 'not_verified', facts: { documentVerified: false } });
  });
  it.each([
    ['consent_declined', 'not_answered'], ['under_supported_age', 'not_supported'], ['country_not_supported', 'not_supported'], ['document_type_not_supported', 'not_supported'], ['document_type_not_allowed', 'not_supported'],
    ['selfie_document_missing_photo', 'not_supported'], ['id_number_unverified_other', 'not_answered'], ['id_number_insufficient_document_data', 'not_answered'], ['address_mismatch', 'not_answered'],
    ['a_code_of_tomorrow', 'not_answered'], ['constructor', 'not_answered'], [undefined, 'not_answered'],
  ])('%s is never a finding: pending while open, unknown once closed', async (code, reason) => {
    expect(await read(open(code))).toMatchObject({ state: 'pending', outcome: null });
    expect(await read(closed(code))).toMatchObject({ state: 'done', outcome: 'unknown', reason });
  });
  it('closed without an attempt is not answered', async () => {
    expect(await read(session({ status: 'canceled' }))).toMatchObject({ state: 'done', outcome: 'unknown', reason: 'not_answered' });
  });
  it('a live key with an answer that is not live, and the other way round, confirms nothing', async () => {
    for (const livemode of [false, undefined, 'true']) expect(await read(verified('Ann', 'Invented', { livemode }))).toMatchObject({ outcome: 'unknown', reason: 'simulated_source', live: false });
    expect(await read(verified('Ann', 'Invented', { livemode: true }), STATED, { live: false })).toMatchObject({ outcome: 'unknown', reason: 'simulated_source', live: false });
  });
  it('another session, or a status of tomorrow, is no answer', async () => {
    expect(await read(verified('Ann', 'Invented', { id: 'vs_invented0000002' }))).toMatchObject({ state: 'failed', code: 'answer_invalid' });
    expect(await read(session({ status: 'half_verified' }))).toMatchObject({ state: 'failed', outcome: 'unknown', code: 'answer_invalid' });
  });
  it('a session that does not exist need not be asked for again', async () => {
    expect(await read(() => json({ error: { code: 'resource_missing' } }, 404))).toMatchObject({ state: 'failed', code: 'not_found', retry: false });
  });
});

describe('close and forget', () => {
  it('cancels, redacts', async () => {
    const { adapter, keys } = makeStripe({ table: { [CANCEL]: session({ status: 'canceled' }), [REDACT]: session() } });
    expect(await adapter.close(REF)).toEqual({ ok: true, code: null });
    expect(await adapter.forget(REF)).toEqual({ ok: true, code: null });
    expect(keys()).toEqual([CANCEL, REDACT]);
  });
  it('says when it was refused', async () => {
    expect(await makeStripe({ table: { [CANCEL]: () => json({ error: { code: 'x' } }, 400) } }).adapter.close(REF)).toEqual({ ok: false, code: 'request_refused' });
  });
});

describe('verifyWebhook', () => {
  const { adapter } = makeStripe();
  const check = (hook) => adapter.verifyWebhook({ ...hook, now: NOW });
  const header = (hook) => hook.headers['stripe-signature'];
  it('any v1 counts, v0 does not', async () => {
    const hook = signed(event()), good = header(hook), v1 = good.split('v1=')[1], t = good.split(',')[0];
    expect(await check({ ...hook, headers: { 'stripe-signature': `${t},v1=${'0'.repeat(64)},v1=${v1},v0=abc` } })).toEqual({ providerRef: REF, eventId: 'evt_invented1' });
    for (const bad of [`${t},v0=${v1}`, `v1=${v1}`, t, `t=x,v1=${v1}`, `${t},v1=zz`, `${t},t=1,v1=${v1}`, 'x'.repeat(10_000), [good]]) expect(await check({ ...hook, headers: { 'stripe-signature': bad } })).toBeNull();
  });
  it('another secret, or none at all, is no signature', async () => {
    expect(await check(signed(event(), { secret: 'whsec_other_invented' }))).toBeNull();
    const none = makeStripe({ webhookSecret: undefined }).adapter;
    expect(await none.verifyWebhook({ ...signed(event(), { secret: 'undefined' }), now: NOW })).toBeNull();
    expect(await makeStripe({ webhookSecret: '' }).adapter.verifyWebhook({ ...signed(event(), { secret: '' }), now: NOW })).toBeNull();
  });
  it('a signed event about something else names no request', async () => {
    for (const over of [{ type: 'charge.succeeded' }, { data: null }, { data: { object: { id: 'cus_1' } } }]) expect(await check(signed(event(over)))).toEqual({ providerRef: null, eventId: 'evt_invented1' });
    expect(await check(signed(event({ id: 5 })))).toBeNull();
    expect(await check(signed('not json'))).toBeNull();
  });
  it('makes no call', async () => {
    const { adapter: own, calls } = makeStripe();
    await own.verifyWebhook({ ...signed(event()), now: NOW });
    expect(calls).toHaveLength(0);
  });
});
