// backend/services/seller-risk/detection/backfill-cli.js — review priorities for the sellers that were assessed before there were any, and for those whose
// assessments were made again since (plan S3 Task 3). Run by the controller, only with the user's approval. Without --apply it only looks.
//
// What is left to do follows from the rows alone, so a run that was stopped is started again with the same command, and a run after a finished one
// writes nothing. Before the first change every seller is looked at. While one of them is unclear nothing is written:
//   links_not_done      the links were not assessed or could not be read; npm run seller:link-backfill does that
//   checks_unreadable   a stored check cannot be read
//   time_unreadable     the time of an assessment is none, so nobody can tell which one is newer
//   other_version       a priority of other rules is stored, perhaps of newer ones
// Sellers without an honest assessment get none and are counted.
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { withLimit, LIMIT_MS } from '../assess.js';
import { CHECKS } from '../checks/result.js';
import { codeOf } from '../links/assess.js';
import { guarded } from '../links/record.js';
import { pointsNow } from './points.js';
import { VERSION } from './priority.js';
import { renewReviewPriority } from './record.js';
import { hasTimes, reviewOf } from './review.js';
import { reviewPriorityView } from './view.js';

export const USAGE = `Usage: npm run seller:priority-backfill [-- --apply]
  (nothing)   counts what is left to do and what is unclear; writes nothing. --dry-run is the same
  --apply     looks first, and when nothing is unclear makes the priorities that are missing or older than the assessments
  --help, -h  prints this
Prints numbers only. May be stopped and started again. Needs DB_BACKEND=postgres. Run seller:link-backfill before it.`;
export const BATCH = 100;

const PAGE = `SELECT s.seller_id, s.data->'honestAssessment' AS honest, s.data->'linkAssessment' AS links, s.data->'reviewPriority' AS priority
  FROM sellers s WHERE s.seller_id > ? ORDER BY s.seller_id LIMIT ?`;
const COLUMNS = ['seller_id', 'honest', 'links', 'priority'];
const isRow = (r) => typeof r?.seller_id === 'string' && COLUMNS.every(c => Object.hasOwn(r, c));

const refuse = (message) => { throw Object.assign(new Error(message), { refused: true }); };
const add = (counts, key) => { counts[key] = (counts[key] ?? 0) + 1; };
const show = (counts) => Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

async function* pagesOf(db, batch) {
  for (let after = ''; ;) {
    const rows = await db.raw(PAGE, [after, batch]);
    if (!Array.isArray(rows) || rows.length > batch || !rows.every(isRow)) throw Object.assign(new Error('not_the_query'), { code: 'not_the_query' });
    if (rows.length > 0) yield rows.map(r => ({ sellerId: r.seller_id, seller: { honestAssessment: r.honest, linkAssessment: r.links, reviewPriority: r.priority } }));
    if (rows.length < batch) return;
    after = rows.at(-1).seller_id;
  }
}

/** Why nobody can say yet what the priority of this seller should be; null when it is clear. */
function unclearOf(seller, made) {
  const stored = seller.reviewPriority?.version;
  if (typeof stored === 'string' && stored !== VERSION) return 'other_version';
  if (!hasTimes(made.madeFrom)) return 'time_unreadable';
  if (made.notes.includes('unread_links')) return 'links_not_done';
  if (['checks', ...CHECKS].some(part => made.notes.includes(`unread_${part}`))) return 'checks_unreadable';
  return null;
}

/** Whether making it again would give another one. One that is not current only because the seller changed details stays so until the checks are made again. */
const isToMake = (view) => view === null || view.state === 'unreadable' || (view.state === 'outdated' && view.renewed.length > 0);

/** `made`: null for a seller without an honest assessment. */
function lookAt(seller, points) {
  const made = reviewOf(seller, points);
  if (made === null) return { made };
  return { made, unclear: unclearOf(seller, made), isLeft: isToMake(reviewPriorityView(seller, { points: () => points })) };
}

async function look({ db, points, batch, log }) {
  const unclear = {}, priorities = {};
  let sellers = 0, without = 0, left = 0;
  for await (const page of pagesOf(db, batch)) {
    for (const { seller } of page) {
      sellers++;
      const { made, unclear: why, isLeft } = lookAt(seller, points);
      if (made === null) { without++; continue; }
      if (why) { add(unclear, why); continue; }
      add(priorities, made.priority);
      if (isLeft) left++;
    }
  }
  log(`sellers: ${sellers} (${without} without an honest assessment, they get no priority)`);
  log(`unclear: ${show(unclear)}`);
  log(`priorities to make: ${left}; all in the end: ${show(priorities)}`);
  return Object.keys(unclear).length === 0;
}

async function apply({ db, points, batch, limitMs, isPostgres, log }) {
  const failures = {}, answers = {};
  for await (const page of pagesOf(db, batch)) {
    let failed = 0;
    for (const { sellerId, seller } of page) {
      // a seller that became unclear since the look is left for the next run
      const { made, unclear, isLeft } = lookAt(seller, points);
      if (made === null || !isLeft) continue;
      let over = false;
      try {
        if (unclear) throw Object.assign(new Error(unclear), { code: unclear });
        add(answers, await withLimit(() => renewReviewPriority({ db: guarded(db, () => over), sellerId, isPostgres, points: () => points }), limitMs));
      } catch (error) { over = true; failed++; add(failures, codeOf(error)); }
    }
    if (failed === batch) { log('stopped: every seller of a batch failed'); break; }
  }
  log(`done: ${show(answers)}; failures: ${show(failures)}`);
  return Object.keys(failures).length > 0 ? 1 : 0;
}

export async function runBackfillCli({ argv = process.argv.slice(2), initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, readPoints = pointsNow, log = console.log, batch = BATCH, limitMs = LIMIT_MS } = {}) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) { log(USAGE); return 0; }
  const isWriting = argv.length === 1 && argv[0] === '--apply';
  if (argv.length > 0 && !isWriting && !(argv.length === 1 && argv[0] === '--dry-run')) { log(USAGE); return 2; }
  let points;
  try { points = readPoints(); } catch (error) { refuse(`refused: ${codeOf(error)}`); }
  await initDb();
  const isPostgres = () => backendType() === 'postgres';
  if (!isPostgres()) refuse('refused: not_postgres');
  const run = { db: getDb(), points, batch, limitMs, isPostgres, log };
  const isClear = await look(run);
  if (!isWriting) { log('only looked: nothing was written'); return isClear ? 0 : 1; }
  if (!isClear) { log('refused: some sellers are unclear; nothing was written'); return 1; }
  return apply(run);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // a database message can carry values: only our own refusals are printed as they are
  runBackfillCli().then(code => process.exit(code)).catch(err => { console.error(`seller:priority-backfill: ${err.refused ? err.message : codeOf(err)}`); process.exit(1); });
}
