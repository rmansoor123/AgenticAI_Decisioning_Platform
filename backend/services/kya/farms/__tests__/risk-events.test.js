import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { letterIdFor } from '../../../../agents/core/agent-identity/ids.js';
import { createFarmRiskEvents } from '../risk-events.js';

const AT = '2026-12-24T12:00:00.000Z';
const farm = (n) => ({ campaignId: letterIdFor('KFM-', `farm ${n}`), operatorId: 'KOP-AAAAAAAAAAAAAAAA', members: ['kpr_x'], infrastructure: [{ kind: 'device', key: 'kdv_x' }], families: ['testing'], evidence: { memberCount: 4, features: {} }, version: 'kya-farm-v1', runId: 'KSIM-1_20261221T1200', simulated: true });

describe('the risk event of a farm', () => {
  it('holds id, families, member count and version, and nothing of who it is', async () => {
    const db = fakeQueryDb(); const events = createFarmRiskEvents({ getDb: () => db });
    expect(await events.write(farm(1), AT)).toBe('written');
    const [[id, { data }]] = [...db.tables.get('risk_events')];
    expect(id).toMatch(/^RE-KYA-[A-P]{16}$/);
    expect(data).toEqual({ eventId: id, domain: 'kya', eventType: 'FARM_DETECTED', riskScore: null, metadata: { campaignId: farm(1).campaignId, families: ['testing'], memberCount: 4, version: 'kya-farm-v1' }, createdAt: AT, runId: 'KSIM-1_20261221T1200', simulated: true });
  });
  it('once per farm; at most maxPerHour, and one held back is written later', async () => {
    let now = Date.parse(AT); const db = fakeQueryDb(); const events = createFarmRiskEvents({ getDb: () => db, clock: () => now, maxPerHour: 2 });
    const all = async () => { const out = []; for (let i = 0; i < 3; i++) out.push(await events.write(farm(i), AT)); return out; };
    expect(await all()).toEqual(['written', 'written', 'capped']);
    expect(await all()).toEqual(['exists', 'exists', 'capped']);
    now += 3600e3;
    expect(await all()).toEqual(['exists', 'exists', 'written']);
    expect(db.tables.get('risk_events').size).toBe(3);
  });
});
