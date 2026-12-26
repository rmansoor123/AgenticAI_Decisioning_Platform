// backend/services/seller-risk/links/backfill-cli.js — fingerprints and link assessments for the sellers that were there before (plan S2
// Task 4). Run by the controller, only with the user's approval. First the fingerprints of all, then the assessments, because a seller
// can only be linked to one whose fingerprints are there.
//
// What is left to do follows from the tables alone, so a run that was stopped is started again with the same command, and a run after a
// finished one writes nothing. Left are: sellers whose details are not those of their last save (never read, a failed write, a change by
// hand), sellers without a finished assessment, and those whose assessment is outdated: their own details were saved after it, somebody
// came with the same detail after it, not all sellers had been read then, or a linked seller was marked as simulated (or real) since.
// The stored honest decisions are not made again: they say when their links were read (decision.js). A stored review priority is.
// A new PAYMENTS_HASH_KEY makes all fingerprints differ, so everything is done again; the old ones stay as worthless old details.
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { resolvePaymentsHashKey } from '../../payments/hash-key.js';
import { withLimit, LIMIT_MS } from '../assess.js';
import { recordReviewPriority } from '../detection/record.js';
import { assessLinks, codeOf, VERSION } from './assess.js';
import { fingerprintsOf } from './fingerprint.js';
import { unreadableKinds } from './kinds.js';
import { guarded, storeAssessment } from './record.js';
import { createLinkStore } from './store.js';

export const USAGE = `Usage: npm run seller:link-backfill -- --dry-run | --apply
  --dry-run   counts what is left to do; writes nothing
  --apply     saves the fingerprints that are missing or differ, then makes the link assessments that are left
  --help, -h  prints this
Prints numbers only. May be stopped and started again. Needs DB_BACKEND=postgres, PAYMENTS_HASH_KEY and migration 034.`;
export const BATCH = 100;

const LINKS = "s.data->'linkAssessment'";
const AT = `CAST(${LINKS}->>'at' AS TIMESTAMPTZ)`;
const NOT_DONE = `${LINKS}->>'status' IS DISTINCT FROM 'done' OR ${LINKS}->>'version' IS DISTINCT FROM '${VERSION}'`;
/** The time of the newest fingerprint of each value; the own ones are never newer than an assessment that was stored after them. */
const NEWEST = 'WITH newest AS (SELECT kind, fingerprint, simulated, MAX(first_seen_at) AS seen FROM seller_fingerprints GROUP BY kind, fingerprint, simulated)';
/** Whether somebody in this list of the assessment belongs to the other world by now. */
const inOtherWorld = (list) => `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} END) l(e)
      JOIN seller_fingerprints o ON o.seller_id = l.e->>'sellerId' WHERE o.simulated <> CASE WHEN s.data->'simulated' = 'true' THEN TRUE ELSE FALSE END)`;
const OUTDATED = `${LINKS}->'notCompared' IS DISTINCT FROM '0' OR ${LINKS}->'notComparedMore' IS DISTINCT FROM 'false'
    OR EXISTS (SELECT 1 FROM seller_fingerprints m LEFT JOIN newest n ON n.kind = m.kind AND n.fingerprint = m.fingerprint AND n.simulated = m.simulated
      WHERE m.seller_id = s.seller_id AND (n.seen > ${AT} OR m.last_seen_at > ${AT} OR m.ended_at > ${AT}))
    OR ${inOtherWorld(`${LINKS}->'links'`)} OR ${inOtherWorld(`${LINKS}->'group'->'members'`)}`;
const ALL = 'SELECT s.seller_id, s.data FROM sellers s WHERE s.seller_id > ? ORDER BY s.seller_id LIMIT ?';
const LEFT = `${NEWEST} SELECT s.seller_id, s.data FROM sellers s WHERE s.seller_id > ? AND (${NOT_DONE} OR ${OUTDATED}) ORDER BY s.seller_id LIMIT ?`;

const refuse = (message) => { throw Object.assign(new Error(message), { refused: true }); };
const add = (counts, key, n = 1) => { counts[key] = (counts[key] ?? 0) + n; };
const show = (counts) => Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

const keysOf = (prints) => JSON.stringify(prints.map(p => `${p.kind}:${p.fingerprint}`).sort());
const isDone = (data) => data.linkAssessment?.status === 'done' && data.linkAssessment.version === VERSION;

/** Runs `each(row, context)` for all sellers of the pages of `sql`, one after the other, and gives its results to `count`. `at` is taken
 *  before the page is read, so a change of a seller during the run is always the newer one. `prepare(rows)`: once for a page, its answer is
 *  the context. Whoever takes longer than the limit is a failure and writes nothing more. Failures are counted by code; a whole page of
 *  failures ends the run. */
async function forAll({ db, sql, batch, limitMs, prepare = async () => ({}), each, count = () => {} }) {
  const failures = {};
  let sellers = 0;
  for (let after = ''; ;) {
    const at = new Date().toISOString();
    const rows = await db.raw(sql, [after, batch]);
    if (!Array.isArray(rows)) throw Object.assign(new Error('not_the_query'), { code: 'not_the_query' });
    const context = rows.length > 0 ? await prepare(rows) : {};
    let failed = 0;
    for (const { seller_id: sellerId, data } of rows) {
      sellers++;
      let over = false;
      try {
        const result = await withLimit(() => each({ sellerId, data: data ?? {}, at, db: guarded(db, () => over), ...context }), limitMs);
        if (result?.code) throw Object.assign(new Error(result.code), { code: result.code });
        count(result);
      } catch (error) { over = true; failed++; add(failures, codeOf(error)); }
    }
    if (failed === batch) return { sellers, failures, stopped: true };
    if (rows.length < batch) return { sellers, failures, stopped: false };
    after = rows.at(-1).seller_id;
  }
}

/** The first part: every seller is compared with what its last save stated. */
function firstPart({ db, store, key }) {
  return {
    db, sql: ALL, prepare: async (rows) => ({ saved: await store.currentOf(rows.map(r => r.seller_id)) }),
    differs: ({ sellerId, data, saved }) => {
      const held = saved.get(sellerId) ?? [];
      const prints = fingerprintsOf(data, { key });
      return { prints, isNew: keysOf(held) !== keysOf(prints) || held.some(p => p.simulated !== (data.simulated === true)) };
    },
  };
}

async function dryRun({ db, store, key, batch, limitMs, log }) {
  const details = {}, unreadable = {};
  let toSave = 0, without = 0, simulated = 0;
  const part = firstPart({ db, store, key });
  const first = await forAll({ ...part, batch, limitMs, each: async (row) => {
    const { prints, isNew } = part.differs(row);
    if (prints.length === 0) without++;
    if (row.data.simulated === true) simulated++;
    if (isNew) { toSave++; prints.forEach(p => add(details, p.kind)); }
    unreadableKinds(row.data).forEach(k => add(unreadable, k));
  } });
  const second = await forAll({ db, sql: LEFT, batch, limitMs, each: async () => {} });
  log(`sellers: ${first.sellers} (${simulated} simulated, ${without} without a comparable detail)`);
  log(`fingerprints to save: ${toSave} sellers, details: ${show(details)}`);
  log(`stated but not readable: ${show(unreadable)}`);
  log(`assessments to make: ${second.sellers}, those above and those who share a detail with them`);
  log(`failures: ${show(first.failures)}`);
  log('dry run: nothing was written');
  return Object.keys(first.failures).length > 0 ? 1 : 0;
}

async function apply({ db, store, key, batch, limitMs, storeOf, isPostgres, log }) {
  const answers = {};
  let sellersSaved = 0, details = 0, partial = 0, open = 0;
  const assess = async ({ sellerId, data, at, db: own, unread }) => {
    const a = await assessLinks({ sellerId, seller: data, prints: fingerprintsOf(data, { key }), at, store: storeOf(own), groupUntil: performance.now() + limitMs * 0.65, unread });
    await storeAssessment(own, sellerId, a);
    // best effort; what it misses, and who has none yet, is for npm run seller:priority-backfill
    if (data.reviewPriority) await recordReviewPriority({ db: own, sellerId, isPostgres });
    return a.status === 'done' ? a : { code: a.reason };
  };
  const countAnswer = (a) => {
    add(answers, a.blocked ?? 'no_blocked_seller');
    if (a.groupPartial) partial++;
    if (a.notCompared !== 0 || a.notComparedMore) open++;
  };

  const part = firstPart({ db, store, key });
  let finished = 0;
  const saved = await forAll({ ...part, batch, limitMs, each: async (row) => {
    const { prints, isNew } = part.differs(row);
    if (isNew) return { saved: (await storeOf(row.db).saveFingerprints(row.sellerId, prints, { simulated: row.data.simulated === true, at: row.at })).saved };
    // nothing to compare: the finished assessment is the mark that this seller was read, and the others need it
    return prints.length === 0 && !isDone(row.data) ? { finished: await assess(row) } : null;
  }, count: (result) => {
    if (result?.finished) { if (result.finished.code) return; finished++; countAnswer(result.finished); } else if (result) { sellersSaved++; details += result.saved; }
  } });
  log(`fingerprints: ${sellersSaved} of ${saved.sellers} sellers, ${details} details, failures: ${show(saved.failures)}`);
  if (saved.stopped) { log('stopped: every seller of a batch failed; the assessments were not started'); return 1; }

  const made = await forAll({ db, sql: LEFT, batch, limitMs, each: (row) => assess({ ...row, unread: row.unread[row.data.simulated === true] }), count: countAnswer,
    // once for a page, before its sellers look for others
    prepare: async () => ({ unread: { false: await store.unreadSellers({ simulated: false }), true: await store.unreadSellers({ simulated: true }) } }) });
  log(`assessments: ${finished + made.sellers} sellers, failures: ${show(made.failures)}`);
  log(`answers: ${show(answers)}; the wider circle not read completely: ${partial}; not all sellers read: ${open}`);
  if (made.stopped) log('stopped: every seller of a batch failed');
  return [saved, made].some(r => Object.keys(r.failures).length > 0) ? 1 : 0;
}

export async function runBackfillCli({ argv = process.argv.slice(2), env = process.env, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, log = console.log, batch = BATCH, limitMs = LIMIT_MS } = {}) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) { log(USAGE); return 0; }
  if (argv.length !== 1 || !['--dry-run', '--apply'].includes(argv[0])) { log(USAGE); return 2; }
  const resolved = resolvePaymentsHashKey(env);
  if (!resolved.ok) refuse(`refused: ${resolved.reason}`);
  await initDb();
  const isPostgres = () => backendType() === 'postgres';
  if (!isPostgres()) refuse('refused: not_postgres');
  const db = getDb();
  const storeOf = (own) => createLinkStore({ db: own, isPostgres });
  const store = storeOf(db);
  // any read of the table tells whether it is there
  await store.ownOf('-').catch(error => refuse(`refused: ${codeOf(error)}`));
  return (argv[0] === '--apply' ? apply : dryRun)({ db, store, storeOf, isPostgres, key: resolved.secret, batch, limitMs, log });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // a database message can carry values: only our own refusals are printed as they are
  runBackfillCli().then(code => process.exit(code)).catch(err => { console.error(`seller:link-backfill: ${err.refused ? err.message : codeOf(err)}`); process.exit(1); });
}
