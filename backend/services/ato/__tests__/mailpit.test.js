// Plan ATO-3 rulings 17, 23: the Mailpit client (loopback only) finds a run's messages by their tag and deletes them; a
// failure is reported, never thrown; cleanupRun deletes the run's messages after its rows (with a recipient fallback).
// Amendment: an empty id list never reaches Mailpit (DELETE /api/v1/messages with an empty body wipes the whole mailbox).
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createMailpitClient } from '../notifications/mailpit.js';
import { runTagFor } from '../notifications/notifier.js';
import { cleanupRun } from '../simulator/cleanup.js';

const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
describe('Mailpit client', () => {
  it('refuses a non-loopback host', () => {
    expect(() => createMailpitClient({ baseUrl: 'http://mail.example.com:8025' })).toThrow(/loopback/);
  });
  it('deleteRun searches the run tag, deletes the found ids, and falls back to recipients when the tag finds nothing', async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init = {}) => {
      calls.push([init.method || 'GET', String(url), init.body ?? null]);
      if (String(url).includes(encodeURIComponent(`tag:${runTagFor('SIM-3-M')}`))) return ok({ messages: [{ ID: 'm1' }, { ID: 'm2' }] });
      if (String(url).includes('search')) return ok({ messages: [{ ID: 'm9' }] });
      return ok(null);
    });
    const mp = createMailpitClient({ baseUrl: 'http://127.0.0.1:8025', fetchImpl });
    expect(await mp.deleteRun('SIM-3-M')).toEqual({ deleted: 2, error: null });
    expect(calls.at(-1)).toEqual(['DELETE', 'http://127.0.0.1:8025/api/v1/messages', JSON.stringify({ IDs: ['m1', 'm2'] })]);
    const calls2 = [];
    const empty = createMailpitClient({ fetchImpl: vi.fn(async (url, init = {}) => {
      calls2.push([init.method || 'GET', String(url), init.body ?? null]);
      if (String(url).includes('tag%3A')) return ok({ messages: [] });
      if (String(url).includes('search')) return ok({ messages: [{ ID: 'm9', To: [{ Address: 'a@example.test' }], Tags: [] }] });
      return ok(null);
    }) });
    expect(await empty.deleteRun('SIM-3-N', { recipients: ['a@example.test'] })).toEqual({ deleted: 1, error: null });
    expect(calls2.some(([, u]) => u.includes(encodeURIComponent('to:"a@example.test"')))).toBe(true);
    expect(calls2.at(-1)).toEqual(['DELETE', 'http://127.0.0.1:8025/api/v1/messages', JSON.stringify({ IDs: ['m9'] })]);
  });
  it('accepts Mailpit\'s real DELETE answer, a text/plain "ok" body (16b live finding: JSON-parsing it threw SyntaxError)', async () => {
    const fetchImpl = vi.fn(async (url, init = {}) => {
      if ((init.method || 'GET') === 'DELETE') return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }), text: async () => 'ok' };
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ messages: [{ ID: 'm1' }] }) };
    });
    const mp = createMailpitClient({ fetchImpl });
    expect(await mp.deleteRun('SIM-3-P')).toEqual({ deleted: 1, error: null });
  });
  it('never issues a request for an empty id list or a run with no matches (an empty DELETE wipes the whole mailbox)', async () => {
    const fetchImpl = vi.fn(async () => ok({ messages: [] }));
    const mp = createMailpitClient({ fetchImpl });
    expect(await mp.deleteIds([])).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await mp.deleteRun('SIM-3-Z', { recipients: ['a@example.test'] })).toEqual({ deleted: 0, error: null });
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(0);   // it searched (tag, then recipient) ...
    expect(fetchImpl.mock.calls.every(([, init = {}]) => (init.method || 'GET') === 'GET')).toBe(true);   // ... but never deleted
  });
  it('the recipient fallback validates recipients, matches the exact To address and spares other runs\' messages', async () => {
    const bad = vi.fn(async () => ok({ messages: [] }));
    const mp = createMailpitClient({ fetchImpl: bad });
    await mp.deleteRun('SIM-3-V', { recipients: ['', 'a b', 'x"y@example.test', 'evil@gmail.com'] });
    expect(bad.mock.calls.every(([u]) => String(u).includes('tag%3A'))).toBe(true);   // only the tag search ran
    expect(bad.mock.calls.every(([, init = {}]) => (init.method || 'GET') === 'GET')).toBe(true);
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('tag%3A')) return ok({ messages: [] });
      return ok({ messages: [
        { ID: 'other-run', To: [{ Address: 'a@example.test' }], Tags: [runTagFor('SIM-9-OTHER')] },
        { ID: 'wrong-to', To: [{ Address: 'b@example.test' }], Tags: [] }
      ] });
    });
    const res = await createMailpitClient({ fetchImpl }).deleteRun('SIM-3-V', { recipients: ['a@example.test'] });
    expect(res).toEqual({ deleted: 0, error: null });
    expect(fetchImpl.mock.calls.every(([, init = {}]) => (init.method || 'GET') === 'GET')).toBe(true);
  });
  it('a full last page is reported as truncated, ids are filtered to strings, fetch refuses redirects', async () => {
    const full = Array.from({ length: 500 }, (_, i) => ({ ID: `p${i}` }));
    const fetchImpl = vi.fn(async (url, _init = {}) => (String(url).includes('search') ? ok({ messages: full }) : ok(null)));
    const res = await createMailpitClient({ fetchImpl }).deleteRun('SIM-3-T');
    expect(res.error).toBe('mailpit_truncated');
    expect(res.deleted).toBe(500);
    expect(fetchImpl.mock.calls[0][1].redirect).toBe('error');
    const f2 = vi.fn(async () => ok(null));
    expect(await createMailpitClient({ fetchImpl: f2 }).deleteIds(['', null, 7])).toBe(0);
    expect(f2).not.toHaveBeenCalled();
  });
  it('a Mailpit failure is reported by code, never thrown', async () => {
    const mp = createMailpitClient({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) });
    expect(await mp.deleteRun('SIM-3-X')).toEqual({ deleted: 0, error: 'mailpit_http_503' });
  });
  it('cleanupRun deletes the run\'s Mailpit messages after its rows, passing the run\'s recipients', async () => {
    const db = fakeQueryDb();
    await db.insert('seller_notifications', 'notification_id', 'NTF-1', { notificationId: 'NTF-1', recipient: 'slr-1@example.test', runId: 'SIM-3-M', simulated: true });
    const mailbox = { deleteRun: vi.fn(async () => ({ deleted: 1, error: null })) };
    const res = await cleanupRun({ getDb: () => db, runId: 'SIM-3-M', mailbox });
    expect(mailbox.deleteRun).toHaveBeenCalledWith('SIM-3-M', { recipients: ['slr-1@example.test'] });
    expect(res).toMatchObject({ seller_notifications: 1, mailpit: { deleted: 1, error: null } });
    const odd = await cleanupRun({ getDb: () => db, runId: 'SIM-3-M', mailbox: { deleteRun: async () => null } });
    expect(odd.mailpit).toEqual({ deleted: 0, error: 'mailpit_bad_result' });
    const thrown = await cleanupRun({ getDb: () => db, runId: 'SIM-3-M', mailbox: { deleteRun: async () => { throw Object.assign(new Error('x'), { code: 'boom' }); } } });
    expect(thrown.mailpit).toEqual({ deleted: 0, error: 'boom' });
    expect('mailpit' in await cleanupRun({ getDb: () => db, runId: 'SIM-3-M' })).toBe(false);
  });
});
