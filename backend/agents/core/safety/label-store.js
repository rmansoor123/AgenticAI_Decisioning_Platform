// backend/agents/core/safety/label-store.js
/**
 * LabelStore — human review labels (safety_labels). A label says whether a
 * policy was right about one verdict: `predicted` is whether the policy's
 * would-be action was non-allow at decision time; `label` is the reviewer's
 * ground truth. Labels feed rolling production metrics (label-metrics.js).
 */
import { randomUUID } from 'crypto';

export const LABELS = Object.freeze(['violation', 'benign', 'needs_context']);
/** Labels written by appeal decisions (plan e). Counted in human-facing metrics, never by AutoDemoter (ruling 13). */
export const APPEAL_LABEL_SOURCE = 'appeal';

const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);

export class LabelStore {
  constructor({ getDb, now = () => new Date().toISOString(), idFn = () => `LBL-${randomUUID().slice(0, 12).toUpperCase()}` }) {
    this.getDb = getDb;
    this.now = now;
    this.idFn = idFn;
  }

  async add({ verdictId = null, caseId = null, policyId, policyVersion = null, label, predicted = null, checkpoint = null, reviewer, source = 'review_queue', note = '', supersededReviewers = [], runId = null, simulated = null, uncalibrated = false }) {
    if (typeof policyId !== 'string' || !policyId) throw new Error('policyId is required');
    if (!LABELS.includes(label)) throw new Error(`label must be one of ${LABELS.join(', ')}`);
    if (typeof reviewer !== 'string' || !reviewer) throw new Error('reviewer is required');
    if (predicted !== null && typeof predicted !== 'boolean') throw new Error('predicted must be boolean or null');
    if (typeof note !== 'string' || note.length > 2000) throw new Error('note must be a string of at most 2000 characters');
    const record = { labelId: this.idFn(), verdictId, caseId, policyId, policyVersion, label, predicted, checkpoint, reviewer, source, note, createdAt: this.now() };
    // Reviewers of labels this one superseded (normalised): kept so the appeals second-reviewer check survives relabels (plan e I1).
    if (Array.isArray(supersededReviewers) && supersededReviewers.length) record.supersededReviewers = supersededReviewers;
    // Run tag (plan ATO-3 ruling 16): ATO recovery labels of simulated runs are removable by runId; other callers pass
    // nothing, so their records keep their exact shape.
    if (runId !== null && runId !== undefined) record.runId = String(runId);
    if (simulated !== null && simulated !== undefined) record.simulated = simulated === true;
    // The verdict came from a local model without calibration: rollingMetrics leaves such labels out.
    if (uncalibrated === true) record.uncalibrated = true;
    await this.getDb().insert('safety_labels', 'label_id', record.labelId, record);
    return record;
  }

  /** Indexed query (expression indexes on policyId / verdictId / caseId); newest first, at most `limit`. */
  async list({ policyId, caseId, verdictId, sinceIso, limit = 5000 } = {}) {
    const where = [];
    const params = [];
    for (const [field, value] of [['policyId', policyId], ['caseId', caseId], ['verdictId', verdictId]]) {
      if (value) { where.push(`data->>'${field}' = ?`); params.push(value); }
    }
    if (sinceIso) { where.push("data->>'createdAt' >= ?"); params.push(sinceIso); }
    const rows = await this.getDb().query('safety_labels', where.join(' AND '), params, limit);
    return rows
      .map(data)
      .filter(Boolean)
      .filter(l => (!policyId || l.policyId === policyId) && (!caseId || l.caseId === caseId) && (!verdictId || l.verdictId === verdictId)
        && (!sinceIso || String(l.createdAt) >= sinceIso)) // second guard: the in-memory fallback ignores WHERE
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit);
  }

  async remove(labelId) {
    return this.getDb().delete('safety_labels', 'label_id', labelId);
  }
}
