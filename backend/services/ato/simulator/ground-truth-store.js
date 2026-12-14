// backend/services/ato/simulator/ground-truth-store.js
/**
 * THE ground-truth module (ATO spec §4 label wall; plan ATO-1 ruling 8). Only the simulator (writer and cleanup) and,
 * from ATO-4, backend/ml-training/ato/ and backend/evaluation/ato/ may import it. backend/services/ato/__tests__/
 * label-wall.test.js fails if any module under backend/agents/ or backend/services/ato/ (outside simulator/) imports
 * it or names its table.
 */
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE } from '../constants.js';

export const GROUND_TRUTH_TABLE = 'ato_ground_truth';
const PK = 'label_id';
const ID_RE = /^[A-Za-z0-9:_.-]{1,200}$/;
export const ATTACK_TYPES = Object.freeze(['credential_stuffing', 'phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue']);
/** ATO-4 (plan ruling 16): the opt-in multi-account takeover. Defaults keep ATTACK_TYPES; the store accepts both. */
export const ALL_ATTACK_TYPES = Object.freeze([...ATTACK_TYPES, 'takeover_ring']);

export class GroundTruthStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async record(label) {
    const ok = label && ID_RE.test(String(label.labelId)) && RUN_ID_RE.test(String(label.runId)) && ALL_ATTACK_TYPES.includes(label.attackType)
      && ID_RE.test(String(label.sellerId)) && Array.isArray(label.eventIds) && Array.isArray(label.stagesReached) && label.simulated === true;
    if (!ok) throw Object.assign(new Error('invalid ground-truth label'), { code: 'invalid_label' });
    await this.getDb().insert(GROUND_TRUTH_TABLE, PK, label.labelId, label);
    return label;
  }

  /** Every label of a run (exhaustive: the shared queryAllByRun never truncates). */
  listByRun(runId) { return queryAllByRun(this.getDb(), GROUND_TRUTH_TABLE, runId); }
}
