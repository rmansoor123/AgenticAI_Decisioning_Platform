// Seller wiring of the kill chain (R4): config v1, persistence tagged with runId, live bands, messaging precursor bounded.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { KILL_CHAIN_CONFIG, createKillChainTracker, loadKillChainConfig } from '../kill-chain.js';
import { messagingRestrictions } from '../signals.js';

const BANDS = { greyFrom: 31, highFrom: 80 };
const e = (n, type, ts, over = {}) => ({ eventId: `AEV-K-${n}`, type, sellerId: 'SLR-K1', ts, runId: 'SIM-1-K', simulated: true, ...over });

describe('createKillChainTracker', () => {
  it('loads kill-chain-v1 (validated)', () => {
    expect(KILL_CHAIN_CONFIG).toMatchObject({ version: 'kill-chain-v1', windowDays: 7, highRequiresAccess: true });
    expect(KILL_CHAIN_CONFIG.transitions).toEqual([expect.objectContaining({ from: 'CASHOUT_SETUP', to: 'CASHOUT', withinHours: 72, code: 'bank_to_payout_72h' })]);
  });
  it('a bad config file fails with a code (boot reports config_invalid:<code>)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kc-'));
    const p = path.join(dir, 'bad.json');
    writeFileSync(p, '{ nope');
    expect(() => loadKillChainConfig(pathToFileURL(p))).toThrow(expect.objectContaining({ code: 'kill_chain_config_parse' }));
    writeFileSync(p, JSON.stringify({ version: 'x' }));
    expect(() => loadKillChainConfig(pathToFileURL(p))).toThrow(expect.objectContaining({ code: 'kill_chain_config' }));
  });
  it('advances, persists with runId/simulated/configVersion and returns the chain band', async () => {
    const db = fakeQueryDb();
    const t = createKillChainTracker({ getDb: () => db });
    await t.advance(e(1, 'LOGIN_SUCCESS', '2026-12-10T10:00:00.000Z'), { band: 'grey', raw: {}, bands: BANDS });
    await t.advance(e(2, 'BANK_CHANGED', '2026-12-10T10:05:00.000Z'), { band: 'low', raw: {}, bands: BANDS });
    const s = await t.advance(e(3, 'PAYOUT_REQUESTED', '2026-12-10T10:09:00.000Z'), { band: 'low', raw: {}, bands: BANDS });
    expect(s).toMatchObject({ chainId: 'KC-SLR-K1', sellerId: 'SLR-K1', stage: 'CASHOUT', band: 'high' });
    const [row] = [...db.tables.get('kill_chain_states').values()].map(r => r.data);
    expect(row).toMatchObject({ chainId: 'KC-SLR-K1', runId: 'SIM-1-K', simulated: true, configVersion: 'kill-chain-v1', lastEventId: 'AEV-K-3' });
    expect(JSON.stringify(row)).not.toMatch(/phishing|sim_swap|hijack|fatigue|stuffing|CMP-|GT-/);
  });
  it('an untracked low login writes nothing', async () => {
    const db = fakeQueryDb();
    const s = await createKillChainTracker({ getDb: () => db }).advance(e(1, 'LOGIN_SUCCESS', '2026-12-10T10:00:00.000Z'), { band: 'low', raw: {}, bands: BANDS });
    expect(s).toMatchObject({ stage: 'NONE', score: 0, band: 'low' });
    expect(db.tables.get('kill_chain_states')?.size ?? 0).toBe(0);
  });
});

describe('messagingRestrictions (precursor source)', () => {
  it('bounds createdAt in the WHERE clause so a busy account never truncates the window', async () => {
    const db = fakeQueryDb();
    // the in-window row is inserted FIRST: 150 later inserts (outside the window) would push it past an unbounded limit-100 read
    await db.insert('risk_events', 'event_id', 'RE-IN-WINDOW', { sellerId: 'SLR-K1', eventType: 'CONVERSATION_RESTRICTED', createdAt: '2026-12-09T00:00:00.000Z' });
    for (let i = 0; i < 150; i++) await db.insert('risk_events', 'event_id', `RE-${i}`, { sellerId: 'SLR-K1', eventType: 'CONVERSATION_RESTRICTED', createdAt: '2026-11-01T00:00:00.000Z' });
    const count = messagingRestrictions({ getDb: () => db });
    expect(await count('SLR-K1', '2026-12-03T10:00:00.000Z', '2026-12-10T10:00:00.000Z')).toBe(1);
    const q = db.calls.filter(c => c.op === 'query' && c.table === 'risk_events').at(-1);
    expect(q.where).toBe("data->>'sellerId' = ? AND data->>'eventType' = ? AND data->>'createdAt' >= ? AND data->>'createdAt' < ?");
  });
});
