/**
 * Governance API tests (plan e; extended by Tasks 6, 8, 9, 10). Unit scope: stub runtimes only, no live DB writes.
 * Integration constraint (F7): the phase-a integration suite toggles containment modes and the kill switch on the
 * live store, writing about 13 permanent audit entries per run. Accepted.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server;
let base;
const TOKEN = 'unit-admin-token';
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });

export const baseRuntime = (extra = {}) => ({ registry: { list: () => [], get: () => null }, controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [], getDb: () => ({}), ...extra });
const get = async (p, admin = false) => { const r = await fetch(`${base}${p}`, { headers: admin ? { 'X-Safety-Admin-Token': TOKEN } : {} }); return { status: r.status, body: await r.json() }; };

describe('audit API (plan e Task 3)', () => {
  const entries = [{ seq: 2, type: 'control.kill_switch', actor: 'alice', summary: { on: true, reason: 'storm' } }, { seq: 1, type: 'policy.created', actor: 'bob', summary: {} }];
  const audit = {
    status: () => ({ enabled: true, appended: 2, failed: 0, retries: 0 }),
    verify: vi.fn(async () => ({ ok: true, count: 2, headSeq: 2, headHash: 'a'.repeat(64), firstBreak: null, checkedAt: 'x' })),
    list: vi.fn(async () => entries)
  };

  it('status and verify are open (counts, seqs, hashes); without an audit log they say disabled', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    expect((await get('/governance/audit/status')).body.data).toMatchObject({ enabled: true, appended: 2, failed: 0 });
    expect((await get('/governance/audit/verify')).body.data).toMatchObject({ ok: true, headSeq: 2, firstBreak: null });
    setSafetyRuntime(baseRuntime({ audit: null }));
    expect((await get('/governance/audit/status')).body.data).toEqual({ enabled: false, reason: 'apply migration 021' });
    expect((await get('/governance/audit/verify')).status).toBe(503);
  });

  it('entries need the admin read token (actor names and reasons) and pass validated filters', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    expect((await get('/governance/audit')).status).toBe(401);
    const r = await get('/governance/audit?limit=5&beforeSeq=10&type=control.kill_switch', true);
    expect(r.body.data.map(e => e.seq)).toEqual([2, 1]);
    expect(audit.list).toHaveBeenLastCalledWith({ limit: 5, beforeSeq: 10, type: 'control.kill_switch' });
    await get('/governance/audit?beforeSeq=abc&type=DROP%20TABLE', true);
    expect(audit.list).toHaveBeenLastCalledWith({ limit: 50, beforeSeq: null, type: null });
  });

  it('a missing audit table answers 503 with the migration hint', async () => {
    setSafetyRuntime(baseRuntime({ audit: { ...audit, verify: async () => { throw Object.assign(new Error('relation "safety_audit_log" does not exist'), { code: '42P01' }); } } }));
    const r = await get('/governance/audit/verify');
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/migration 021/);
  });

  it('offers no audit mutation route', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const r = await fetch(`${base}/governance/audit`, { method, headers: { 'X-Safety-Admin-Token': TOKEN, 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}' });
      expect(r.status).toBe(404);
    }
  });
});
