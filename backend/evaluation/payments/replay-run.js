// backend/evaluation/payments/replay-run.js
/**
 * npm run payments:replay-run -- --run-id PSIM-<seed>_<ts> --buyers N --minutes M --history-days D [--patterns a,b|none]
 * Live vs replay for one simulator run (final review I2). Re-plans the run from its id (seed + anchor) and the run's own
 * merchants, replays it OFFLINE through the real ingestion in one global ts order (replay.js, in-memory db), and prints the
 * per-pattern band counts beside the live ones (simulator/report.js summarizeRun) and their difference. The flags must be
 * the ones the run was produced with; `planMatchesLive` says whether the re-planned checkout and label counts equal the
 * live run's. Inputs read from Postgres, READ-ONLY: the run's merchant ids (pay_checkouts), the ATO-linked IPs exactly as the
 * simulator CLI resolved them at the anchor, and those IPs' auth events (ip, ts, band only) for the replay's linkage reads.
 * Any hash key works for the replay: features depend on hash EQUALITY only. Output: counts only (no ids, keys or IPs).
 * Free: no LLM, no Kafka, writes nothing.
 */
import 'dotenv/config';   // DB_BACKEND=postgres lives in .env; without it the factory would fall back to SQLite (final re-review N2)
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { BANDS, atLeast } from '../../agents/core/payment-risk/bands.js';
import { createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';
import { EventStore } from '../../agents/core/account-security/events.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CheckoutStore } from '../../services/payments/stores.js';
import { RUN_ID_RE, errorCode } from '../../services/payments/constants.js';
import { planRun, PATTERNS } from '../../services/payments/simulator/plan.js';
import { simRunIdFor } from '../../services/payments/simulator/ids.js';
import { resolveAtoLinkedIps } from '../../services/payments/simulator/ato-linkage-source.js';
import { summarizeRun } from '../../services/payments/simulator/report.js';
import { ATO_LINKAGE_DAYS } from '../../services/payments/ato-linkage.js';
import { replayPaymentsPlan } from './replay.js';
import { EVAL_SECRET } from './seeds.js';

const DAY = 86400e3;
const zero = () => Object.fromEntries(BANDS.map(b => [b, 0]));
export const USAGE = 'Usage: npm run payments:replay-run -- --run-id PSIM-<seed>_<YYYYMMDDTHHMM> --buyers N --minutes M --history-days D [--patterns a,b|none]';
const FLAGS = Object.freeze({ 'run-id': 'value', buyers: 'value', minutes: 'value', 'history-days': 'value', patterns: 'value' });

/** Inverse of simRunIdFor: { seed, anchorMs } of a simulator run id, or an error (round-trip checked). */
export function parseSimRunId(runId) {
  const m = /^PSIM-(\d{1,4})_(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})$/.exec(String(runId));
  if (!m || !RUN_ID_RE.test(runId)) throw new Error('--run-id must be a simulator run id PSIM-<seed>_<YYYYMMDDTHHMM>');
  const seed = Number(m[1]);
  const anchorMs = Date.parse(`${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:00.000Z`);
  if (!Number.isFinite(anchorMs) || simRunIdFor(seed, anchorMs) !== runId) throw new Error('--run-id must be a simulator run id PSIM-<seed>_<YYYYMMDDTHHMM>');
  return { seed, anchorMs };
}

/** Same benign / byPattern shape as simulator/report.js summarizeRun, from the replay's scores. */
export function bandCounts(plan, scores) {
  const patternOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const benign = zero();
  const byPattern = {};
  for (const s of scores) {
    const p = patternOf.get(s.checkoutId);
    const t = p ? (byPattern[p] ||= zero()) : benign;
    if (Object.hasOwn(t, s.band)) t[s.band]++;
  }
  return { benign, byPattern };
}

/** Offline replay of a run in global ts order: per-pattern band counts. */
export async function replayRunBands({ runId, buyers, minutes, historyDays, patterns = PATTERNS, merchants, atoLinked = [], atoRows = [], weights = PAYMENTS_WEIGHTS }) {
  const { seed, anchorMs } = parseSimRunId(runId);
  const plan = planRun({ runId, seed, hasher: createKeyedHasher(EVAL_SECRET), merchants, buyers, anchorMs, minutes, historyDays, patterns: [...patterns], atoLinked });
  const { db } = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights, atoRows });
  const scores = [...db.tables.get('pay_scores').values()].map(r => r.data);
  return {
    runId, order: 'global_ts', weightsVersion: weights.version, checkouts: plan.counts.checkouts, labels: plan.labels.length, scored: scores.length,
    ...bandCounts(plan, scores)
  };
}

/** The live run's own inputs (read-only): merchant ids, the ATO-linked IPs as the simulator CLI resolved them, their auth events. */
export async function gatherRunInputs({ getDb, runId, anchorMs, historyDays, minutes, patterns = PATTERNS }) {
  const checkouts = await new CheckoutStore({ getDb }).listByRun(runId);
  const merchants = [...new Set(checkouts.filter(c => c.ts).map(c => c.merchantId))].sort();
  // exactly as the simulator CLI: linked IPs are resolved only when ato_linked_spend is planned
  const atoLinked = patterns.includes('ato_linked_spend') ? await resolveAtoLinkedIps({ getDb, nowMs: anchorMs }) : [];
  const sinceIso = new Date(anchorMs - minutes * 60e3 - historyDays * DAY - ATO_LINKAGE_DAYS * DAY).toISOString();
  const untilIso = new Date(anchorMs).toISOString();
  const events = new EventStore({ getDb });
  const atoRows = [];
  for (const l of atoLinked) {
    for (const e of await events.listAll({ by: 'ip', key: l.ip, sinceIso, untilIso })) atoRows.push({ eventId: e.eventId, ip: e.ip, ts: e.ts, score: { band: e.score?.band ?? null } });
  }
  return { merchants, atoLinked, atoRows };
}

const highPlus = (t) => (t ? Object.entries(t).filter(([b]) => atLeast(b, 'high')).reduce((s, [, n]) => s + n, 0) : 0);

/** live - replay per band, and the high-or-above counts side by side, for benign and every pattern. */
export function compareBands(live, replay) {
  const keys = ['benign', ...PATTERNS];
  const of = (r, k) => (k === 'benign' ? r.benign : r.byPattern[k]) ?? zero();
  return Object.fromEntries(keys.filter(k => k === 'benign' || live.byPattern[k] || replay.byPattern[k]).map(k => {
    const a = of(live, k); const b = of(replay, k);
    return [k, { liveHighPlus: highPlus(a), replayHighPlus: highPlus(b), delta: Object.fromEntries(BANDS.map(x => [x, (a[x] ?? 0) - (b[x] ?? 0)])) }];
  }));
}

function int(v, name, lo, hi) {
  const n = Number(v);
  if (v === undefined || String(v).trim() === '' || !Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi} (the value the run was produced with)`);
  return n;
}

async function defaultDeps() {
  const db = await import('../../shared/common/database-factory.js');
  return { initializeDb: db.initializeDb, getDbOps: db.getDbOps, getDbBackendType: db.getDbBackendType };
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, deps = null } = {}) {
  let opts;
  try {
    const parsed = parseFlags(argv, FLAGS);
    if (parsed.help) { out(USAGE); return 0; }
    const v = parsed.values;
    const { anchorMs } = parseSimRunId(v['run-id']);
    const patterns = v.patterns === undefined ? [...PATTERNS] : v.patterns === 'none' ? [] : v.patterns.split(',').map(s => s.trim()).filter(Boolean);
    if (patterns.some(p => !PATTERNS.includes(p))) throw new Error('unknown pattern');
    opts = { runId: v['run-id'], anchorMs, patterns, buyers: int(v.buyers, 'buyers', 5, 1000), minutes: int(v.minutes, 'minutes', 30, 240), historyDays: int(v['history-days'], 'history-days', 1, 30) };
  } catch (e) { err(e.message); return 1; }
  try {
    const d = deps ?? await defaultDeps();
    await d.initializeDb();
    if (d.getDbBackendType() !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }
    const getDb = d.getDbOps;
    const live = await summarizeRun({ getDb, runId: opts.runId });
    if (!live.checkouts) { err('refused: run_not_found'); return 1; }
    const inputs = await gatherRunInputs({ getDb, ...opts });
    const replay = await replayRunBands({ ...opts, ...inputs });
    out(JSON.stringify({
      runId: opts.runId, weightsVersion: replay.weightsVersion,
      planMatchesLive: replay.checkouts === live.checkouts && Object.keys(replay.byPattern).sort().join() === Object.keys(live.byPattern).sort().join(),
      live: { order: 'kafka_partitions', checkouts: live.checkouts, scored: live.scored, benign: live.benign, byPattern: live.byPattern },
      replay: { order: replay.order, checkouts: replay.checkouts, scored: replay.scored, benign: replay.benign, byPattern: replay.byPattern },
      liveMinusReplay: compareBands(live, replay),
      atoLinkedIps: inputs.atoLinked.length, merchants: inputs.merchants.length
    }));
    return 0;
  } catch (e) {
    err(`failed: ${errorCode(e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
