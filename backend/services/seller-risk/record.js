// backend/services/seller-risk/record.js — stores the honest assessment beside the present decision (plan S1 Task 3). Best effort: it
// never rejects, nobody waits for it, and it adds one field to the seller row as the row is just before the write.
import { preserveSafetyState } from '../trust-safety/scanners/scan-hooks.js';
import { assessSeller, withLimit, LIMIT_MS } from './assess.js';

/**
 * @param {object} run db: db_ops; evaluatedAt: that of the onboardingRiskAssessment this run stored. A row that carries another one
 *   belongs to a newer run and is left alone. The rest goes to assessSeller.
 */
export async function recordHonestAssessment({ db, sellerId, evaluatedAt, limitMs = LIMIT_MS, ...run } = {}) {
  try {
    await new Promise(resolve => { setImmediate(resolve); });
    const honestAssessment = await assessSeller({ ...run, limitMs });
    const row = (await withLimit(() => db.getById('sellers', 'seller_id', sellerId), limitMs))?.data;
    if (!evaluatedAt || row?.onboardingRiskAssessment?.evaluatedAt !== evaluatedAt) return;
    // forceFields: false, because the row is written back as it is
    await withLimit(() => db.update('sellers', 'seller_id', sellerId, preserveSafetyState('seller', row, { ...row, honestAssessment }, { forceFields: false })), limitMs);
  } catch (error) {
    // a database message can carry values of the seller: only the code or the kind is logged
    console.warn('[HonestAssessment] not recorded:', error?.code ?? error?.name ?? 'error');
  }
}
