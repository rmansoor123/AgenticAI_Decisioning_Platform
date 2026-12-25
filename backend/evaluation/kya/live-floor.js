// backend/evaluation/kya/live-floor.js — npm run kya:floor-live -- --run-id KSIM-<seed>_<ts> (controller, read-only): the floor
// of a LIVE simulator run, read back from what it stored (scoreStoredRun: its kya_ground_truth labels joined to kya_requests).
// The simulator CLI ends with the same scoring, so both reach the same verdict. A run without labels, a label or a request
// row that is missing, a row that differs from the answer the simulator got, a step that ran too late, a problem the
// simulator reported, or labels that do not say whether there was one is floor_eval_incomplete. Prints; writes nothing.
// Exit code: 0 no attack was accepted, every attack was refused for its expected reason and every benign request verified;
// 2 the run is complete but not that; 1 refused, failed or incomplete.
import 'dotenv/config';
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { assertK1Seed } from './seeds.js';
import { scoreStoredRun, summaryOf, failureOf, exitCodeOf } from '../../services/kya/simulator/score.js';
import { isMissingKyaTable } from '../../services/kya/tables.js';
import { SIM_RUN_ID_RE, SIM_RUN_PREFIX, safeErrorCode } from '../../services/kya/constants.js';

export const liveFloor = scoreStoredRun;

export async function main(argv = process.argv.slice(2), { env = process.env, out = console.log, err = console.error, loadDb = () => import('../../shared/common/database-factory.js') } = {}) {
  let p;
  try { p = parseFlags(argv, { 'run-id': 'value' }); } catch (e) { err(e.message); return 1; }
  const runId = p.values?.['run-id'];
  if (p.help || !runId) { out('Usage: npm run kya:floor-live -- --run-id KSIM-<seed>_<yyyymmddThhmm>'); return p.help ? 0 : 1; }
  try {
    if (!SIM_RUN_ID_RE.test(runId)) { err('refused: run_id_invalid'); return 1; }
    assertK1Seed(Number(runId.slice(SIM_RUN_PREFIX.length).split('_')[0]));
    if (env.DB_BACKEND !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }   // before the factory: for any other value it creates a SQLite file
    const db = await loadDb();
    await db.initializeDb();
    if (db.getDbBackendType() !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }   // it falls back when Postgres does not answer
    const r = await liveFloor({ getDb: db.getDbOps, runId });
    out(JSON.stringify({ runId: r.runId, labels: r.labels, ...summaryOf(r), verifyMs: r.verifyMs }));
    const failure = failureOf(r, 'floor_eval_incomplete');
    if (failure) err(failure);
    return exitCodeOf(r);
  } catch (e) { err(isMissingKyaTable(e) ? 'refused: migration_030_missing' : `failed: ${safeErrorCode(e)}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
