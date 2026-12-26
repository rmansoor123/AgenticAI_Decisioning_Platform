// backend/services/seller-risk/links/backfill-cli.js — fingerprints and link assessments for the sellers that were there before (plan S2
// Task 4). Run by the controller, only with the user's approval. First the fingerprints of all, then the assessments, because a seller
// can only be linked to one whose fingerprints are there.
//
// What is left to do follows from the tables alone, so a run that was stopped is started again with the same command, and a run after a
// finished one finds nothing to do. Left are: sellers without a finished assessment, and sellers who share a detail with somebody
// whose fingerprint came after their assessment (for example the first sign-ups after the migration, before this ran).
// A new PAYMENTS_HASH_KEY makes all fingerprints worthless; this command does not notice that.
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { resolvePaymentsHashKey } from '../../payments/hash-key.js';
import { withLimit, LIMIT_MS } from '../assess.js';
import { assessLinks, codeOf, VERSION } from './assess.js';
import { fingerprintsOf } from './fingerprint.js';
import { unreadableKinds } from './kinds.js';
import { storeAssessment } from './record.js';
import { createLinkStore } from './store.js';

export const USAGE = `Usage: npm run seller:link-backfill -- --dry-run | --apply
  --dry-run   counts what is left to do; writes nothing
  --apply     saves the fingerprints of all sellers that are left, then their link assessments
  --help, -h  prints this
Prints numbers only. May be stopped and started again. Needs DB_BACKEND=postgres, PAYMENTS_HASH_KEY and migration 034.`;
export const BATCH = 100;

const NOT_DONE = `(s.data->'linkAssessment'->>'status' IS DISTINCT FROM 'done' OR s.data->'linkAssessment'->>'version' IS DISTINCT FROM '${VERSION}')`;
/** The time of the newest fingerprint of each value; the own ones are never newer than an assessment that was stored after them. */
const NEWEST = 'WITH newest AS (SELECT kind, fingerprint, simulated, MAX(first_seen_at) AS seen FROM seller_fingerprints GROUP BY kind, fingerprint, simulated)';
const OUTDATED = `EXISTS (SELECT 1 FROM seller_fingerprints m JOIN newest n ON n.kind = m.kind AND n.fingerprint = m.fingerprint AND n.simulated = m.simulated
    WHERE m.seller_id = s.seller_id AND n.seen > CAST(s.data->'linkAssessment'->>'at' AS TIMESTAMPTZ))`;
const page = (where, before = '') => `${before} SELECT s.seller_id, s.data FROM sellers s WHERE s.seller_id > ? AND ${where} ORDER BY s.seller_id LIMIT ?`;
const PAGES = { fingerprints: page(NOT_DONE), assessments: page(`(${NOT_DONE} OR ${OUTDATED})`, NEWEST) };

const refuse = (message) => { throw Object.assign(new Error(message), { refused: true }); };
const add = (counts, key, n = 1) => { counts[key] = (counts[key] ?? 0) + n; };
const show = (counts) => Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

/** Runs `each(row, at)` for all sellers that are left, page by page. `at` is taken before the page is read, so a change of a seller during
 *  the run is always the newer one. Failures are counted by code; a whole page of failures ends the run. */
async function forAll(db, sql, batch, each) {
  const failures = {};
  let sellers = 0;
  for (let after = ''; ;) {
    const at = new Date().toISOString();
    const rows = await db.raw(sql, [after, batch]);
    if (!Array.isArray(rows)) throw Object.assign(new Error('not_the_query'), { code: 'not_the_query' });
    let failed = 0;
    for (const { seller_id: sellerId, data } of rows) {
      sellers++;
      const code = await withLimit(() => each(sellerId, data ?? {}, at), LIMIT_MS).then(c => c ?? null, codeOf);
      if (code !== null) { failed++; add(failures, code); }
    }
    if (failed === batch) return { sellers, failures, stopped: true };
    if (rows.length < batch) return { sellers, failures, stopped: false };
    after = rows.at(-1).seller_id;
  }
}

async function dryRun({ db, key, batch, log }) {
  const details = {}, unreadable = {};
  let without = 0, simulated = 0;
  const first = await forAll(db, PAGES.fingerprints, batch, async (_id, data) => {
    const prints = fingerprintsOf(data, { key });
    if (prints.length === 0) without++;
    if (data.simulated === true) simulated++;
    prints.forEach(p => add(details, p.kind));
    unreadableKinds(data).forEach(k => add(unreadable, k));
  });
  const second = await forAll(db, PAGES.assessments, batch, async () => {});
  log(`fingerprints to save: ${first.sellers} sellers (${simulated} simulated, ${without} without a comparable detail)`);
  log(`details: ${show(details)}`);
  log(`stated but not readable: ${show(unreadable)}`);
  log(`assessments to make: ${second.sellers}, and those who share a detail with a seller above`);
  log(`failures: ${show(first.failures)}`);
  log('dry run: nothing was written');
  return Object.keys(first.failures).length > 0 ? 1 : 0;
}

async function apply({ db, store, key, batch, log }) {
  let details = 0;
  const saved = await forAll(db, PAGES.fingerprints, batch, async (sellerId, data, at) => {
    details += (await store.saveFingerprints(sellerId, fingerprintsOf(data, { key }), { simulated: data.simulated === true, at })).saved;
  });
  log(`fingerprints: ${saved.sellers} sellers, ${details} details, failures: ${show(saved.failures)}`);
  if (saved.stopped) { log('stopped: every seller of a batch failed; the assessments were not started'); return 1; }

  const answers = {};
  let partial = 0;
  const made = await forAll(db, PAGES.assessments, batch, async (sellerId, seller, at) => {
    const a = await assessLinks({ sellerId, seller, prints: fingerprintsOf(seller, { key }), at, store, groupUntil: performance.now() + LIMIT_MS * 0.65 });
    await storeAssessment(db, sellerId, a);
    if (a.status !== 'done') return a.reason;
    add(answers, a.blocked ?? 'no_blocked_seller');
    if (a.groupPartial) partial++;
    return null;
  });
  log(`assessments: ${made.sellers} sellers, failures: ${show(made.failures)}`);
  log(`answers: ${show(answers)}; the wider circle not read completely: ${partial}`);
  if (made.stopped) log('stopped: every seller of a batch failed');
  return [saved, made].some(r => Object.keys(r.failures).length > 0) ? 1 : 0;
}

export async function runBackfillCli({ argv = process.argv.slice(2), env = process.env, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, log = console.log, batch = BATCH } = {}) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) { log(USAGE); return 0; }
  if (argv.length !== 1 || !['--dry-run', '--apply'].includes(argv[0])) { log(USAGE); return 2; }
  const resolved = resolvePaymentsHashKey(env);
  if (!resolved.ok) refuse(`refused: ${resolved.reason}`);
  await initDb();
  const isPostgres = () => backendType() === 'postgres';
  if (!isPostgres()) refuse('refused: not_postgres');
  const db = getDb();
  const store = createLinkStore({ db, isPostgres });
  // any read of the table tells whether it is there
  await store.ownOf('-').catch(error => refuse(`refused: ${codeOf(error)}`));
  return (argv[0] === '--apply' ? apply : dryRun)({ db, store, key: resolved.secret, batch, log });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // a database message can carry values: only our own refusals are printed as they are
  runBackfillCli().then(code => process.exit(code)).catch(err => { console.error(`seller:link-backfill: ${err.refused ? err.message : codeOf(err)}`); process.exit(1); });
}
