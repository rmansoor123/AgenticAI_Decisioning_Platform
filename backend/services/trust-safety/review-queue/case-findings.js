// backend/services/trust-safety/review-queue/case-findings.js
/**
 * Cases with `noFinding` were opened only because a safety check failed or was late. They say nothing about the seller, so scores and
 * counts over a seller's cases leave them out until a human confirmed a violation.
 */
export const countsAgainstSeller = (c) => !c?.noFinding || CONFIRMED.has(c.resolution) || c.resolution?.label === 'violation';
// The case queue writes CONFIRMED_FRAUD; FRAUD_CONFIRMED stands in older code.
const CONFIRMED = new Set(['CONFIRMED_FRAUD', 'FRAUD_CONFIRMED']);

// A late verdict can come before its case is written, so the last findings are remembered: whoever comes second removes the mark.
const REMEMBERED = 1000;
const found = new Set();

/** Did this late verdict (event `safety:verdict:late`) find something, by an enforcing or a shadow policy? */
export const lateFinding = (e) => (e?.judgedAction ?? e?.lateAction ?? 'allow') !== 'allow' || (e?.lateWouldBeAction ?? 'allow') !== 'allow';

/** A late verdict found something after all: the cases of this verdict count from now on. Nothing else about them changes. */
export async function onLateFinding(getDb, verdictId) {
  found.add(verdictId);
  if (found.size > REMEMBERED) found.delete(found.values().next().value);
  await removeMark(getDb, verdictId);
}

/** To call after a case with `noFinding` was written. */
export async function recheckMark(getDb, { noFinding, verdictId }) {
  if (noFinding && verdictId && found.has(verdictId)) await removeMark(getDb, verdictId);
}

async function removeMark(getDb, verdictId) {
  const rows = await getDb().query('cases', "data->>'verdictId' = ? AND data->>'noFinding' = ?", [verdictId, 'true'], 20);
  for (const row of rows) {
    const c = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    if (c?.verdictId !== verdictId || !c.noFinding) continue;
    const { noFinding: _gone, ...rest } = c;
    await getDb().update('cases', 'case_id', c.caseId, { ...rest, updatedAt: new Date().toISOString() });
  }
}
