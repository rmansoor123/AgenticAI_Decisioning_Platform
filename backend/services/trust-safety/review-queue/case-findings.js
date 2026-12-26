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

/** A late verdict found something after all: the open cases of this verdict count from now on. Nothing else about them changes. */
export async function onLateFinding(getDb, verdictId) {
  found.add(verdictId);
  if (found.size > REMEMBERED) found.delete(found.values().next().value);
  await removeMark(getDb, verdictId);
}

/** To call after a case with `noFinding` was written. */
export async function recheckMark(getDb, { noFinding, verdictId }) {
  if (noFinding && verdictId && found.has(verdictId)) await removeMark(getDb, verdictId);
}

const parsed = (row) => (typeof row?.data === 'string' ? JSON.parse(row.data) : row?.data ?? null);
// The kinds of cases that wait for a late verdict. With `createdAt` they fit the index idx_cases_checkpoint_created; `verdictId` has none.
const CHECKPOINTS = ['SAFETY_APPROVAL', 'MESSAGE_REVIEW'];
const LOOK_BACK_MS = 24 * 60 * 60 * 1000;   // a late verdict comes within minutes of its case

async function removeMark(getDb, verdictId) {
  const db = getDb();
  const rows = await db.query('cases', "data->>'checkpoint' IN (?, ?) AND data->>'createdAt' >= ? AND data->>'verdictId' = ?",
    [...CHECKPOINTS, new Date(Date.now() - LOOK_BACK_MS).toISOString(), verdictId], 20);
  for (const caseId of rows.map(row => parsed(row)?.caseId).filter(Boolean)) {
    // Read again just before the write, so that a label saved since the search is kept. What a person resolved stays as it is.
    const c = parsed(await db.getById('cases', 'case_id', caseId));
    if (c?.verdictId !== verdictId || !c.noFinding || c.status === 'RESOLVED') continue;
    const { noFinding: _gone, ...rest } = c;
    await db.update('cases', 'case_id', caseId, { ...rest, updatedAt: new Date().toISOString() });
  }
}
