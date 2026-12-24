// backend/evaluation/kya/live-floor.js — npm run kya:floor-live -- --run-id KSIM-<seed>_<ts> (controller, read-only): the floor
// of a LIVE simulator run, from its kya_ground_truth labels joined to kya_requests by request id (evaluation code may read
// labels). Same scoring as the offline floor (scoreOutcomes). A run without labels, a label or a request row that is
// missing, a row that differs from the answer the simulator got, or a step that ran too late is floor_eval_incomplete.
// Prints; writes nothing. Exit code: 0 the floor held and every attack was refused for its expected reason; 2 it did not;
// 1 refused, failed or incomplete.
import 'dotenv/config';
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { scoreOutcomes, problemCounts } from './floor-eval.js';
import { assertK1Seed } from './seeds.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { GroundTruthStore } from '../../services/kya/simulator/ground-truth-store.js';
import { RUN_READ_TIMEOUT_MS } from '../../services/kya/simulator/cleanup.js';
import { createKyaStores } from '../../services/kya/stores.js';
import { withTimeout } from '../../services/kya/timeouts.js';
import { isMissingKyaTable } from '../../services/kya/tables.js';
import { SIM_RUN_ID_RE, SIM_RUN_PREFIX, safeErrorCode } from '../../services/kya/constants.js';

export async function liveFloor({ getDb, runId }) {
  const labels = await withTimeout(new GroundTruthStore({ getDb }).listByRun(runId), RUN_READ_TIMEOUT_MS, 'kya_store_timeout');
  const rows = await createKyaStores({ getDb }).requests.listByRun(runId, { timeoutMs: RUN_READ_TIMEOUT_MS });
  const unread = new Map(rows.map(r => [r.requestId, r]));   // each row answers one label
  const found = [];
  if (!labels.length) found.push('run:labels_missing');
  else if (labels.some(l => l.runLabels !== labels.length)) found.push('run:labels_incomplete');
  const outcomes = labels.map((l) => {
    const seen = { stepId: l.stepId, lagMs: l.lagMs, lagLimitMs: l.lagLimitMs };
    if (l.status === 413 && !l.requestId) return { ...seen, status: 413, verdict: null, codes: ['body_too_large'] };   // answered before the verifier: never logged
    const r = l.requestId ? unread.get(l.requestId) : null;
    if (!r) return { ...seen, skipped: 'request_row_missing' };
    unread.delete(l.requestId);
    if (r.httpStatus !== l.status) return { ...seen, skipped: 'request_row_differs' };
    return { ...seen, status: r.httpStatus, verdict: r.verdict, codes: r.codes };
  });
  for (const id of unread.keys()) found.push(`${id}:request_unlabelled`);
  return { runId, labels: labels.length, ...scoreOutcomes({ labels }, outcomes, { found }), verifyMs: percentiles(rows.map(r => r.verifyMs)) };
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, loadDb = () => import('../../shared/common/database-factory.js') } = {}) {
  let p;
  try { p = parseFlags(argv, { 'run-id': 'value' }); } catch (e) { err(e.message); return 1; }
  const runId = p.values?.['run-id'];
  if (p.help || !runId) { out('Usage: npm run kya:floor-live -- --run-id KSIM-<seed>_<yyyymmddThhmm>'); return p.help ? 0 : 1; }
  try {
    if (!SIM_RUN_ID_RE.test(runId)) { err('refused: run_id_invalid'); return 1; }
    assertK1Seed(Number(runId.slice(SIM_RUN_PREFIX.length).split('_')[0]));
    const db = await loadDb();
    await db.initializeDb();
    if (db.getDbBackendType() !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }
    const r = await liveFloor({ getDb: db.getDbOps, runId });
    out(JSON.stringify({
      runId: r.runId, labels: r.labels, problems: r.problems.length, floorHeld: r.floorHeld, allExpected: r.allExpected, acceptedAttacks: r.acceptedAttacks,
      benign: { sent: r.benign.sent, verified: r.benign.verified, verifiedRate: r.benignVerifiedRate, refusedCodes: r.benign.refusedCodes }, malicious: r.malicious,
      attacks: Object.fromEntries(Object.entries(r.attacks).map(([k, a]) => [k, { sent: a.sent, verified: a.verified, expectedMet: a.expectedMet, codes: a.codes }])), verifyMs: r.verifyMs
    }));
    if (r.labels === 0 || r.problems.length) { err(`floor_eval_incomplete: ${Object.entries(problemCounts(r.problems)).map(([k, n]) => `${k}=${n}`).join(', ')}`); return 1; }
    return r.floorHeld && r.allExpected ? 0 : 2;
  } catch (e) { err(isMissingKyaTable(e) ? 'refused: migration_030_missing' : `failed: ${safeErrorCode(e)}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
