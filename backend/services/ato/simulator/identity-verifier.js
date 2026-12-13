// backend/services/ato/simulator/identity-verifier.js
/**
 * Simulated re-verification for recovery (spec §8 step 2; plan ATO-3 ruling 9; R4). Simulator-side: it reads the run's
 * ground truth. Recovery code never imports it; the gateway injects it into boot (label wall, like the scheduler).
 *   Only simulated identities are answered; anything else is { status: 'unavailable' } (the analyst attests instead).
 *   A claimant device used by the attacker (a device of a labelled attacker EVENT; never the label's session ids: a
 *   hijacked victim session belongs to the owner's device) fails. Otherwise the owner passes with a deterministic roll
 *   (VERIFIER_RULES.ownerPassRate, per case and attempt), confirming the claimant device.
 *   Both failures carry the same reason, so the reason never tells an attacker from an unlucky owner.
 */
import { rowData } from '../../../agents/core/account-security/fields.js';
import { GroundTruthStore } from './ground-truth-store.js';
import { hashInt } from './rng.js';

export const VERIFIER_RULES = Object.freeze({ ownerPassRate: 0.98 });
const FAILED = 'claimant_not_verified';

export function createSimulatedIdentityVerifier({ getDb, seed = 0, labelsOf = null }) {
  const store = new GroundTruthStore({ getDb });
  const unit = (key) => (hashInt(`verify:${seed}:${key}`) % 1000000) / 1000000;
  async function attackerDevices(accountId, runId) {
    const labels = labelsOf ? await labelsOf(runId) : await store.listByRun(runId);
    const devices = new Set();
    for (const id of labels.filter(l => l.sellerId === accountId).flatMap(l => l.eventIds || [])) {
      const e = rowData(await getDb().getById('auth_events', 'event_id', id));
      if (e?.deviceId) devices.add(e.deviceId);
    }
    return devices;
  }
  return {
    kind: 'simulated',
    async verify({ caseId, accountId, attempt, claimantDeviceId = null, identity }) {
      if (identity?.simulated !== true || !identity.runId) return { status: 'unavailable', reason: 'not_simulated', confirmedDeviceIds: [] };
      const atk = await attackerDevices(accountId, identity.runId);
      if (claimantDeviceId && atk.has(claimantDeviceId)) return { status: 'failed', reason: FAILED, confirmedDeviceIds: [] };
      if (unit(`${caseId}:${attempt}`) >= VERIFIER_RULES.ownerPassRate) return { status: 'failed', reason: FAILED, confirmedDeviceIds: [] };
      return { status: 'passed', reason: 'identity_verified', confirmedDeviceIds: claimantDeviceId ? [claimantDeviceId] : [] };
    }
  };
}
