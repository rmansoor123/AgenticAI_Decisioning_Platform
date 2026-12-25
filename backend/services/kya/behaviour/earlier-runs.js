// backend/services/kya/behaviour/earlier-runs.js — which runs K3 may write to (final review of K3). A run made before K3 has verifications,
// operators and lost disputes, but no kya_behaviour row, and nothing of K3 may add to it or change it: the kept runs stay as they were
// made. So a row that names a run counts only when that run has a behaviour row. Live rows (no runId) are not asked about. When it cannot
// be found out, the answer is no.

/** Older than this, a verification does not belong to a run whose first behaviour row is still on its way: one is written at most 15
 *  minutes after its request (the K2 sweep). */
export const RUN_SETTLED_MS = 20 * 60000;

/** Whether `row` (runId, ts) can be of a run from before K3, going by its age alone: then its run has to be looked up. */
export const mayBeEarlier = ({ runId, ts }, nowMs) => Boolean(runId) && !(Date.parse(ts) >= nowMs - RUN_SETTLED_MS);

/** The rows K3 may work on -> { rows, failure }: the live ones and those of runs with a behaviour row. `failure`: what kept a run from being
 *  looked up (its rows, and those of the runs after it, are left out), or null. */
export async function withoutEarlierRuns(rows, behaviour) {
  const known = new Map();
  let failure = null;
  for (const runId of new Set(rows.map(r => r.runId).filter(Boolean))) {
    try { known.set(runId, await behaviour.hasRun(runId)); } catch (err) { failure = err; break; }
  }
  return { rows: rows.filter(r => !r.runId || known.get(r.runId) === true), failure };
}
