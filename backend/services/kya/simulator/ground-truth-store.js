// backend/services/kya/simulator/ground-truth-store.js — THE KYA ground-truth module (plan K1 R10, ruling 19; label wall).
// Only the simulator, evaluation/kya and their tests import it; the label-wall test proves no detection entry point reaches
// it. One row per labelled plan step: { labelId, runId, simulated, stepId, class, kind,
// expectedCode, requestId, status, lagMs, lagLimitMs, runLabels } (expectedCode: attacks only, else null; the outcome's
// request id, HTTP status, lag and lag limit, null without one; runLabels: how many labels the whole run has, so a reader can
// tell that one is missing).
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE } from '../constants.js';

export const GROUND_TRUTH_TABLE = 'kya_ground_truth';
export const GROUND_TRUTH_PK = 'label_id';
export const LABEL_CLASSES = Object.freeze(['attack', 'benign', 'malicious_operator']);
export const labelIdFor = (runId, stepId) => `KGT-${toUpperLetters(createHash('sha256').update(`label:${runId}:${stepId}`).digest('hex')).slice(0, 16)}`;

export class GroundTruthStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async writeLabels(runId, labels, outcomes) {
    // all of it is checked before the first row: a refused call leaves no partial ground truth
    if (!RUN_ID_RE.test(String(runId))) throw Object.assign(new Error('run_id_invalid'), { code: 'run_id_invalid' });
    if (!labels.every(l => LABEL_CLASSES.includes(l.class))) throw Object.assign(new Error('label_class_unknown'), { code: 'label_class_unknown' });
    const byStep = new Map(outcomes.map(o => [o.stepId, o]));
    let n = 0;
    for (const l of labels) {
      const o = byStep.get(l.stepId);
      const labelId = labelIdFor(runId, l.stepId);
      await this.getDb().insert(GROUND_TRUTH_TABLE, GROUND_TRUTH_PK, labelId, { labelId, runId, simulated: true, stepId: l.stepId, class: l.class, kind: l.kind, expectedCode: l.expectedCode ?? null, requestId: o?.requestId ?? null, status: o?.status ?? null, lagMs: o?.lagMs ?? null, lagLimitMs: o?.lagLimitMs ?? null, runLabels: labels.length });
      n++;
    }
    return n;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), GROUND_TRUTH_TABLE, runId); }
}
