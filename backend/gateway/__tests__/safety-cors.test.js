import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cors from 'cors';
import { isTrustSafetyPath, isMessagingPath, safetyCorsDelegate } from '../safety-cors.js';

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
