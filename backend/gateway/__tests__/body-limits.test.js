import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { mountJsonParsers } from '../body-limits.js';

const MB = 1024 * 1024;
const B64_8MIB = Math.ceil((8 * MB) / 3) * 4; // 11,184,812 chars
let server, base;

beforeAll(async () => {
  const app = express();
  mountJsonParsers(app);
  const echo = (req, res) => res.json({ chars: String(req.body?.data ?? '').length });
  app.post('/api/listing/listings/:listingId/images', echo);
  app.post('/api/onboarding/id-verification', echo);
  app.post('/api/other', echo);
  for (const p of ['/api/kya/agentx', '/api/kya/operators']) app.post(p, echo);
  app.post('/api/kya/agent/checkout', (req, res) => res.json({ raw: Buffer.isBuffer(req.body), bytes: Buffer.isBuffer(req.body) ? req.body.length : -1 }));
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise(r => server.close(r)));

/** A JSON body of `bytes` total bytes. */
const body = (bytes) => JSON.stringify({ data: 'A'.repeat(bytes - 11) });
const post = (path, bytes) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(bytes) });

describe('route-scoped JSON body limits', () => {
  it('accepts a 9 MB body on every route', async () => {
    for (const p of ['/api/listing/listings/L1/images', '/api/onboarding/id-verification', '/api/other']) {
      expect((await post(p, 9 * MB)).status, p).toBe(200);
    }
  });
  it('accepts a base64 8 MiB image (~11.2 MB body) on the image and ID routes only', async () => {
    const bytes = B64_8MIB + 200;
    expect(B64_8MIB).toBe(11184812);
    const img = await post('/api/listing/listings/L1/images', bytes);
    expect(img.status).toBe(200);
    expect((await img.json()).chars).toBe(bytes - 11);
    expect((await post('/api/onboarding/id-verification', 2 * B64_8MIB + 400)).status).toBe(200);
    expect((await post('/api/other', bytes)).status).toBe(413);
  });
  it('rejects 13 MB on the image route and 24 MB on ID verification', async () => {
    expect((await post('/api/listing/listings/L1/images', 13 * MB)).status).toBe(413);
    expect((await post('/api/onboarding/id-verification', 24 * MB)).status).toBe(413);
  });
  it('the global 10 MB limit still applies to other routes', async () => {
    expect((await post('/api/other', 10 * MB + 1024)).status).toBe(413);
  });
});

describe('KYA ingress body (plan K1 ruling 18)', () => {
  it('reaches the handler as raw bytes (Content-Digest needs them) and is limited to 16 KiB with a codes-only 413', async () => {
    const ok = await post('/api/kya/agent/checkout', 2000);
    expect(await ok.json()).toEqual({ raw: true, bytes: 2000 });
    const big = await post('/api/kya/agent/checkout', 17 * 1024);
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ verdict: 'invalid', codes: ['body_too_large'] });
    expect((await post('/api/other', 2000)).status).toBe(200);   // JSON elsewhere unchanged
  });
  it('is limited to its own path, in any casing; malformed JSON reaches the verifier as it was sent', async () => {
    for (const p of ['/api/kya/agentx', '/api/kya/operators']) expect(await (await post(p, 20 * 1024)).json(), p).toEqual({ chars: 20 * 1024 - 11 });
    expect(await (await post('/API/KYA/Agent/checkout', 100)).json()).toEqual({ raw: true, bytes: 100 });
    const broken = await fetch(`${base}/api/kya/agent/checkout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":' });
    expect(await broken.json()).toEqual({ raw: true, bytes: 5 });
    expect((await fetch(`${base}/api/other`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":' })).status).toBe(400);
  });
});
