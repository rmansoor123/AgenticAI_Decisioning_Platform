// backend/services/kya/simulator/ground-truth-store.js — THE KYA ground-truth module (plan K1 R10, ruling 19; label wall).
// Only the simulator, evaluation/kya and their tests import it; the label-wall test proves no detection entry point reaches
// it. One row per labelled plan step: { labelId, runId, simulated, stepId, class, kind,
// expectedCode, afterStep, requestId, status, verdict, codes, problem, lagMs, lagLimitMs, runLabels, runProblems }
// (expectedCode: attacks only, else null; afterStep: the rotation a rotated_out_key attack depends on, else null; the outcome's
// request id, HTTP status, verdict, codes, lag and lag limit, null without one; problem: why the outcome cannot be scored, or null; runLabels and runProblems, the same on every row: how many labels the whole run has, and its problems
// by name and count (null: not given), so a reader can tell that something is missing). A row of a K2 run also has `k2`: what plan-k2.js says about the step
// (lookalike, page group, text style, burst) and `handoff`, what became of its hand-over to Payments (null: none recorded).
// A row of a K4 run (plan-k4.js) may have `k4`: { disputeRef, cause, variant } of the dispute filed on this purchase; its class
// `policy_refusal` is a purchase K4 adds that is refused for `expectedCode` and paid all the same (the KYA policies are in shadow).
// A commerce label (farm-plan.js) has `groupId`: the farm or the group of lookalikes its step belongs to, null for neither.
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE } from '../constants.js';
import { outcomeProblem } from './runner.js';

export const GROUND_TRUTH_TABLE = 'kya_ground_truth';
export const GROUND_TRUTH_PK = 'label_id';
export const LABEL_CLASSES = Object.freeze(['attack', 'benign', 'malicious_operator', 'abuse', 'policy_refusal']);
export const labelIdFor = (runId, stepId) => `KGT-${toUpperLetters(createHash('sha256').update(`label:${runId}:${stepId}`).digest('hex')).slice(0, 16)}`;

const isCounts = (v) => typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(n => Number.isSafeInteger(n) && n > 0);

export class GroundTruthStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async writeLabels(runId, labels, outcomes, { problems = null, handoffs = new Map() } = {}) {
    // all of it is checked before the first row: a refused call leaves no partial ground truth
    if (!RUN_ID_RE.test(String(runId))) throw Object.assign(new Error('run_id_invalid'), { code: 'run_id_invalid' });
    if (!labels.every(l => LABEL_CLASSES.includes(l.class))) throw Object.assign(new Error('label_class_unknown'), { code: 'label_class_unknown' });
    if (problems !== null && !isCounts(problems)) throw Object.assign(new Error('run_problems_invalid'), { code: 'run_problems_invalid' });
    const byStep = new Map(outcomes.map(o => [o.stepId, o]));
    let n = 0;
    for (const l of labels) {
      const o = byStep.get(l.stepId);
      const labelId = labelIdFor(runId, l.stepId);
      await this.getDb().insert(GROUND_TRUTH_TABLE, GROUND_TRUTH_PK, labelId, { labelId, runId, simulated: true, stepId: l.stepId, class: l.class, kind: l.kind, expectedCode: l.expectedCode ?? null, afterStep: l.afterStep ?? null, requestId: o?.requestId ?? null, status: o?.status ?? null, verdict: o?.verdict ?? null, codes: o?.codes ?? null, problem: outcomeProblem(o), lagMs: o?.lagMs ?? null, lagLimitMs: o?.lagLimitMs ?? null, runLabels: labels.length, runProblems: problems, ...(l.groupId !== undefined ? { groupId: l.groupId } : {}), ...(l.k2 ? { k2: { ...l.k2, handoff: handoffs.get(l.stepId) ?? null } } : {}), ...(l.k4 ? { k4: { ...l.k4 } } : {}) });
      n++;
    }
    return n;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), GROUND_TRUTH_TABLE, runId); }
}
