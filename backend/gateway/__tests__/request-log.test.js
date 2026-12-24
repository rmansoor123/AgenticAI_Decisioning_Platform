// KYA K1, final review M4: the gateway prints every request path; those of the signed agent ingress carry mandate ids and
// key references, so only their fixed prefix is printed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { readFileSync } from 'fs';
import { logPathOf } from '../request-log.js';

let server; let base; const printed = [];
beforeAll(async () => {
  const app = express();
  app.use((req, res, next) => { res.on('finish', () => printed.push([logPathOf(req), req.path])); next(); });
  const router = express.Router();
  router.use(async (_q, r) => { await new Promise(d => setImmediate(d)); r.json({}); });
  app.use('/api/kya/agent', router);
  app.use('/api/kya', router);
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise(r => server.close(r)));
const pathsFor = async (path, method = 'GET') => { printed.length = 0; await (await fetch(`${base}${path}`, { method })).text(); await new Promise(r => setImmediate(r)); return printed[0]; };

describe('logPathOf', () => {
  it('prints only the fixed prefix of an ingress path, whatever its spelling', async () => {
    for (const p of ['/api/kya/agent/mandates/KMD-ABCDEFGHIJKLMNOP/revoke', '/api/kya/agent/operators/KOP-A/keys/KKY-B/rotate?x=KMD-1', '/API/Kya/AGENT/whoami']) expect((await pathsFor(p, 'POST'))[0]).toBe('/api/kya/agent');
    expect(logPathOf({ originalUrl: 'http://gateway.test/api/kya/agent/mandates/KMD-A/revoke', path: '/mandates/KMD-A/revoke' })).toBe('/api/kya/agent');
  });
  it('prints every other path as before', async () => {
    for (const p of ['/api/kya/status', '/api/kya/agents?limit=5', '/api/kya/agentX/y']) { const [shown, before] = await pathsFor(p); expect(shown).toBe(before); }
    expect(logPathOf({ path: '/x' })).toBe('/x');
  });
  it('is what the gateway prints', () => {
    const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    expect(source).toContain('console.log(`${req.method} ${logPathOf(req)} ${res.statusCode} ${duration}ms`);');
    expect(source).not.toContain('console.log(`${req.method} ${req.path}');
  });
});
