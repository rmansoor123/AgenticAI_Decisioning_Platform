// backend/services/kya/simulator/cli.js
/**
 * Controller CLI (plan K1 R10, ruling 19): npm run kya:simulate -- --seed N [--minutes 20] [--speed 10] --reviewer-tokens <fileA>,<fileB>
 *   [--dry-run] | --cleanup <runId> [--include-kept] | --status <runId>
 * --profile k2 (plan K2 Task 6) adds mandate abuse, listing pages and what follows a checkout: the hand-over to Payments and the
 * issuer's decision, both produced to Kafka from here (score-k2.js scores it). --commerce (plan K3 Task 3) adds agent farms and
 * their benign lookalikes, their 48 hours pressed into the run (farm-plan.js: such a run says nothing about accuracy).
 * --profile k4 (plan K4 Task 5) is a K2 run with a few more purchases, and then its aftermath (live-k4.js): account holders dispute purchases,
 * operators revoke keys, KYA proposes who should pay. It needs migration 033, Payments' disputes and KYA's liability on.
 * Free (no LLM). A run plays the seeded plan through the REAL gateway ingress (KYA_INGRESS_ORIGIN, which must answer
 * ingress enabled), enrols principals in process (the simulated account system) on Postgres, acts as the analyst through the
 * analyst API (SAFETY_ADMIN_TOKEN + two reviewer token files: never printed), and writes the run's labels to kya_ground_truth
 * only after the last request. Refuses: K2-K4 seeds, the offline floor seeds, missing KYA_HASH_KEY, a non-Postgres db, a
 * missing migration 030, a gateway whose ingress is off or that ignores the run header (run_tags_off: the rows would be real). At the end the stored run is scored exactly as kya:floor-live
 * does it (score.js): a step that cannot be scored (skipped, no answer, too late) or a failed review is run_incomplete, exit 1. Output: counts and codes only.
 */
import 'dotenv/config';
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { SIM_RUN_ID_RE, safeErrorCode } from '../constants.js';
import { resolveKyaHashKey } from '../hash-key.js';
import { resolveIngressOrigin } from '../origin.js';
import { isMissingKyaTable, isMissingKyaK2Table } from '../tables.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { createKyaStores } from '../stores.js';
import { PrincipalService } from '../principals.js';
import { planRun, PLAN_DEFAULTS, SPEED_MAX } from './plan.js';
import { planK2Run } from './plan-k2.js';
import { createHandOvers } from './payment-event.js';
import { awaitSettlement, exitCodeOfK2, failureOfK2, floorOfK2, scoreStoredK2Run, summaryOfK2 } from './score-k2.js';
import { planK4Run, resolveDisputes } from './plan-k4.js';
import { floorOfK4, scoreStoredK4Run } from './score-k4.js';
import { DISPUTE_DAY_MS, createDisputeDesk, playAftermath } from './live-k4.js';
import { clockWithEvents, createKeyRevoker, credentialEventsOf } from './aftermath.js';
import { simRunIdFor, MAX_SEED } from './ids.js';
import { runPlan, answerClass, storePages } from './runner.js';
import { scoreOutcomes, scoreStoredRun, LOG_SETTLE_MS, problemCounts, summaryOf, failureOf, exitCodeOf } from './score.js';
import { httpTransport } from './agent-client.js';
import { createHttpAnalyst } from './analyst-client.js';
import { GroundTruthStore } from './ground-truth-store.js';
import { RUN_READ_TIMEOUT_MS, cleanupRun, countRunRows, countPaymentsRows, isKeptRun } from './cleanup.js';
import { FLOOR_SEEDS, KEPT_SEEDS, K3_NOT_LIVE_SEEDS, K4_NAMED_SEEDS, K4_SEED_SETS, TRAINING_SEEDS, isReservedSeed, isTrainingSeed } from './seed-rules.js';

const DEFAULT_SPEED = 10;
const PROFILES = ['k1', 'k2', 'k4'];
/** What a K4 seed may be used for here. */
const K4_LIVE_PURPOSES = ['live', 'disposable', 'development'];
const k4PurposeOf = (seed) => K4_LIVE_PURPOSES.find(p => K4_SEED_SETS[p].includes(seed));
export const USAGE = `Usage: npm run kya:simulate -- --seed N --reviewer-tokens <fileA>,<fileB> [--minutes ${PLAN_DEFAULTS.minutes}] [--speed ${DEFAULT_SPEED}] [--profile k1|k2|k4] [--commerce] [--dispute-day-ms N] [--dry-run]
       npm run kya:simulate -- --cleanup <runId> [--include-kept] | --status <runId>
  --seed N            0-${MAX_SEED}; not 3011-3016 (offline floor seeds) nor 3101-3106 / 3201-3999 (K2-K4) nor ${TRAINING_SEEDS.from}-${TRAINING_SEEDS.to} (model training), nor ${K3_NOT_LIVE_SEEDS.join(' / ')} (K3, not live)
  --minutes M         simulated minutes (10-120)
  --speed S           simulated seconds per real second (1-${SPEED_MAX}, default ${DEFAULT_SPEED}): 20 simulated minutes take two real minutes at ${DEFAULT_SPEED}
  --profile P         k1 (default): cryptographic attacks and benign shopping; k2: also mandate abuse, listing injection, payments
                      (needs migration 031, Kafka and a gateway with verification on)
                      k4: k2, then disputes with known causes and what KYA proposes (needs migration 033, disputes and liability on);
                      seeds ${K4_LIVE_PURPOSES.map(p => K4_SEED_SETS[p]).map(l => (l.length > 1 ? `${l[0]}-${l.at(-1)}` : l[0])).join(', ')} only. Do not restart the gateway during the run. If the gateway's drafter is on, it drafts each dispute (paid)
  --dispute-day-ms N  with --profile k4: how long a day after the purchases takes (${DISPUTE_DAY_MS.min}-${DISPUTE_DAY_MS.max}, default ${DISPUTE_DAY_MS.default}); 26 days, then the last decisions and sweeps
  --commerce          with --profile k2: also agent farms and the honest shoppers that resemble them. 48 simulated hours are pressed
                      into the run's minutes, so every principal is new; the output says commerce.compressed
  --reviewer-tokens   two files, each holding one per-reviewer token (npm run safety:reviewers); the analyst steps need two reviewers
  --dry-run           plan and print the counts; no DB, no HTTP
  --cleanup RUN       count, then delete the run's rows from the kya_* tables, its kya risk events and the reserve postings of its operators; rows Payments made of the
                      run are only counted: exit 3 and the command that removes them
  --include-kept      allow --cleanup of a kept run (seeds ${KEPT_SEEDS.join(', ')})
  --status RUN        print the run's row counts per table, the reserve postings of its operators included
Exit code: 0 done, and for a run: no attack accepted, each refused for its own reason, every benign request verified; 2 the
run is complete but not that; 1 refused, failed or run_incomplete (its labels are written, but the run cannot be scored); 3 cleaned up, but Payments
still holds rows of the run. A k2 run also needs every abuse refused for its own reason, each race within its cap with a winner, and balanced mandates for 0.
Free: no LLM. Needs KYA_HASH_KEY, DB_BACKEND=postgres, migration 030; a run also needs SAFETY_ADMIN_TOKEN and the gateway running with KYA_INGRESS_ENABLED=true and
KYA_SIM_RUN_TAGS=true (run_tags_off otherwise).`;
const FLAGS = Object.freeze({ seed: 'value', minutes: 'value', speed: 'value', profile: 'value', 'dispute-day-ms': 'value', commerce: 'boolean', 'reviewer-tokens': 'value', 'dry-run': 'boolean', cleanup: 'value', 'include-kept': 'boolean', status: 'value' });
/** What a reviewer token looks like (reviewer-store.js resolves 20-200 characters), and what a header can carry. */
const TOKEN_RE = /^[\x21-\x7e]{20,200}$/;
const STATUS_TIMEOUT_MS = 10000;
const fault = (code) => Object.assign(new Error(code), { code });
/** Plain digits only: Number() would read '' as 0 and accept 1e3 or 0x10. */
const int = (v, name, lo, hi, dflt) => { if (v === undefined) return dflt; const n = /^\d{1,6}$/.test(v) ? Number(v) : NaN; if (!(n >= lo && n <= hi)) throw new Error(`--${name} must be an integer ${lo}-${hi}`); return n; };

export function parseOptions(values) {
  if (values.cleanup !== undefined || values.status !== undefined) {
    const mode = values.cleanup !== undefined ? 'cleanup' : 'status';
    const allowed = mode === 'cleanup' ? ['cleanup', 'include-kept'] : ['status'];
    if (Object.keys(values).some(k => !allowed.includes(k))) throw new Error(`--${mode} takes no other flags`);
    const runId = values[mode];
    if (typeof runId !== 'string' || !SIM_RUN_ID_RE.test(runId)) throw new Error(`--${mode} needs a run id`);
    const includeKept = values['include-kept'] === true;
    if (mode === 'cleanup' && isKeptRun(runId) && !includeKept) throw fault('run_kept');
    return { mode, runId, ...(mode === 'cleanup' ? { includeKept } : {}) };
  }
  if (values['include-kept'] !== undefined) throw new Error('--include-kept needs --cleanup');
  const seed = int(values.seed, 'seed', 0, MAX_SEED, undefined);
  if (seed === undefined) throw new Error('--seed is required (see --help)');
  if (isReservedSeed(seed) || isTrainingSeed(seed)) throw fault('seed_reserved_for_k2_k4');
  if (FLOOR_SEEDS.includes(seed)) throw fault('seed_floor_offline_only');
  if (K3_NOT_LIVE_SEEDS.includes(seed)) throw fault('seed_purpose_mismatch');
  const profile = values.profile ?? PROFILES[0];
  if (!PROFILES.includes(profile)) throw new Error('--profile must be k1, k2 or k4');
  if (profile === 'k4' ? !k4PurposeOf(seed) : K4_NAMED_SEEDS.includes(seed)) throw fault('seed_purpose_mismatch');
  if (profile !== 'k4' && values['dispute-day-ms'] !== undefined) throw new Error('--dispute-day-ms needs --profile k4');
  const commerce = values.commerce === true;
  if (commerce && profile !== 'k2') throw new Error('--commerce needs --profile k2');
  const dryRun = values['dry-run'] === true;
  const tokens = values['reviewer-tokens'] === undefined ? [] : values['reviewer-tokens'].split(',').map(f => f.trim()).filter(Boolean);
  if (!dryRun && (tokens.length !== 2 || tokens[0] === tokens[1])) throw new Error('--reviewer-tokens needs two files');
  return { mode: 'run', seed, minutes: int(values.minutes, 'minutes', 10, 120, PLAN_DEFAULTS.minutes), speed: int(values.speed, 'speed', 1, SPEED_MAX, DEFAULT_SPEED), profile, commerce, tokenFiles: tokens, dryRun, ...(profile === 'k4' ? { dayMs: int(values['dispute-day-ms'], 'dispute-day-ms', DISPUTE_DAY_MS.min, DISPUTE_DAY_MS.max, DISPUTE_DAY_MS.default) } : {}) };
}

/** A usage error without what was typed: a stray argument may be a token. */
const usageError = (e) => e.code || e.message.replace(/^(unexpected argument) [^]*$/, '$1 (see --help)').replace(/^(unknown flag --[a-z-]{0,32})[^]*$/, '$1 (see --help)');

function readReviewerTokens(files) {
  let tokens;
  try { tokens = files.map(f => readFileSync(f, 'utf8').trim()); } catch { throw fault('reviewer_token_unreadable'); }
  if (!tokens.every(t => TOKEN_RE.test(t))) throw fault('reviewer_token_invalid');
  if (tokens[0] === tokens[1]) throw fault('reviewer_tokens_identical');
  return tokens;
}

async function defaultDeps() {
  const [db, streaming] = await Promise.all([import('../../../shared/common/database-factory.js'), import('../../../streaming/streaming-factory.js')]);
  return { getStreamingBackend: streaming.getStreamingBackend, getStreamingBackendType: streaming.getStreamingBackendType, initializeDb: db.initializeDb, getDbOps: db.getDbOps, getDbBackendType: db.getDbBackendType, fetchImpl: fetch, sleep: (ms) => new Promise(r => setTimeout(r, ms)) };
}

const counted = (counts) => Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(', ');
const tally = (list) => list.reduce((t, k) => ({ ...t, [k]: (t[k] || 0) + 1 }), {});

export async function main(argv = process.argv.slice(2), { env = process.env, out = console.log, err = console.error, now = Date.now, deps = null } = {}) {
  let opts;
  try {
    const p = parseFlags(argv, FLAGS);
    if (p.help) { out(USAGE); return 0; }
    opts = parseOptions(p.values);
  } catch (e) { err(usageError(e)); return 1; }
  const refuse = (reason) => { err(`refused: ${reason}`); return 1; };
  const k4 = opts.profile === 'k4';
  const k2 = opts.profile === 'k2' || k4;   // K4 is a K2 run with an aftermath
  let started = null;   // the K4 run whose rows are in the database
  /** A K4 run that stopped is worth nothing, and its open disputes go on changing: says how to remove it. */
  const stopped = () => {
    if (started) err(`run ${started} is not usable; clean up: npm run kya:simulate -- --cleanup ${started}${isKeptRun(started) ? ' --include-kept' : ''}, then npm run payments:simulate -- --cleanup ${started}`);
    return 1;
  };
  const planOf = (anchorMs) => (k4 ? planK4Run : k2 ? planK2Run : planRun)({ ...(k4 ? { purpose: k4PurposeOf(opts.seed) } : {}), runId: simRunIdFor(opts.seed, anchorMs), seed: opts.seed, minutes: opts.minutes, speed: opts.speed, ...(opts.commerce ? { commerce: { compressed: true } } : {}) });
  const minute = () => Math.floor(now() / 60000) * 60000;
  if (opts.mode === 'run' && opts.dryRun) {
    const plan = planOf(minute());
    out(JSON.stringify({ runId: plan.runId, dryRun: true, ...(plan.commerce ? { commerce: plan.commerce } : {}), counts: plan.counts }));
    return 0;
  }
  const key = resolveKyaHashKey(env);
  if (!key.ok) return refuse(key.reason);
  try {
    if (env.DB_BACKEND !== 'postgres') return refuse('db_backend_not_postgres');   // before the factory: for any other value it creates a SQLite file
    const d = deps ?? await defaultDeps();
    await d.initializeDb();
    if (d.getDbBackendType() !== 'postgres') return refuse('db_backend_not_postgres');   // it falls back when Postgres does not answer
    const getDb = d.getDbOps;
    try { await getDb().count('kya_requests'); } catch (e) { return refuse(isMissingKyaTable(e) ? 'migration_030_missing' : `db_probe_failed:${safeErrorCode(e)}`); }
    if (opts.mode !== 'run') {
      const { runId } = opts;
      const hasher = createKeyedHasher(key.secret);
      const rows = await countRunRows({ getDb, runId, hasher });
      const paymentsRows = await countPaymentsRows({ getDb, runId });
      const left = Object.keys(paymentsRows).length > 0;
      out(JSON.stringify({ runId, rows, ...(left ? { paymentsRows } : {}) }));
      if (opts.mode !== 'cleanup') return 0;
      out(JSON.stringify({ runId, deleted: await cleanupRun({ getDb, runId, hasher, includeKept: opts.includeKept }) }));
      if (!left) return 0;
      err(`payments_rows_left: ${counted(paymentsRows)}; run: npm run payments:simulate -- --cleanup ${runId}`);
      return 3;
    }
    if (k2) {
      try { await getDb().count('kya_verifications'); } catch (e) { return refuse(isMissingKyaK2Table(e) ? 'migration_031_missing' : `db_probe_failed:${safeErrorCode(e)}`); }
    }
    const origin = resolveIngressOrigin(env);   // the origin the gateway verifies: a raw setting could make every signature wrong
    if (!origin) return refuse('config_invalid:origin');
    if (!env.SAFETY_ADMIN_TOKEN) return refuse('admin_token_missing');
    let reviewerTokens;
    try { reviewerTokens = readReviewerTokens(opts.tokenFiles); } catch (e) { return refuse(safeErrorCode(e)); }
    const st = await d.fetchImpl(`${origin}/api/kya/status`, { redirect: 'error', signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) }).then(r => r.json()).catch(() => null);
    if (st?.data?.ingress?.enabled !== true) return refuse('ingress_disabled (start the gateway with KYA_INGRESS_ENABLED=true)');
    if (st.data.replayStore?.available === false) return refuse('replay_store_unavailable (no signed request can verify without Redis)');
    if (st.data.verifier?.simRunTags !== true) return refuse('run_tags_off (start the gateway with KYA_SIM_RUN_TAGS=true)');
    let streaming = null;
    if (k2) {
      if (st.data.verification?.enabled === false) return refuse('verification_off (the gateway would verify no checkout)');
      streaming = await d.getStreamingBackend();
      if (d.getStreamingBackendType() !== 'kafka') return refuse('kafka_unavailable (the hand-over to Payments needs it)');
    }
    const desk = k4 ? createDisputeDesk({ origin, adminToken: env.SAFETY_ADMIN_TOKEN, reviewerTokens, fetchImpl: d.fetchImpl }) : null;
    if (k4) {
      if (st.data.liability?.enabled !== true) return refuse('liability_off (the gateway would propose nothing)');
      if (!await desk.isOn()) return refuse('disputes_off (Payments would take no dispute, or the admin token is not the gateway\'s)');
    }
    const plan = planOf(minute());
    if (Object.values(await countRunRows({ getDb, runId: plan.runId })).some(n => n > 0)) return refuse('run_exists (a run id is one seed and one minute: wait a minute, or clean it up)');
    const stores = createKyaStores({ getDb });
    if (k4) started = plan.runId;
    if (k2) await storePages({ plan, stores, nowMs: now() });
    const handOvers = k2 ? createHandOvers({ plan, stores, publish: (topic, k, value) => streaming.produce(topic, k, value), clock: now }) : null;
    const startMs = now() + 1000;
    const toTime = (at) => startMs + at / opts.speed;
    const principals = new PrincipalService({ stores, hasher: createKeyedHasher(key.secret), clock: now });
    const analyst = createHttpAnalyst({ origin, adminToken: env.SAFETY_ADMIN_TOKEN, reviewerTokens, fetchImpl: d.fetchImpl });
    out(JSON.stringify({ runId: plan.runId, counts: plan.counts, realSeconds: Math.round(plan.windowMs / opts.speed / 1000) }));
    const until = async (ms) => { for (let w = ms - now(); w > 0; w = ms - now()) await d.sleep(Math.ceil(w)); };
    const clock = k4 ? clockWithEvents({ now, until }, credentialEventsOf(plan, { principals, toTime })) : { now, until };
    const outcomes = await runPlan({ plan, origin, send: httpTransport(origin), clock, toTime, analyst, principals, onCheckout: handOvers?.onCheckout });
    const handoffs = new Map(handOvers?.handoffs);   // as they are now: one that ends later does not count
    // the stored labels say what only this process knows (the run's problems); then the run is read back and scored
    const seen = (k4 ? floorOfK4 : k2 ? floorOfK2 : scoreOutcomes)(plan, outcomes, { found: Array(analyst.stats.failed).fill('run:analyst_review_failed') });
    const resolved = k4 ? resolveDisputes(plan, { outcomes, handoffs }) : null;
    const labels = await new GroundTruthStore({ getDb }).writeLabels(plan.runId, resolved?.labels ?? plan.labels, outcomes, { problems: problemCounts(seen.problems), handoffs });
    if (k2) await awaitSettlement({ getDb, runId: plan.runId, requestIds: outcomes.filter(o => handoffs.get(o.stepId)?.issuer).map(o => o.requestId), pause: () => d.sleep(LOG_SETTLE_MS) });
    const score = await (k4 ? scoreStoredK4Run : k2 ? scoreStoredK2Run : scoreStoredRun)({ getDb, runId: plan.runId, settle: () => d.sleep(LOG_SETTLE_MS) });
    out(JSON.stringify({
      runId: plan.runId, ...(plan.commerce ? { commerce: plan.commerce } : {}), requests: outcomes.length, verdicts: tally(outcomes.map(o => (o.skipped ? `skipped:${o.skipped}` : answerClass(o) ?? `http_${o.status}`))),
      labels, analyst: analyst.stats, maxLagMs: outcomes.reduce((m, o) => Math.max(m, o.lagMs ?? 0), 0), ...(k2 ? { ...summaryOfK2(score), verifyMs: score.verifyMs } : summaryOf(score))
    }));
    const failure = k2 ? failureOfK2(score) : failureOf(score, 'run_incomplete');
    if (failure) err(failure);
    const code = (k2 ? exitCodeOfK2 : exitCodeOf)(score);
    if (code === 1) return stopped();
    if (!k4) return code;   // disputes on a run that cannot be scored would say nothing
    if (resolved.problems.length) { err(`disputes_incomplete: ${counted(problemCounts(resolved.problems))}`); return stopped(); }
    const { liability } = createKyaStores({ getDb });
    const disputes = await playAftermath({
      plan, disputes: resolved.disputes, truth: plan.truth, desk, cases: () => liability.listByRun(plan.runId, { timeoutMs: RUN_READ_TIMEOUT_MS }), produce: (topic, k, value) => streaming.produce(topic, k, value),
      revoke: createKeyRevoker(plan, { origin, send: httpTransport(origin), now }), now, sleep: d.sleep, dayMs: opts.dayMs, sweepsBefore: st.data.liability.sweeps ?? 0
    });
    out(JSON.stringify({ runId: plan.runId, disputes }));
    if (Object.keys(disputes.problems).length) { err(`disputes_incomplete: ${counted(disputes.problems)}`); return stopped(); }
    return code;
  } catch (e) { err(`failed: ${safeErrorCode(e)}`); return stopped(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
