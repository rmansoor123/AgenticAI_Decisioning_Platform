// backend/services/seller-risk/record.js — stores the honest assessment beside the present decision (plan S1 Task 3). Best effort: it
// never rejects and nobody waits for it. One statement sets this one field, and only while the row still carries the decision of this
// run. So it cannot bring back an older status, also when it finishes after the limit. `updated_at` stays: the seller did not change.
import { assessSeller, onPostgres, withLimit, LIMIT_MS } from './assess.js';

const STATEMENT = `UPDATE sellers SET data = jsonb_set(data, '{honestAssessment}', ?::jsonb, true)
  WHERE seller_id = ? AND data->'onboardingRiskAssessment'->>'evaluatedAt' = ?`;

/**
 * @param {object} run db: db_ops; evaluatedAt: that of the onboardingRiskAssessment this run stored; the row of a newer run carries
 *   another one. The rest goes to assessSeller.
 */
export async function recordHonestAssessment({ db, sellerId, evaluatedAt, isPostgres = onPostgres, limitMs = LIMIT_MS, ...run } = {}) {
  try {
    await new Promise(resolve => { setImmediate(resolve); });
    if (!evaluatedAt) return;
    if (!isPostgres()) {
      console.warn('[HonestAssessment] not recorded: the database is not Postgres');
      return;
    }
    const honestAssessment = await assessSeller({ ...run, limitMs });
    await withLimit(() => db.run(STATEMENT, [JSON.stringify(honestAssessment), sellerId, evaluatedAt]), limitMs);
  } catch (error) {
    // a database message can carry values of the seller: only the code or the kind is logged
    console.warn('[HonestAssessment] not recorded:', error?.code ?? error?.name ?? 'error');
  }
}
