import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { planRun } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';
import { reportRun } from '../simulator/report.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { ATO_TABLES, PREVENTION_TABLES, NOTIFICATION_TABLES, SHARED_RUN_TABLES, CAMPAIGN_TABLES } from '../tables.js';

const COUNTRIES = ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX'];
const journalRule = { table: 'account_change_journal', allowDelete: (d) => d.simulated === true };
function seededDb(n = 12) {
  const db = fakeQueryDb({ appendOnly: [journalRule] });
  const m = new Map();
  for (let i = 0; i < n; i++) m.set(`SLR-R${i}`, { data: { sellerId: `SLR-R${i}`, country: COUNTRIES[i % 10] } });
  db.tables.set('sellers', m);
  return db;
}
const ANCHOR = Date.parse('2026-12-12T10:00:00.000Z');
const plan = (runId, sellers, over = {}) => planRun({ runId, seed: 3, sellers, anchorMs: ANCHOR, minutes: 30, historyDays: 6, ...over });
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);

describe('selectSellers', () => {
  it('picks deterministically among sellers without an identity row (one uncleaned run per seller)', async () => {
    const db = seededDb();
    const a = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    expect(a).toHaveLength(8);
    expect(a[0]).toEqual({ sellerId: expect.stringMatching(/^SLR-R\d+$/), country: expect.any(String) });
    expect(await selectSellers({ getDb: () => db, count: 8, seed: 1 })).toEqual(a);
    expect((await selectSellers({ getDb: () => db, count: 8, seed: 2 })).map(s => s.sellerId)).not.toEqual(a.map(s => s.sellerId));
    await db.insert('seller_identities', 'seller_id', a[0].sellerId, { sellerId: a[0].sellerId, runId: 'OTHER' });
    expect((await selectSellers({ getDb: () => db, count: 11, seed: 1 })).map(s => s.sellerId)).not.toContain(a[0].sellerId);
    await expect(selectSellers({ getDb: () => db, count: 12, seed: 1 })).rejects.toMatchObject({ code: 'not_enough_sellers' });
  });
  it('ignores malformed seller ids and duplicate rows', async () => {
    const db = seededDb(8);
    db.tables.get('sellers').set('bad', { data: { sellerId: "x' OR 1=1", country: 'US' } });
    db.tables.get('sellers').set('dup', { data: { sellerId: 'SLR-R0', country: 'US' } });
    const all = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    expect(new Set(all.map(s => s.sellerId)).size).toBe(8);
    await expect(selectSellers({ getDb: () => db, count: 9, seed: 1 })).rejects.toMatchObject({ code: 'not_enough_sellers' });
  });
});

describe('writeRun and cleanupRun (R2)', () => {
  it('writes identities, shared IP reputation and labels, produces in ts order, and cleanup removes exactly that run', async () => {
    const db = seededDb();
    const sellers = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    const p = plan('SIM-3-A', sellers);
    const produced = [];
    expect(await writeRun({ plan: p, getDb: () => db, produce: async (topic, key, value) => { produced.push({ topic, key, id: value.eventId, ts: value.ts }); } })).toEqual({ produced: p.events.length });
    expect(produced.map(x => x.id)).toEqual(p.events.map(e => e.eventId));
    expect(produced.every((x, i) => x.topic === 'auth.events' && x.key === p.events[i].sellerId)).toBe(true);
    expect(produced.every((x, i) => i === 0 || produced[i - 1].ts <= x.ts)).toBe(true);   // ts order (ingestion relies on it)
    expect(rows(db, 'seller_identities')).toHaveLength(8);
    expect(rows(db, 'ato_ground_truth')).toHaveLength(p.labels.length);
    expect(rows(db, 'ip_reputation').length).toBe(p.ipReputation.length);
    expect(rows(db, 'ip_reputation').every(r => r.runIds.includes('SIM-3-A') && r.simulated === true)).toBe(true);

    // what ingestion would have written for this run, plus a second run sharing one IP
    const ev = p.events[0];
    await db.insert('auth_events', 'event_id', ev.eventId, { ...ev, runId: 'SIM-3-A' });
    await db.insert('auth_sessions', 'session_id', 'SES-X', { sessionId: 'SES-X', runId: 'SIM-3-A' });
    await db.insert('auth_devices', 'device_id', 'DEV-X', { deviceId: 'DEV-X', runId: 'SIM-3-A' });
    await db.insert('account_change_journal', 'entry_id', 'JRN-X', { entryId: 'JRN-X', runId: 'SIM-3-A', simulated: true });
    const shared = rows(db, 'ip_reputation')[0];
    await db.insert('ip_reputation', 'ip', shared.ip, { ...shared, runIds: ['SIM-3-A', 'SIM-9-B'] });
    await db.insert('auth_events', 'event_id', 'AEV-OTHER', { eventId: 'AEV-OTHER', runId: 'SIM-9-B' });
    await db.insert('ato_ground_truth', 'label_id', 'GT-OTHER', { labelId: 'GT-OTHER', runId: 'SIM-9-B' });

    const before = await countRunRows({ getDb: () => db, runId: 'SIM-3-A' });
    expect(before).toEqual({ auth_events: 1, auth_sessions: 1, auth_devices: 1, account_change_journal: 1, seller_identities: 8, ato_ground_truth: p.labels.length, ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0, seller_notifications: 0, ato_campaigns: 0, safety_labels: 0, risk_events: 0, cases: 0, ip_reputation: p.ipReputation.length });
    const res = await cleanupRun({ getDb: () => db, runId: 'SIM-3-A' });
    expect(res).toEqual({ auth_events: 1, auth_sessions: 1, auth_devices: 1, account_change_journal: 1, seller_identities: 8, ato_ground_truth: p.labels.length, ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0, seller_notifications: 0, ato_campaigns: 0, safety_labels: 0, risk_events: 0, cases: 0, ip_reputation: { deleted: p.ipReputation.length - 1, detached: 1 } });
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'SIM-3-A' })).every(n => n === 0)).toBe(true);
    expect(rows(db, 'ip_reputation')).toEqual([expect.objectContaining({ ip: shared.ip, runIds: ['SIM-9-B'], runId: 'SIM-9-B' })]);
    expect(rows(db, 'auth_events').map(e => e.eventId)).toEqual(['AEV-OTHER']);   // other runs untouched
    expect(rows(db, 'ato_ground_truth').map(e => e.labelId)).toEqual(['GT-OTHER']);
    expect(rows(db, 'sellers')).toHaveLength(12);
    // the sellers are free again
    expect(await selectSellers({ getDb: () => db, count: 12, seed: 1 })).toHaveLength(12);
  });

  it('cleanup is exhaustive: thousands of rows per table, none left behind (no 1000-row truncation)', async () => {
    const db = seededDb();
    const runId = 'SIM-5-BIG';
    for (let i = 0; i < 2600; i++) await db.insert('auth_events', 'event_id', `AEV-${i}`, { eventId: `AEV-${i}`, runId });
    for (let i = 0; i < 1500; i++) await db.insert('auth_sessions', 'session_id', `SES-${i}`, { sessionId: `SES-${i}`, runId });
    for (let i = 0; i < 1200; i++) await db.insert('account_change_journal', 'entry_id', `JRN-${i}`, { entryId: `JRN-${i}`, runId, simulated: true });
    for (let i = 0; i < 1300; i++) await db.insert('ip_reputation', 'ip', `10.0.${i >> 8}.${i & 255}`, { ip: `10.0.${i >> 8}.${i & 255}`, runIds: [runId], runId });
    for (let i = 0; i < 1100; i++) await db.insert('ip_reputation', 'ip', `10.9.${i >> 8}.${i & 255}`, { ip: `10.9.${i >> 8}.${i & 255}`, runIds: ['SIM-0-KEEP', runId], runId: 'SIM-0-KEEP' });
    expect(await countRunRows({ getDb: () => db, runId })).toMatchObject({ auth_events: 2600, auth_sessions: 1500, account_change_journal: 1200, ip_reputation: 2400 });
    const res = await cleanupRun({ getDb: () => db, runId });
    expect(res).toMatchObject({ auth_events: 2600, auth_sessions: 1500, account_change_journal: 1200, ip_reputation: { deleted: 1300, detached: 1100 } });
    expect(Object.values(await countRunRows({ getDb: () => db, runId })).every(n => n === 0)).toBe(true);
    expect(db.tables.get('auth_events').size).toBe(0);
    expect(db.tables.get('ip_reputation').size).toBe(1100);
    expect(rows(db, 'ip_reputation').every(r => r.runIds.length === 1 && r.runIds[0] === 'SIM-0-KEEP')).toBe(true);
  });

  it('covers every identity table and ground truth', () => {
    expect(RUN_TABLES.map(([t]) => t).sort()).toEqual(['account_change_journal', 'ato_actions', 'ato_campaigns', 'ato_ground_truth', 'ato_payout_holds', 'auth_devices', 'auth_events', 'auth_sessions', 'cases', 'kill_chain_states', 'risk_events', 'safety_labels', 'seller_identities', 'seller_notifications', 'step_up_challenges']);
  });

  it('refuses a malformed run id; a non-simulated journal row stops cleanup before anything is deleted', async () => {
    const db = fakeQueryDb({ appendOnly: ['account_change_journal'] });   // no simulated-row exception
    await expect(cleanupRun({ getDb: () => db, runId: "x' OR 1=1" })).rejects.toThrow(/invalid runId/);
    await expect(countRunRows({ getDb: () => db, runId: "x' OR 1=1" })).rejects.toThrow(/invalid runId/);
    await db.insert('auth_events', 'event_id', 'AEV-Y', { eventId: 'AEV-Y', runId: 'SIM-1-C' });
    await db.insert('account_change_journal', 'entry_id', 'JRN-Y', { entryId: 'JRN-Y', runId: 'SIM-1-C', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-1-C' })).rejects.toThrow(/append-only/);
    expect(db.tables.get('auth_events').size).toBe(1);   // nothing deleted
  });

  it('fails loudly (cleanup_stuck) when a row survives its delete', async () => {
    const db = seededDb();
    await db.insert('auth_devices', 'device_id', 'DEV-S', { deviceId: 'DEV-S', runId: 'SIM-1-S' });
    const sticky = { ...db, delete: async () => {} };
    await expect(cleanupRun({ getDb: () => sticky, runId: 'SIM-1-S' })).rejects.toMatchObject({ code: 'cleanup_stuck' });
  });

  it('a seller can be in at most one uncleaned run: writeRun refuses before writing anything', async () => {
    const db = seededDb();
    const sellers = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    await db.insert('seller_identities', 'seller_id', sellers[3].sellerId, { sellerId: sellers[3].sellerId, runId: 'SIM-8-OLD' });
    const produce = async () => { throw new Error('must not produce'); };
    await expect(writeRun({ plan: plan('SIM-3-F', sellers), getDb: () => db, produce })).rejects.toMatchObject({ code: 'seller_in_uncleaned_run', message: expect.stringMatching(/SIM-8-OLD.*--cleanup/) });
    expect(rows(db, 'seller_identities')).toHaveLength(1);
    expect(rows(db, 'ip_reputation')).toHaveLength(0);
    expect(rows(db, 'ato_ground_truth')).toHaveLength(0);
  });

  it('provision=false (scheduler ticks) does not touch identities and needs them to belong to the run', async () => {
    const db = seededDb();
    const sellers = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    await expect(writeRun({ plan: plan('SIM-3-D', sellers, { campaigns: [] }), getDb: () => db, produce: async () => {}, provision: false })).rejects.toMatchObject({ code: 'identity_not_in_run' });
    for (const s of sellers) await db.insert('seller_identities', 'seller_id', s.sellerId, { sellerId: s.sellerId, runId: 'SIM-3-D' });
    const p = plan('SIM-3-D', sellers, { campaigns: [] });
    expect(await writeRun({ plan: p, getDb: () => db, produce: async () => {}, provision: false })).toEqual({ produced: p.events.length });
    expect(rows(db, 'seller_identities').every(r => Object.keys(r).length === 2)).toBe(true);
  });
});

describe('reportRun', () => {
  it('splits bands into benign and per attack type without seller ids', () => {
    const p = plan('SIM-3-E', Array.from({ length: 8 }, (_, i) => ({ sellerId: `SLR-E${i}`, country: 'US' })));
    const phish = p.labels.find(l => l.attackType === 'phishing');
    const labelled = new Set(p.labels.flatMap(l => l.eventIds));
    const benign = p.events.find(e => e.type === 'LOGIN_SUCCESS' && !labelled.has(e.eventId));
    const ingested = [
      { eventId: benign.eventId, score: { value: 5, band: 'low', computedMs: 2 } },
      ...phish.eventIds.map((id, i) => ({ eventId: id, score: i === 0 ? null : { value: 70 + i, band: 'high', computedMs: 4 } }))
    ];
    const r = reportRun(p, ingested);
    expect(r.planned).toBe(p.events.length);
    expect(r.ingested).toBe(1 + phish.eventIds.length);
    expect(r.benign).toEqual({ low: 1, grey: 0, high: 0, unscored: 0 });
    expect(r.byAttack.phishing).toEqual({ low: 0, grey: 0, high: phish.eventIds.length - 1, unscored: 1 });
    expect(r.labels.find(l => l.attackType === 'phishing')).toEqual({ attackType: 'phishing', maxScore: 70 + phish.eventIds.length - 1, maxBand: 'high', stagesReached: ['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT'] });
    expect(r.labels.find(l => l.attackType === 'sim_swap')).toMatchObject({ maxScore: null, maxBand: null });
    expect(r.latencyMs).toEqual({ p50: 4, p95: 4, samples: phish.eventIds.length });
    expect(JSON.stringify(r)).not.toContain('SLR-E');
  });
});

describe('F5/m4-m5 follow-ups', () => {
  it('cleanup takes each primary key from the one table map (tables.js)', () => {
    for (const [table, pk] of RUN_TABLES) expect(pk, table).toBe(({ ...ATO_TABLES, ...PREVENTION_TABLES, ...NOTIFICATION_TABLES, ...SHARED_RUN_TABLES, ...CAMPAIGN_TABLES })[table]);
  });
  it('GroundTruthStore.listByRun is exhaustive (no silent truncation at a fixed limit)', async () => {
    const db = fakeQueryDb();
    const m = new Map();
    for (let i = 0; i < 5003; i++) m.set(`LBL-${i}`, { data: { labelId: `LBL-${i}`, runId: i < 5001 ? 'SIM-1-BIG' : 'SIM-1-OTHER' } });
    db.tables.set('ato_ground_truth', m);
    const store = new GroundTruthStore({ getDb: () => db });
    expect((await store.listByRun('SIM-1-BIG')).length).toBe(5001);
    expect((await store.listByRun('SIM-1-OTHER')).length).toBe(2);
  });
});
