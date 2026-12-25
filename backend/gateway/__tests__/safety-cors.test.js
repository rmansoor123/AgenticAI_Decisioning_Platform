import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cors from 'cors';
import { isTrustSafetyPath, isMessagingPath, isAtoSecurityPath, isPaymentsRiskPath, isKyaIngressPath, isKyaPath, safetyCorsDelegate } from '../safety-cors.js';

describe('isTrustSafetyPath', () => {
  it('matches the safety API case-insensitively', () => {
    for (const p of ['/api/trust-safety', '/api/trust-safety/status', '/API/Trust-Safety/status']) expect(isTrustSafetyPath(p)).toBe(true);
  });
  it('does not match lookalikes or other routes', () => {
    for (const p of ['/api/trust-safetyX', '/api/health']) expect(isTrustSafetyPath(p)).toBe(false);
  });
});

describe('isMessagingPath (A3)', () => {
  it('matches the messaging API only', () => {
    for (const p of ['/api/messaging', '/api/messaging/conversations', '/API/Messaging/personas']) expect(isMessagingPath(p)).toBe(true);
    for (const p of ['/api/messagingX', '/api/messages']) expect(isMessagingPath(p)).toBe(false);
  });
});

describe('safety CORS delegate', () => {
  let server, base;
  beforeAll(() => {
    const app = express();
    app.use(cors(safetyCorsDelegate(['http://ui.test'])));
    app.get('/api/trust-safety/status', (_q, r) => r.json({}));
    app.get('/api/health', (_q, r) => r.json({}));
    app.get('/api/messaging/personas', (_q, r) => r.json({}));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server.close());
  const acao = async (path, origin, method = 'GET') => (await fetch(base + path, { method, headers: { Origin: origin } })).headers.get('access-control-allow-origin');

  it('withholds ACAO from foreign origins on any casing', async () => {
    expect(await acao('/API/TRUST-SAFETY/status', 'http://evil.test')).toBeNull();
    expect(await acao('/API/TRUST-SAFETY/status', 'http://evil.test', 'OPTIONS')).toBeNull();
  });
  it('echoes an allowed origin', async () => {
    expect(await acao('/API/TRUST-SAFETY/status', 'http://ui.test')).toBe('http://ui.test');
  });
  it('restricts the messaging API like the safety API (A3)', async () => {
    expect(await acao('/api/messaging/personas', 'http://evil.test')).toBeNull();
    expect(await acao('/api/messaging/personas', 'http://ui.test')).toBe('http://ui.test');
  });
  it('keeps other routes open', async () => {
    expect(await acao('/api/health', 'http://evil.test')).toBe('*');
  });
  it('allows the per-reviewer token header on trust-safety preflights (plan e Task 4)', async () => {
    const r = await fetch(base + '/api/trust-safety/status', { method: 'OPTIONS', headers: { Origin: 'http://ui.test', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-safety-reviewer-token' } });
    expect(String(r.headers.get('access-control-allow-headers')).toLowerCase()).toContain('x-safety-reviewer-token');
  });
});

describe('ATO security API CORS (ATO-1 R9)', () => {
  let server, base;
  beforeAll(() => {
    const app = express();
    app.use(cors(safetyCorsDelegate(['http://ui.test'])));
    app.get('/api/ato/security/status', (_q, r) => r.json({}));
    app.get('/api/ato/stats', (_q, r) => r.json({}));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server.close());
  const acao = async (path, origin) => (await fetch(base + path, { headers: { Origin: origin } })).headers.get('access-control-allow-origin');

  it('isAtoSecurityPath matches only the security sub-API', () => {
    for (const p of ['/api/ato/security', '/api/ato/security/sellers', '/API/ATO/Security/events']) expect(isAtoSecurityPath(p)).toBe(true);
    for (const p of ['/api/ato', '/api/ato/stats', '/api/ato/securityX']) expect(isAtoSecurityPath(p)).toBe(false);
  });
  it('restricts the security API to the UI origins and leaves the legacy ATO routes open', async () => {
    expect(await acao('/api/ato/security/status', 'http://evil.test')).toBeNull();
    expect(await acao('/api/ato/security/status', 'http://ui.test')).toBe('http://ui.test');
    expect(await acao('/api/ato/stats', 'http://evil.test')).toBe('*');
  });
});

describe('isPaymentsRiskPath (Payments P1)', () => {
  it('matches the payments risk API only', () => {
    for (const p of ['/api/payments/risk', '/api/payments/risk/status', '/API/Payments/Risk/checkouts']) expect(isPaymentsRiskPath(p)).toBe(true);
    for (const p of ['/api/payments/riskX', '/api/payment', '/api/payments']) expect(isPaymentsRiskPath(p)).toBe(false);
  });
  it('the delegate restricts its origin and allows the admin token header', () => {
    let opts;
    safetyCorsDelegate(['http://ui.test'])({ path: '/api/payments/risk/status' }, (_e, o) => { opts = o; });
    expect(opts).toMatchObject({ origin: ['http://ui.test'], allowedHeaders: expect.arrayContaining(['X-Safety-Admin-Token']) });
  });
});

describe('KYA CORS (plan K1 ruling 18)', () => {
  let server, base;
  beforeAll(async () => {
    const app = express();
    app.use(cors(safetyCorsDelegate(['http://ui.test'])));
    app.get('/api/kya/status', (_q, r) => r.json({}));
    app.get('/api/kya/agent/whoami', (_q, r) => r.json({}));
    server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => new Promise(r => server.close(r)));
  const acao = async (path, origin, method = 'GET') => (await fetch(base + path, { method, headers: { Origin: origin } })).headers.get('access-control-allow-origin');

  it('matches the KYA paths only', () => {
    expect(isKyaIngressPath('/api/kya/agent/checkout')).toBe(true);
    expect(isKyaIngressPath('/API/KYA/AGENT')).toBe(true);
    expect(isKyaIngressPath('/api/kya/status')).toBe(false);
    expect(isKyaPath('/api/kya/status')).toBe(true);
    expect(isKyaPath('/api/kyax')).toBe(false);
  });
  it('the ingress sends no CORS headers even to an allowed origin; /api/kya echoes only allowed origins', async () => {
    expect(await acao('/api/kya/agent/whoami', 'http://ui.test')).toBeNull();
    expect(await acao('/api/kya/agent/whoami', 'http://ui.test', 'OPTIONS')).toBeNull();
    expect(await acao('/api/kya/status', 'http://ui.test')).toBe('http://ui.test');
    expect(await acao('/api/kya/status', 'http://evil.test')).toBeNull();
  });
});
