import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';
import { EventStore } from '../events.js';
import { SessionStore } from '../sessions.js';
import { DeviceStore, deviceIdFor } from '../devices.js';
import { IpReputationStore } from '../ip-reputation.js';
import { assertField, isIsoTs } from '../fields.js';

const ev = (i, over = {}) => ({ eventId: `E${i}`, type: 'LOGIN_FAILED', acct: 'A1', ip: '198.19.0.1', deviceId: 'D1', ts: `2026-12-10T10:${String(i).padStart(2, '0')}:00.000Z`, runId: 'R1', ...over });

describe('fields', () => {
  it('validates identifiers and timestamps', () => {
    expect(assertField('sellerId')).toBe('sellerId');
    expect(() => assertField("x' OR 1=1")).toThrow();
    expect(isIsoTs('2026-12-10T10:00:00.000Z')).toBe(true);
    expect(isIsoTs('2026-12-10T10:00:00Z')).toBe(false);
    expect(isIsoTs('2026-13-10T10:00:00.000Z')).toBe(false);
  });
});

describe('EventStore', () => {
  it('counts by account, ip and device inside [since, until) with indexed queries', async () => {
    const db = fakeQueryDb();
    const s = new EventStore({ getDb: () => db, accountField: 'acct' });
    for (let i = 0; i < 6; i++) await s.insert(ev(i));
    await s.insert(ev(7, { type: 'LOGIN_SUCCESS' }));
    await s.insert(ev(8, { acct: 'A2', ip: '198.19.0.2', deviceId: 'D2' }));
    const w = { type: 'LOGIN_FAILED', sinceIso: '2026-12-10T10:01:00.000Z', untilIso: '2026-12-10T10:05:00.000Z' };
    expect(await s.count({ by: 'account', key: 'A1', ...w })).toBe(4);   // minutes 1..4
    expect(await s.count({ by: 'ip', key: '198.19.0.1', ...w })).toBe(4);
    expect(await s.count({ by: 'device', key: 'D2', ...w, untilIso: '2026-12-10T11:00:00.000Z' })).toBe(1);
    expect(db.calls.some(c => c.op === 'getAll')).toBe(false);
    expect(db.calls.find(c => c.op === 'query').where).toBe("data->>'acct' = ? AND data->>'type' = ? AND data->>'ts' >= ? AND data->>'ts' < ?");
  });
  it('lists ordered by ts, by run, and by window with a truncation flag', async () => {
    const db = fakeQueryDb();
    const s = new EventStore({ getDb: () => db, accountField: 'acct' });
    for (const i of [3, 1, 2]) await s.insert(ev(i));
    expect((await s.list({ by: 'account', key: 'A1' })).map(e => e.eventId)).toEqual(['E1', 'E2', 'E3']);
    expect((await s.list({ by: 'account', key: 'A1', order: 'desc', limit: 2 })).map(e => e.eventId)).toEqual(['E3', 'E2']);
    expect((await s.list({ by: 'account', key: 'A1', untilIso: '2026-12-10T10:03:00.000Z' })).map(e => e.eventId)).toEqual(['E1', 'E2']);
    expect((await s.listByRun('R1')).length).toBe(3);
    expect(await s.listWindow({ sinceIso: '2026-12-10T10:02:00.000Z', limit: 1 })).toEqual({ events: [expect.objectContaining({ eventId: expect.any(String) })], truncated: true });
    expect((await s.listWindow({ sinceIso: '2026-12-10T10:02:00.000Z' })).events.map(e => e.eventId)).toEqual(['E2', 'E3']);
  });
  it('F7: an ascending list with a limit returns the LAST rows in ascending order (list and window)', async () => {
    const db = fakeQueryDb();
    const s = new EventStore({ getDb: () => db, accountField: 'acct' });
    for (let i = 0; i < 10; i++) await s.insert(ev(i));
    expect((await s.list({ by: 'account', key: 'A1', limit: 3 })).map(e => e.eventId)).toEqual(['E7', 'E8', 'E9']);
    expect((await s.list({ by: 'account', key: 'A1', limit: 3, order: 'desc' })).map(e => e.eventId)).toEqual(['E9', 'E8', 'E7']);
    const w = await s.listWindow({ sinceIso: '2026-12-10T10:00:00.000Z', limit: 4 });
    expect(w.truncated).toBe(true);
    expect(w.events.map(e => e.eventId)).toEqual(['E6', 'E7', 'E8', 'E9']);
    const rows = await s.listWindow({ sinceIso: '2026-12-10T10:00:00.000Z', limit: 10 });
    expect(rows.truncated).toBe(false);
    expect(rows.events).toHaveLength(10);
  });
  it('listByRun returns every row of a run, past 1000, and get(falsy) skips the db', async () => {
    const db = fakeQueryDb();
    const s = new EventStore({ getDb: () => db, accountField: 'acct' });
    for (let i = 0; i < 2500; i++) await s.insert({ eventId: `R${i}`, type: 'LOGIN_FAILED', acct: 'A1', ts: '2026-12-10T10:00:00.000Z', runId: 'BIG' });
    await s.insert(ev(1, { runId: 'OTHER' }));
    expect((await s.listByRun('BIG')).length).toBe(2500);
    expect((await s.listByRun('OTHER')).length).toBe(1);
    const before = db.calls.length;
    expect(await s.get(undefined)).toBeNull();
    expect(await s.get('')).toBeNull();
    expect(db.calls.length).toBe(before);
  });
  it('rejects an unknown key kind', async () => {
    await expect(new EventStore({ getDb: () => fakeQueryDb() }).count({ by: 'email', key: 'x', type: 'LOGIN_FAILED', sinceIso: 'a', untilIso: 'b' })).rejects.toThrow(/unknown key/);
  });
});

describe('SessionStore', () => {
  it('previous() returns the latest earlier session, excluding the current one', async () => {
    const db = fakeQueryDb();
    const s = new SessionStore({ getDb: () => db, accountField: 'acct' });
    await s.save({ sessionId: 'S1', acct: 'A1', createdAt: '2026-12-10T08:00:00.000Z' });
    await s.save({ sessionId: 'S2', acct: 'A1', createdAt: '2026-12-10T09:00:00.000Z' });
    await s.save({ sessionId: 'S3', acct: 'A1', createdAt: '2026-12-10T10:00:00.000Z' });
    expect((await s.previous('A1', '2026-12-10T10:00:00.000Z', 'S3')).sessionId).toBe('S2');
    expect((await s.previous('A1', '2026-12-10T09:30:00.000Z')).sessionId).toBe('S2');
    expect(await s.previous('A1', '2026-12-10T07:00:00.000Z')).toBeNull();
    expect((await s.listByAccount('A1')).map(x => x.sessionId)).toEqual(['S3', 'S2', 'S1']);
  });
});

describe('DeviceStore', () => {
  it('derives ids by sha256 and grades trust', () => {
    expect(deviceIdFor('A1', 'fp-1')).toMatch(/^[0-9a-f]{64}$/);
    expect(deviceIdFor('A1', 'fp-1')).not.toBe(deviceIdFor('A2', 'fp-1'));
    expect(DeviceStore.trustOf({ loginCount: 0 })).toBe('new');
    expect(DeviceStore.trustOf({ loginCount: 1 })).toBe('known');
    expect(DeviceStore.trustOf({ loginCount: 3 })).toBe('trusted');
  });
  it('listByAccount ranks by lastSeen even past 100 devices (an old-created device seen last stays)', async () => {
    const db = fakeQueryDb();
    const s = new DeviceStore({ getDb: () => db, accountField: 'acct' });
    await s.save({ deviceId: 'OLD', acct: 'A1', lastSeen: '2026-12-01T00:00:00.000Z' });
    for (let i = 0; i < 150; i++) await s.save({ deviceId: `N${i}`, acct: 'A1', lastSeen: `2026-12-05T00:${String(i % 60).padStart(2, '0')}:00.000Z` });
    await s.save({ deviceId: 'OLD', acct: 'A1', lastSeen: '2026-12-11T00:00:00.000Z' });   // upsert: created first, seen last
    const rows = await s.listByAccount('A1', 100);
    expect(rows).toHaveLength(100);
    expect(rows[0].deviceId).toBe('OLD');
  });
  it('saves, gets and lists by account newest first', async () => {
    const db = fakeQueryDb();
    const s = new DeviceStore({ getDb: () => db, accountField: 'acct' });
    await s.save({ deviceId: 'D1', acct: 'A1', lastSeen: '2026-12-10T08:00:00.000Z' });
    await s.save({ deviceId: 'D2', acct: 'A1', lastSeen: '2026-12-10T09:00:00.000Z' });
    expect((await s.get('D1')).acct).toBe('A1');
    expect((await s.listByAccount('A1')).map(d => d.deviceId)).toEqual(['D2', 'D1']);
  });
});

describe('IpReputationStore', () => {
  it('validates network type and abuse score', async () => {
    const db = fakeQueryDb();
    const s = new IpReputationStore({ getDb: () => db });
    await s.save({ ip: '198.19.0.1', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated' });
    expect((await s.get('198.19.0.1')).networkType).toBe('hosting');
    await expect(s.save({ ip: '1.2.3.4', networkType: 'satellite', abuseScore: 1 })).rejects.toThrow(/networkType/);
    await expect(s.save({ ip: '1.2.3.4', networkType: 'vpn', abuseScore: 101 })).rejects.toThrow(/abuseScore/);
  });
});
