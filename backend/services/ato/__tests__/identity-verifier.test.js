// Plan ATO-3 ruling 9 / R4: the simulator decides re-verification. A claimant on an attacker device fails; the owner
// passes ~98% (deterministic per case and attempt); the failure reason is the same for both (no label leakage); live
// (non-simulated) identities are not answered.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createSimulatedIdentityVerifier, VERIFIER_RULES } from '../simulator/identity-verifier.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';

const RUN = 'SIM-3-VER';
const ATK = 'd'.repeat(64);
const OWNER = 'e'.repeat(64);
async function world() {
  const db = fakeQueryDb();
  await new GroundTruthStore({ getDb: () => db }).record({ labelId: 'GT-1', runId: RUN, campaignId: 'CMP-1', attackType: 'session_hijack', sellerId: 'SLR-V1', sessionIds: ['SES-VICTIM'], eventIds: ['AEV-ATK-1'], stagesReached: ['CASHOUT_SETUP'], simulated: true });
  await db.insert('auth_events', 'event_id', 'AEV-ATK-1', { eventId: 'AEV-ATK-1', sellerId: 'SLR-V1', sessionId: 'SES-VICTIM', deviceId: ATK });
  await db.insert('auth_sessions', 'session_id', 'SES-VICTIM', { sessionId: 'SES-VICTIM', sellerId: 'SLR-V1', deviceId: OWNER });   // the hijacked victim session is the OWNER's device
  return db;
}
const identity = { simulated: true, runId: RUN };

describe('simulated identity verifier', () => {
  it('a claimant on an attacker device fails; the owner device (even the hijacked session\'s) is not tainted', async () => {
    const db = await world();
    const v = createSimulatedIdentityVerifier({ getDb: () => db, seed: 7 });
    expect(await v.verify({ caseId: 'CASE-ATO-000000000001', accountId: 'SLR-V1', attempt: 1, claimantDeviceId: ATK, identity })).toEqual({ status: 'failed', reason: 'claimant_not_verified', confirmedDeviceIds: [] });
    const ownerRuns = await Promise.all(Array.from({ length: 20 }, (_, i) => v.verify({ caseId: `CASE-ATO-${String(i).padStart(12, '0')}`, accountId: 'SLR-V1', attempt: 1, claimantDeviceId: OWNER, identity })));
    expect(ownerRuns.filter(r => r.status === 'passed').length).toBeGreaterThanOrEqual(17);
    for (const r of ownerRuns.filter(x => x.status === 'passed')) expect(r.confirmedDeviceIds).toEqual([OWNER]);
  });

  it('owner pass rate is ~98% and deterministic; failures carry the attacker\'s reason (no leakage)', async () => {
    const db = await world();
    const v = createSimulatedIdentityVerifier({ getDb: () => db, seed: 11 });
    const outs = [];
    for (let i = 0; i < 1000; i++) outs.push(await v.verify({ caseId: `CASE-ATO-${i.toString(16).toUpperCase().padStart(12, '0')}`, accountId: 'SLR-V1', attempt: 1, claimantDeviceId: null, identity }));
    const rate = outs.filter(o => o.status === 'passed').length / outs.length;
    expect(rate).toBeGreaterThan(VERIFIER_RULES.ownerPassRate - 0.02);
    expect(rate).toBeLessThan(0.997);
    expect(new Set(outs.filter(o => o.status === 'failed').map(o => o.reason))).toEqual(new Set(['claimant_not_verified']));
    const again = await v.verify({ caseId: 'CASE-ATO-000000000005', accountId: 'SLR-V1', attempt: 1, claimantDeviceId: null, identity });
    expect(again).toEqual(outs[5]);
  });

  it('live (non-simulated) identities are not answered: the analyst path applies', async () => {
    const db = await world();
    const v = createSimulatedIdentityVerifier({ getDb: () => db });
    expect(await v.verify({ caseId: 'CASE-ATO-000000000001', accountId: 'SLR-V1', attempt: 1, claimantDeviceId: null, identity: { simulated: false, runId: null } })).toEqual({ status: 'unavailable', reason: 'not_simulated', confirmedDeviceIds: [] });
  });
});
