// seller verification Task 3: the webhook route over real HTTP on a free local port, behind the parsers and the CORS rule of the gateway.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import express from 'express';
import cors from 'cors';
import { mountJsonParsers } from '../../../../gateway/body-limits.js';
import { logPathOf } from '../../../../gateway/request-log.js';
import { safetyCorsDelegate } from '../../../../gateway/safety-cors.js';
import { createVerificationRuntime } from '../boot.js';
import { createVerificationWebhookRouter, WEBHOOK_BASE } from '../ingress.js';
import { sellerDb } from './helpers/seller-db.js';

const ENV = { PAYMENTS_HASH_KEY: 'ab'.repeat(32), SELLER_VERIFY_IDENTITY: 'stripe', SELLER_VERIFY_STRIPE_KEY: 'sk_live_invented0001', SELLER_VERIFY_STRIPE_WEBHOOK_SECRET: 'whsec_invented0001', SELLER_VERIFY_LIVE: 'true' };
const state = { service: null };
let server, base, printed, logged;
beforeAll(async () => {
  const app = express();
  app.use(cors(safetyCorsDelegate(['http://ui.test'])));
  mountJsonParsers(app);
  app.use((req, res, next) => { res.on('finish', () => printed.push(logPathOf(req))); next(); });
  app.use(WEBHOOK_BASE, createVerificationWebhookRouter({ getService: () => (typeof state.service === 'function' ? state.service() : state.service) }));
  app.use((_req, res) => res.status(404).json({ error: 'Endpoint not found' }));
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise(resolve => { server.close(resolve); }));
beforeEach(() => {
  printed = []; logged = []; state.service = null;
  for (const k of Object.keys(ENV)) vi.stubEnv(k, '');
  for (const m of ['log', 'info', 'warn', 'error']) vi.spyOn(console, m).mockImplementation((...a) => { logged.push(a.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const send = async (path, { method = 'POST', body, headers = {} } = {}) => {
  const r = await fetch(base + path, { method, body, headers: { 'content-type': 'application/json', origin: 'http://ui.test', ...headers } });
  const text = await r.text();
  return { status: r.status, body: text && JSON.parse(text), cors: r.headers.get('access-control-allow-origin') };
};
const STRIPE = `${WEBHOOK_BASE}/stripe`;
const answering = (answer) => ({ handleWebhook: vi.fn(async () => answer) });

describe('off', () => {
  it('404 with a code for every method, provider and body, and nothing is logged', async () => {
    for (const [path, options] of [[STRIPE, { body: '{}' }], [STRIPE, { body: '{"a":' }], [STRIPE, {}], [`${WEBHOOK_BASE}/other`, { body: 'x' }], [STRIPE, { method: 'GET' }], [STRIPE, { body: 'x'.repeat(70 * 1024) }], [STRIPE, { body: gzipSync('{}'), headers: { 'content-encoding': 'gzip' } }]]) {
      expect(await send(path, options)).toEqual({ status: 404, body: { code: 'off' }, cors: null });
    }
    expect(logged).toEqual([]);
  });
});

describe('on', () => {
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
  it('hands over the bytes as they were sent, also of broken JSON and of no body', async () => {
    state.service = answering({ http: 200, code: 'answered' });
    for (const body of ['{"a": 1}', '{"a":', undefined]) {
      expect(await send(STRIPE, { body, headers: { 'stripe-signature': 't=1,v1=x' } })).toEqual({ status: 200, body: { code: 'answered' }, cors: null });
      const got = state.service.handleWebhook.mock.lastCall[0];
      expect([got.provider, got.headers['stripe-signature'], Buffer.isBuffer(got.rawBody), got.rawBody.toString()]).toEqual(['stripe', 't=1,v1=x', true, body ?? '']);
    }
  });
  it('takes 64 KiB, refuses more and refuses a compressed body', async () => {
    state.service = answering({ http: 200, code: 'answered' });
    expect((await send(STRIPE, { body: 'x'.repeat(64 * 1024) })).status).toBe(200);
    expect(await send(STRIPE, { body: 'x'.repeat(64 * 1024 + 1) })).toEqual({ status: 413, body: { code: 'body_too_large' }, cors: null });
    expect(await send(STRIPE, { body: gzipSync('{}'), headers: { 'content-encoding': 'gzip' } })).toEqual({ status: 400, body: { code: 'body_unreadable' }, cors: null });
    expect(state.service.handleWebhook).toHaveBeenCalledTimes(1);
  });
  it('sends the status of the service; a code of the inside becomes "unavailable" and is logged once', async () => {
    for (const [http, code] of [[400, 'signature_invalid'], [200, 'unknown_reference'], [503, 'still_reading'], [503, 'busy'], [404, 'off']]) {
      state.service = answering({ http, code });
      expect(await send(STRIPE, { body: '{}' })).toMatchObject({ status: http, body: { code } });
    }
    expect(logged).toEqual([]);
    state.service = answering({ http: 503, code: 'migration_035_missing' });
    for (let i = 0; i < 2; i++) expect(await send(STRIPE, { body: '{}' })).toMatchObject({ status: 503, body: { code: 'unavailable' } });
    expect(logged).toEqual(['[SellerVerification] webhook not taken: migration_035_missing']);
  });
  it('a crash is a 503 without its words', async () => {
    state.service = () => { throw new Error('ann invented'); };
    expect(await send(STRIPE, { body: '{}' })).toMatchObject({ status: 503, body: { code: 'unavailable' } });
    expect(logged.join()).not.toMatch(/ann/);
  });
  it('another method, a longer path and one that cannot be decoded', async () => {
    state.service = answering({ http: 200, code: 'answered' });
    expect(await send(STRIPE, { method: 'GET' })).toMatchObject({ status: 404, body: { code: 'route_unknown' } });
    expect(await send(STRIPE, { method: 'OPTIONS' })).toMatchObject({ status: 404, cors: null });
    expect(await send(`${STRIPE}/x`, { body: '{}' })).toMatchObject({ status: 404 });
    expect(await send(`${WEBHOOK_BASE}/%E0`, { body: '{}' })).toEqual({ status: 400, body: { code: 'route_unknown' }, cors: null });
    expect(state.service.handleWebhook).not.toHaveBeenCalled();
  });
  it('JSON elsewhere is parsed as before', async () => {
    const broken = await fetch(`${base}/api/seller-verification/other`, { method: 'POST', body: '{"a":', headers: { 'content-type': 'application/json' } });
    expect(broken.status).toBe(400);
    expect(await send('/api/seller-verification/webhookx', { body: '{}' })).toMatchObject({ status: 404, cors: '*' });
  });
});

describe('with the real service', () => {
  it('a signed message stores the answer; a wrong signature does nothing; no body, header or reference is logged', async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    const t = sellerDb();
    t.put('SLR-1', { name: 'Ann Invented', documentNumber: 'P94837201', businessName: 'Invented Crates Ltd' });
    const provider = async (_url, { method, body }) => new Response(JSON.stringify({ id: 'vs_invented0001', livemode: true, ...(method === 'POST'
      ? { url: 'https://verify.stripe.com/start/invented', client_reference_id: new URLSearchParams(body).get('client_reference_id') } : { status: 'verified', verified_outputs: { first_name: 'Ann', last_name: 'Invented' } }) }));
    state.service = createVerificationRuntime({ env: ENV, getDb: () => t.db, fetch: provider, isPostgres: () => true }).service;
    expect((await state.service.start({ sellerId: 'SLR-1', check: 'identity' })).status).toBe('started');
    const signed = (id, secret = ENV.SELLER_VERIFY_STRIPE_WEBHOOK_SECRET) => {
      const body = JSON.stringify({ id: 'evt_1', type: 'identity.verification_session.verified', data: { object: { id } } }, null, 2), at = Math.floor(Date.now() / 1000);
      return { body, headers: { 'stripe-signature': `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}` } };
    };
    expect(await send(STRIPE, signed('vs_invented0001', 'whsec_other000001'))).toMatchObject({ status: 400, body: { code: 'signature_invalid' } });
    expect(t.rows()[0].state).toBe('open');
    expect(await send(STRIPE, signed('vs_invented0009'))).toMatchObject({ status: 200, body: { code: 'unknown_reference' } });
    expect(await send(STRIPE, signed('vs_invented0001'))).toMatchObject({ status: 200, body: { code: 'answered' } });
    expect(await send(STRIPE, signed('vs_invented0001'))).toMatchObject({ status: 200, body: { code: 'already_answered' } });
    expect(JSON.parse(t.rows()[0].result)).toMatchObject({ outcome: 'confirmed' });
    expect(await send(`${WEBHOOK_BASE}/plaid`, signed('vs_invented0001'))).toMatchObject({ status: 404, body: { code: 'off' } });
    expect(logged).toEqual([]);
    expect(new Set(printed)).toEqual(new Set([WEBHOOK_BASE]));
  });
});

describe('the gateway', () => {
  const read = (file) => readFileSync(new URL(`../../../../gateway/${file}`, import.meta.url), 'utf8');
  it('mounts the raw parser before every JSON parser and the route before the 404 handler', () => {
    const limits = read('body-limits.js'), server = read('server.js');
    expect(limits.indexOf('app.use(WEBHOOK_BASE, ...verificationRawBodyParsers())')).toBeGreaterThan(0);
    expect(limits.indexOf('app.use(WEBHOOK_BASE, ')).toBeLessThan(limits.indexOf('express.json('));
    const mount = server.indexOf('\napp.use(WEBHOOK_BASE, createVerificationWebhookRouter({ getService: () => sellerVerification.service() }));');
    expect(mount).toBeGreaterThan(server.indexOf('\nmountJsonParsers(app);'));
    expect(mount).toBeLessThan(server.indexOf("error: 'Endpoint not found'"));
  });
});
