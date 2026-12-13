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
    const empty = createMailpitClient({ fetchImpl: vi.fn(async (url, init = {}) => (String(url).includes('tag%3A') ? ok({ messages: [] }) : String(url).includes('search') ? ok({ messages: [{ ID: 'm9' }] }) : ok(null))) });
    expect(await empty.deleteRun('SIM-3-N', { recipients: ['a@example.test'] })).toEqual({ deleted: 1, error: null });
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
    expect('mailpit' in await cleanupRun({ getDb: () => db, runId: 'SIM-3-M' })).toBe(false);
  });
});
