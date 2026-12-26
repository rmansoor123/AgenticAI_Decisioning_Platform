// seller verification Task 1: the one way out. Fixed host, time and size limits, no redirect, codes only.
import { describe, it, expect } from 'vitest';
import { createCaller } from '../http.js';
import { caught } from './helpers/fake-fetch.js';

const HOST = 'https://sandbox.plaid.com';
const caller = (fetch, over = {}) => createCaller({ host: HOST, fetch, timeoutMs: 30, ...over });
const get = { method: 'GET', path: '/x' };

describe('createCaller', () => {
  it('knows four hosts and no other', () => {
    for (const host of ['https://plaid.com', 'http://api.stripe.com', 'https://api.stripe.com.evil.example', undefined]) expect(() => createCaller({ host, fetch: async () => {} })).toThrow('host_not_allowed');
  });
  it('a path cannot lead to another host', async () => {
    let called = 0;
    const call = caller(async () => { called++; return new Response('{}'); });
    for (const path of ['//evil.example/x', 'https://evil.example', '@evil.example', '/\\evil.example', undefined]) expect((await caught(call({ method: 'GET', path }))).code).toBe('host_not_allowed');
    expect(called).toBe(0);
  });
  it('gives the object that was sent', async () => {
    expect(await caller(async () => new Response('{"a":1}'))(get)).toEqual({ a: 1 });
  });
  it('names each way to fail', async () => {
    const codeFor = async (fetch) => (await caught(caller(fetch)(get))).code;
    const status = (n) => async () => new Response('{}', { status: n });
    expect(await codeFor(() => new Promise(() => {}))).toBe('timeout');
    expect(await codeFor(async () => { throw new TypeError('x'); })).toBe('unavailable');
    expect(await codeFor(async () => new Response('[1]'))).toBe('unavailable');
    expect(await codeFor(async () => new Response('{'))).toBe('unavailable');
    expect(await codeFor(status(301))).toBe('redirect_refused');
    expect([await codeFor(status(400)), await codeFor(status(401)), await codeFor(status(403)), await codeFor(status(404)), await codeFor(status(409)), await codeFor(status(429)), await codeFor(status(500))])
      .toEqual(['request_refused', 'key_refused', 'key_refused', 'not_found', 'unavailable', 'rate_limited', 'unavailable']);
  });
  it('the limit counts for the body too, and aborts the request', async () => {
    let signal;
    const slow = async (_url, init) => { signal = init.signal; return new Response(new ReadableStream({ start() {} })); };
    expect((await caught(caller(slow)(get))).code).toBe('timeout');
    expect(signal.aborted).toBe(true);
  });
  it('stops reading a body that is too large', async () => {
    let sent = 0;
    const endless = async () => new Response(new ReadableStream({ pull(c) { sent++; c.enqueue(new Uint8Array(1000)); } }));
    expect((await caught(caller(endless, { maxBytes: 5000 })(get))).code).toBe('answer_too_large');
    expect(sent).toBeLessThan(20);
  });
  it('translates only the refusals it was told about', async () => {
    const call = caller(async () => new Response('{"error_code":"KNOWN","error_message":"Ann Invented"}', { status: 400 }), { refusals: { KNOWN: 'token_expired' }, refusalOf: b => b.error_code });
    expect(await caught(call(get))).toMatchObject({ code: 'token_expired', message: 'token_expired' });
    const other = caller(async () => new Response('{"error_code":"toString"}', { status: 400 }), { refusals: { KNOWN: 'token_expired' }, refusalOf: b => b.error_code });
    expect((await caught(other(get))).code).toBe('request_refused');
  });
});

describe('until', () => {
  it('ends a call before its own limit, and makes none when it is over', async () => {
    let called = 0;
    const call = createCaller({ host: HOST, fetch: () => { called++; return new Promise(() => {}); }, timeoutMs: 10_000 });
    expect((await caught(call({ ...get, until: performance.now() + 20 }))).code).toBe('timeout');
    expect((await caught(call({ ...get, until: performance.now() - 1 }))).code).toBe('timeout');
    expect(called).toBe(1);
  });
});
