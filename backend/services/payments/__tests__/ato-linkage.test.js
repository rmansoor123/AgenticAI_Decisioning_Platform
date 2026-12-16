// Ruling 9: ATO linkage = the IP appeared on an ATO auth event scored high in the previous 7 days. Read-only; fail-open.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { AtoLinkage } from '../ato-linkage.js';

const TS = '2026-12-10T12:00:00.000Z';
const ev = (id, ip, ts, band) => ({ eventId: id, sellerId: 'SLR-X', type: 'LOGIN_SUCCESS', ip, ts, score: band ? { value: 80, band } : null });

describe('AtoLinkage', () => {
  it('links only a high-band event on the same IP inside the 7-day window before the checkout', async () => {
    const db = fakeQueryDb();
    await db.insert('auth_events', 'event_id', 'A1', ev('A1', '198.19.0.1', '2026-12-08T00:00:00.000Z', 'high'));
    await db.insert('auth_events', 'event_id', 'A2', ev('A2', '198.19.0.2', '2026-12-08T00:00:00.000Z', 'grey'));
    await db.insert('auth_events', 'event_id', 'A3', ev('A3', '198.19.0.3', '2026-12-01T00:00:00.000Z', 'high'));   // older than 7 days
    await db.insert('auth_events', 'event_id', 'A4', ev('A4', '198.19.0.4', '2026-12-10T13:00:00.000Z', 'high'));   // after the checkout
    const l = new AtoLinkage({ getDb: () => db });
    const linked = async (ip) => (await l.check({ ip, ts: TS })).linked;
    expect([await linked('198.19.0.1'), await linked('198.19.0.2'), await linked('198.19.0.3'), await linked('198.19.0.4'), await linked('100.72.0.1')]).toEqual([true, false, false, false, false]);
    expect(db.calls.filter(c => c.op !== 'query' && c.op !== 'insert')).toEqual([]);
    expect(db.calls.filter(c => c.op === 'insert' && c.table !== 'auth_events')).toEqual([]);   // never writes
    expect(l.status()).toMatchObject({ linkageChecked: 5, linkageLinked: 1, linkageFailures: 0 });
  });
  it('an unreadable auth_events is fail-open: null, counted by code, never thrown', async () => {
    const l = new AtoLinkage({ getDb: () => ({ query: async () => { throw Object.assign(new Error('relation "auth_events" does not exist password=x'), { code: '42P01' }); } }) });
    expect(await l.check({ ip: '198.19.0.1', ts: TS })).toBeNull();
    expect(l.status()).toMatchObject({ linkageFailures: 1, linkageLastFailureCode: '42P01' });
    expect(JSON.stringify(l.status())).not.toContain('password');
  });
  it('no IP -> null without a read', async () => {
    const db = fakeQueryDb();
    expect(await new AtoLinkage({ getDb: () => db }).check({ ip: null, ts: TS })).toBeNull();
    expect(db.calls).toEqual([]);
  });
  it('bounds ts in every query and never returns or exposes the raw IP', async () => {
    const db = fakeQueryDb();
    await db.insert('auth_events', 'event_id', 'A1', ev('A1', '198.19.0.1', '2026-12-08T00:00:00.000Z', 'high'));
    const l = new AtoLinkage({ getDb: () => db });
    const r = await l.check({ ip: '198.19.0.1', ts: TS });
    expect(r).toEqual({ linked: true });
    for (const q of db.calls.filter(c => c.op === 'query')) expect(q.where).toMatch(/data->>'ts' >= \? AND data->>'ts' < \?/);
    expect(JSON.stringify(l.status())).not.toContain('198.19');
  });
});
