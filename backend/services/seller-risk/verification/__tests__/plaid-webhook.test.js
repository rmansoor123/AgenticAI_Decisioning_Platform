// seller verification Task 1: the signed webhook of Plaid. ES256 only, few key requests, and "could not check" is not "forged".
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { caught, json, NOW } from './helpers/fake-fetch.js';
import { hookBody, KEY, keyReply, makePlaid, plaidError, REF, signed } from './helpers/plaid-harness.js';

const setup = (reply = keyReply()) => makePlaid({ table: { [KEY]: reply } });
const check = (adapter, hook, now = NOW) => adapter.verifyWebhook({ ...hook, now });

describe('verifyWebhook', () => {
  it('asks for the key once', async () => {
    const { adapter, jsonOf } = setup();
    for (let i = 0; i < 3; i++) expect((await check(adapter, signed(hookBody()))).providerRef).toBe(REF);
    expect(jsonOf(KEY)).toEqual([{ key_id: 'invented-key-1' }]);
  });
  it('several at once share one request', async () => {
    const { adapter, calls } = setup();
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(() => check(adapter, signed(hookBody()))));
    expect(calls).toHaveLength(1);
  });
  it('refuses every other alg before a key is asked for', async () => {
    const { adapter, calls } = setup();
    for (const alg of ['none', 'HS256', 'RS256', 'es256', 'ES384', undefined]) expect(await check(adapter, signed(hookBody(), { header: { alg } }))).toBeNull();
    const { headers, rawBody } = signed(hookBody(), { header: { alg: 'HS256' } });
    const head = headers['plaid-verification'].split('.').slice(0, 2).join('.');
    expect(await check(adapter, { rawBody, headers: { 'plaid-verification': `${head}.${createHmac('sha256', 'x').update(head).digest('base64url')}` } })).toBeNull();
    expect(calls).toHaveLength(0);
  });
  it('refuses an old, future or undated token and another body before a key is asked for', async () => {
    const { adapter, calls } = setup();
    expect(await check(adapter, signed(hookBody(), { at: NOW - 301_000 }))).toBeNull();
    expect(await check(adapter, signed(hookBody(), { at: NOW + 120_000 }))).toBeNull();
    for (const claims of [{ iat: undefined }, { iat: 'now' }, { request_body_sha256: 'ab' }, { request_body_sha256: undefined }, { request_body_sha256: '0'.repeat(64) }]) expect(await check(adapter, signed(hookBody(), { claims }))).toBeNull();
    for (const token of ['', 'a.b', 'a.b.c.d', '..', 'x'.repeat(20_000), ['x']]) expect(await check(adapter, { ...signed(hookBody()), headers: { 'plaid-verification': token } })).toBeNull();
    for (const kid of ['', 5, '../x', 'x'.repeat(200)]) expect(await check(adapter, signed(hookBody(), { header: { kid } }))).toBeNull();
    expect(calls).toHaveLength(0);
  });
  it('refuses the signature of another key', async () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    expect(await check(setup().adapter, signed(hookBody(), { key: other }))).toBeNull();
  });
  it('refuses a key that is over', async () => {
    expect(await check(setup(keyReply({ expired_at: NOW / 1000 - 1 })).adapter, signed(hookBody()))).toBeNull();
    expect(await check(setup(keyReply({ expired_at: NOW / 1000 + 60 })).adapter, signed(hookBody()))).not.toBeNull();
  });
  it('an unusable answer, or a refusal that is not in the form of Plaid, is not a refusal and is not remembered', async () => {
    const replies = [...[{ expired_at: 'soon' }, { alg: 'RS256' }, { crv: 'P-384' }, { kty: 'RSA' }, { kid: 'other' }, { use: 'enc' }, { x: 'AA' }].map(keyReply), {}, { key: null }, () => new Response('proxy', { status: 400 }), () => json({}, 404)];
    for (const reply of replies) {
      const { adapter } = setup([reply, keyReply()]);
      expect((await caught(check(adapter, signed(hookBody())))).code).toBe('key_unavailable');
      expect(await check(adapter, signed(hookBody()))).not.toBeNull();
    }
  });
  it('a key that ends while it is remembered counts no longer', async () => {
    const { adapter } = setup(keyReply({ expired_at: NOW / 1000 + 60 }));
    expect(await check(adapter, signed(hookBody()))).not.toBeNull();
    expect(await check(adapter, signed(hookBody(), { at: NOW + 61_000 }), NOW + 61_000)).toBeNull();
  });
  it('a remembered key is asked for again after an hour', async () => {
    const { adapter, calls } = setup();
    await check(adapter, signed(hookBody()));
    await check(adapter, signed(hookBody(), { at: NOW + 3_601_000 }), NOW + 3_601_000);
    expect(calls).toHaveLength(2);
  });
  it('a flood of invented keys makes few calls and does not shut out the known key', async () => {
    const { adapter, calls } = setup([keyReply(), plaidError('INVALID_FIELD')]);
    await check(adapter, signed(hookBody()));
    const answers = [];
    for (let i = 0; i < 40; i++) answers.push(await check(adapter, signed(hookBody(), { header: { kid: `flood-${i}` } })).catch(e => e.code));
    expect(calls.length).toBeLessThanOrEqual(5);
    expect(answers[0]).toBeNull();
    expect(answers.at(-1)).toBe('key_unavailable');
    expect((await check(adapter, signed(hookBody()))).providerRef).toBe(REF);
    // one minute later a new key can be read again
    await check(adapter, signed(hookBody(), { header: { kid: 'flood-new' }, at: NOW + 61_000 }), NOW + 61_000);
    expect(calls.length).toBeLessThanOrEqual(6);
  });
  it('a refused kid is remembered', async () => {
    const { adapter, calls } = setup(plaidError('INVALID_FIELD'));
    for (let i = 0; i < 4; i++) expect(await check(adapter, signed(hookBody()))).toBeNull();
    expect(calls).toHaveLength(1);
  });
  it('a key that cannot be read now is an error, so that the provider sends again; it is not remembered', async () => {
    const { adapter } = setup([() => json({}, 500), keyReply()]);
    expect(await caught(check(adapter, signed(hookBody())))).toMatchObject({ code: 'key_unavailable', message: 'key_unavailable' });
    expect(await check(adapter, signed(hookBody()))).not.toBeNull();
  });
  it('other messages name no request; the event id is a hash and stays the same', async () => {
    const { adapter } = setup();
    const { providerRef, eventId } = await check(adapter, signed(hookBody()));
    expect(providerRef).toBe(REF);
    expect(eventId).toMatch(/^[0-9a-f]{64}$/);
    expect((await check(adapter, signed(hookBody()))).eventId).toBe(eventId);
    for (const over of [{ webhook_code: 'EVENTS' }, { webhook_type: 'ITEM' }, { link_token: 'x' }, { link_token: 'link-sandbox-invented-0001' }]) expect((await check(adapter, signed(hookBody(over)))).providerRef).toBeNull();
    expect(await check(adapter, signed('not json'))).toBeNull();
  });
});
