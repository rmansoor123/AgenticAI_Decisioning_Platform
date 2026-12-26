// seller verification Task 1: Plaid Hosted Link, Auth and Identity Match against the published documentation, with invented answers.
import { describe, it, expect } from 'vitest';
import { createPlaidBank } from '../plaid-bank.js';
import { caught, json, REFERENCE, REQUEST } from './helpers/fake-fetch.js';
import { ACCESS_TOKEN, ach, AUTH, auth, CLIENT_ID, EXCHANGE, flow, LINK, link, makePlaid, MATCH, match, plaidError, PUBLIC_TOKEN, REF, REMOVE, SECRET, START, STATED } from './helpers/plaid-harness.js';

const down = () => json({ error_code: 'INTERNAL_SERVER_ERROR' }, 500);
async function read(over = {}, stated = STATED) {
  const made = makePlaid({ table: flow(over) });
  return { ...made, answer: await made.adapter.fetchResult(REF, stated) };
}
const result = async (over, stated) => (await read(over, stated)).answer;

describe('start', () => {
  const started = { link_token: REF, expiration: '2026-12-27T12:00:00Z', hosted_link_url: 'https://secure.plaid.com/hl/invented' };
  it('sends the documented body and nothing about the seller', async () => {
    const { adapter, calls, jsonOf } = makePlaid({ table: { [START]: started } });
    expect(await adapter.start(REQUEST)).toEqual({ providerRef: REF, url: started.hosted_link_url, expiresAt: '2026-12-27T12:00:00.000Z' });
    expect(jsonOf(START)).toEqual([{
      client_name: 'Seller verification', language: 'en', country_codes: ['US'], user: { client_user_id: REFERENCE }, products: ['auth', 'identity'], webhook: 'https://platform.invented.example/hook',
      hosted_link: { url_lifetime_seconds: 86400, completion_redirect_uri: REQUEST.returnUrl },
    }]);
    expect(calls[0].init.headers).toEqual({ 'content-type': 'application/json', 'plaid-client-id': CLIENT_ID, 'plaid-secret': SECRET });
  });
  it('refuses an answer that is not a link of this environment', async () => {
    for (const over of [{ link_token: 'link-sandbox-invented-0001' }, { link_token: null }, { hosted_link_url: undefined }, { hosted_link_url: 'https://plaid.com.evil.example/x' }]) {
      expect((await caught(makePlaid({ table: { [START]: { ...started, ...over } } }).adapter.start(REQUEST))).code).toBe('answer_invalid');
    }
  });
  it('refuses an unknown environment or a missing key', () => {
    const fetch = async () => {};
    for (const environment of ['development', undefined, 'constructor']) expect(() => createPlaidBank({ clientId: 'c', secret: 's', environment, fetch })).toThrow('environment_unknown');
    expect(() => createPlaidBank({ clientId: 'c', environment: 'sandbox', fetch })).toThrow('key_missing');
  });
});

describe('the answer', () => {
  it('both numbers and an owner name confirm; the item is removed', async () => {
    const { answer, keys, jsonOf } = await read();
    expect(answer).toMatchObject({ state: 'done', outcome: 'confirmed', reason: 'verified', facts: { accountFound: true, ownershipMatch: true, nameScore: 95 }, cleanup: null });
    expect(keys()).toEqual([LINK, EXCHANGE, AUTH, MATCH, REMOVE]);
    expect(jsonOf(MATCH)).toEqual([{ access_token: ACCESS_TOKEN, user: { legal_name: 'Ann Invented' } }]);
    expect(JSON.stringify(answer)).not.toMatch(/access-|public-|1111222233/);
  });
  it.each([[100, 'confirmed', 'verified'], [85, 'confirmed', 'verified'], [84.99, 'unknown', 'not_answered'], [70, 'unknown', 'not_answered'], [69.9, 'contradicted', 'mismatch'], [0, 'contradicted', 'mismatch'], [null, 'unknown', 'not_answered'], [101, 'unknown', 'not_answered'], ['95', 'unknown', 'not_answered']])('score %s: %s / %s', async (score, outcome, reason) => {
    expect(await result({ [MATCH]: match(score) })).toMatchObject({ state: 'done', outcome, reason });
  });
  it('the company may be the holder: a second call with its name', async () => {
    const { answer, jsonOf } = await read({ [MATCH]: [match(5), match(97)] });
    expect(answer).toMatchObject({ outcome: 'confirmed', facts: { nameScore: 97 } });
    expect(jsonOf(MATCH).map(b => b.user.legal_name)).toEqual(['Ann Invented', 'Invented Crates Ltd']);
  });
  it('no mismatch while one of the two names has no score, or cannot be read', async () => {
    expect(await result({ [MATCH]: [match(5), match(null)] })).toMatchObject({ outcome: 'unknown', reason: 'not_answered' });
    expect(await result({ [MATCH]: match(5) }, { ...STATED, personName: '李 安' })).toMatchObject({ outcome: 'unknown', reason: 'not_supported' });
    expect(await result({ [MATCH]: match(5) }, { ...STATED, businessName: undefined })).toMatchObject({ outcome: 'contradicted' });
  });
  it('a score of another account does not count', async () => {
    expect(await result({ [MATCH]: match(99, 'acc-9') })).toMatchObject({ outcome: 'unknown', reason: 'not_answered' });
  });
  it('signs and spaces in the stated numbers do not matter', async () => {
    expect(await result({}, { ...STATED, routingNumber: '0000-00000', accountNumber: ' 1111 222233 ' })).toMatchObject({ outcome: 'confirmed' });
    expect(await result({}, { ...STATED, accountNumber: 1111222233 })).toMatchObject({ outcome: 'confirmed' });
  });
  it('only other accounts are a mismatch, and no name is asked for', async () => {
    const { answer, keys } = await read({ [AUTH]: auth(ach({ account: '9999888877' }), ach({ account: '9999888866', account_id: 'acc-2' })) });
    expect(answer).toMatchObject({ outcome: 'contradicted', reason: 'mismatch', facts: { accountFound: false } });
    expect(keys()).toEqual([LINK, EXCHANGE, AUTH, REMOVE]);
  });
  it('a substitute number is never a mismatch, nor a match', async () => {
    for (const flag of [true, undefined]) {
      expect(await result({ [AUTH]: auth(ach({ account: '9999888877', is_tokenized_account_number: flag })) })).toMatchObject({ outcome: 'unknown', reason: 'not_supported' });
      expect(await result({ [AUTH]: auth(ach({ is_tokenized_account_number: flag })) })).toMatchObject({ outcome: 'unknown', reason: 'not_supported' });
    }
  });
  it('the same account number under another code, or with other leading zeros, is a doubt', async () => {
    expect(await result({ [AUTH]: auth(ach({ routing: '888888888' })) })).toMatchObject({ outcome: 'unknown', reason: 'not_answered' });
    expect(await result({ [AUTH]: auth(ach({ account: '001111222233' })) })).toMatchObject({ outcome: 'unknown', reason: 'not_answered' });
  });
  it('the code for wires is a code of the same account', async () => {
    expect(await result({}, { ...STATED, routingNumber: '999999999' })).toMatchObject({ outcome: 'confirmed' });
  });
  it('no US number at all is not supported', async () => {
    expect(await result({ [AUTH]: auth() })).toMatchObject({ outcome: 'unknown', reason: 'not_supported' });
    expect(await result({ [AUTH]: plaidError('NO_AUTH_ACCOUNTS') })).toMatchObject({ outcome: 'unknown', reason: 'not_supported' });
  });
  it('nothing stated to compare with: unknown, and the item is removed all the same', async () => {
    for (const stated of [null, {}, { ...STATED, accountNumber: ' - ' }, { ...STATED, personName: 'N/A', businessName: null }]) {
      const { answer, keys } = await read({}, stated);
      expect(answer).toMatchObject({ state: 'done', outcome: 'unknown', reason: 'not_provided' });
      expect(keys().at(-1)).toBe(REMOVE);
    }
  });
});

describe('sessions', () => {
  const links = (over, expiration = '2026-12-27T12:00:00Z') => ({ expiration, link_sessions: [{ finished_at: '2026-12-26T11:59:00Z', exit: { error: null }, results: null, ...over }] });
  it('an attempt that was left may be repeated until the link ends', async () => {
    expect(await result({ [LINK]: links({}) })).toMatchObject({ state: 'pending' });
    expect(await result({ [LINK]: links({ finished_at: null }) })).toMatchObject({ state: 'pending' });
    expect(await result({ [LINK]: links({}, '2026-12-26T11:00:00Z') })).toMatchObject({ state: 'done', outcome: 'unknown', reason: 'not_answered' });
  });
  it('a link that Plaid no longer knows is over', async () => {
    expect(await result({ [LINK]: plaidError('INVALID_LINK_TOKEN') })).toMatchObject({ state: 'failed', code: 'reference_expired', retry: false });
  });
  it('several banks: each item is read and removed, one that fits is enough', async () => {
    const { answer, keys } = await read({ [LINK]: link('public-1', 'public-2'), [AUTH]: [auth(ach({ account: '9999888877' })), auth(ach())] });
    expect(answer).toMatchObject({ outcome: 'confirmed' });
    expect(keys().filter(k => k === REMOVE)).toHaveLength(2);
  });
  it('a bank that could not be read keeps the other from being a mismatch', async () => {
    expect(await result({ [LINK]: link('public-1', 'public-2'), [AUTH]: [auth(ach({ account: '9999888877' })), down] })).toMatchObject({ outcome: 'unknown', reason: 'unavailable' });
  });
  it('the same token twice is one item; more than five are not opened, and that is said', async () => {
    expect((await read({ [LINK]: link('public-1', 'public-1') })).keys().filter(k => k === EXCHANGE)).toHaveLength(1);
    const { answer, keys } = await read({ [LINK]: link(...[1, 2, 3, 4, 5, 6].map(n => `public-${n}`)) });
    expect(keys().filter(k => k === EXCHANGE)).toHaveLength(5);
    expect(answer.cleanup).toBe('item_not_removed');
  });
});

describe('failures after the exchange', () => {
  it('the item is removed and the answer is unknown, never a finding', async () => {
    for (const over of [{ [AUTH]: down }, { [MATCH]: down }, { [MATCH]: [match(5), down] }, { [AUTH]: {} }, { [AUTH]: { numbers: { ach: 'x' } } }, { [MATCH]: {} }, { [AUTH]: plaidError('INSTITUTION_DOWN') }]) {
      const { answer, keys } = await read(over);
      expect(answer).toMatchObject({ state: 'failed', outcome: 'unknown', reason: 'unavailable', retry: false, cleanup: null });
      expect(keys().at(-1)).toBe(REMOVE);
    }
  });
  it('a removal that fails once is tried again; one that keeps failing is reported beside the answer', async () => {
    const once = await read({ [REMOVE]: [down, { request_id: 'r' }] });
    expect(once.answer).toMatchObject({ outcome: 'confirmed', cleanup: null });
    const never = await read({ [REMOVE]: down });
    expect(never.answer).toMatchObject({ state: 'done', outcome: 'confirmed', cleanup: 'item_not_removed' });
    expect(never.keys().filter(k => k === REMOVE)).toHaveLength(3);
    expect(await result({ [REMOVE]: plaidError('ITEM_NOT_FOUND') })).toMatchObject({ outcome: 'confirmed', cleanup: null });
  });
  it('an exchange that fails leaves an item behind and says so', async () => {
    const { answer, keys } = await read({ [EXCHANGE]: down });
    expect(answer).toMatchObject({ state: 'failed', code: 'unavailable', retry: true, cleanup: 'item_not_removed' });
    expect(keys()).toEqual([LINK, EXCHANGE]);
    expect(await result({ [EXCHANGE]: plaidError('INVALID_PUBLIC_TOKEN') })).toMatchObject({ state: 'failed', code: 'token_expired', retry: false, cleanup: 'item_not_removed' });
    expect(await result({ [EXCHANGE]: { access_token: null } })).toMatchObject({ state: 'failed', code: 'answer_invalid', cleanup: 'item_not_removed' });
  });
});

describe('forget and close', () => {
  it('exchanges once more to remove what was left', async () => {
    const { adapter, keys } = makePlaid({ table: flow() });
    expect(await adapter.forget(REF)).toEqual({ ok: true, code: null });
    expect(keys()).toEqual([LINK, EXCHANGE, REMOVE]);
    expect(await makePlaid({ table: flow({ [REMOVE]: down }) }).adapter.forget(REF)).toEqual({ ok: false, code: 'item_not_removed' });
    expect(await makePlaid({ table: flow({ [EXCHANGE]: plaidError('INVALID_PUBLIC_TOKEN') }) }).adapter.forget(REF)).toEqual({ ok: false, code: 'token_expired' });
  });
  it('a link cannot be closed early', async () => {
    const { adapter, calls } = makePlaid();
    expect(await adapter.close(REF)).toEqual({ ok: false, code: 'not_supported' });
    expect(calls).toHaveLength(0);
  });
});

it('PUBLIC_TOKEN and ACCESS_TOKEN go to Plaid only in a body, never in an address', async () => {
  const { calls } = await read();
  for (const c of calls) expect(c.key + c.search).not.toMatch(new RegExp(`${PUBLIC_TOKEN}|${ACCESS_TOKEN}`));
});
