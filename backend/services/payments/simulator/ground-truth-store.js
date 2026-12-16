// backend/services/payments/simulator/ground-truth-store.js
/**
 * THE payments ground-truth module (spec §5 label wall; plan P1 ruling 15). Only the payments simulator (writer, cleanup,
 * CLI report) and backend/evaluation/payments/ may import it. backend/services/payments/__tests__/label-wall.test.js fails
 * if any module under backend/agents/ or backend/services/payments/ (outside simulator/) imports it or names its table.
 */
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE, CHECKOUT_ID_RE } from '../constants.js';

export const GROUND_TRUTH_TABLE = 'pay_ground_truth';
export const PATTERNS = Object.freeze(['card_testing', 'bin_attack', 'stolen_card', 'reshipping_ring', 'friendly_fraud', 'ato_linked_spend']);
const LABEL_ID_RE = /^PGT-[A-Za-z0-9-]{1,64}$/;

export class PaymentsGroundTruthStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async record(label) {
    const ok = label && LABEL_ID_RE.test(String(label.labelId)) && RUN_ID_RE.test(String(label.runId)) && PATTERNS.includes(label.pattern)
      && Array.isArray(label.checkoutIds) && label.checkoutIds.length > 0 && label.checkoutIds.every(id => CHECKOUT_ID_RE.test(String(id))) && label.simulated === true;
    if (!ok) throw Object.assign(new Error('invalid ground-truth label'), { code: 'invalid_label' });
    await this.getDb().insert(GROUND_TRUTH_TABLE, 'label_id', label.labelId, label);
    return label;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), GROUND_TRUTH_TABLE, runId); }
}
