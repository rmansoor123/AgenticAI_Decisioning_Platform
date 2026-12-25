// backend/services/payments/simulator/cli.js
/**
 * Controller CLI (R4): npm run payments:simulate -- --seed N [--buyers 150] [--merchants 20] [--minutes 60] [--history-days 14]
 *   [--patterns a,b|none] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait] | --cleanup <runId> | --status <runId>
 * Free (no LLM). A run needs PAYMENTS_HASH_KEY (the simulator plays the card vault), Postgres with migration 026 and, unless
 * --dry-run, real Kafka; the gateway's payments ingestion consumes the events. Output: counts, bands and run ids only.
 */
import 'dotenv/config';
import { pathToFileURL } from 'url';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { RUN_ID_RE, errorCode } from '../constants.js';
import { isMissingPaymentsTable } from '../tables.js';
import { resolvePaymentsHashKey } from '../hash-key.js';
import { ScoreStore } from '../stores.js';
import { planRun, PATTERNS, MIN_BUYERS_WITH_PATTERNS } from './plan.js';
import { simRunIdFor } from './ids.js';
import { selectMerchants, writeRun } from './runner.js';
import { resolveAtoLinkedIps } from './ato-linkage-source.js';
import { cleanupRun, countRunRows } from './cleanup.js';
import { summarizeRun } from './report.js';
import { writeDisputes } from './dispute-writer.js';
import { DAY_MS_MIN, DAY_MS_MAX } from '../../../agents/core/payment-risk/disputes.js';

export const HARD_MAX_EVENTS = 50000;
// The run id carries the seed; the pan guard (loose-separator Luhn windows) flags a long seed digit run joined to the
// 8-digit timestamp, even across '_'. A seed of at most 4 digits keeps every run id under 13 digits in a row.
export const MAX_SEED = 9999;
const WAIT_MS = 180000;
export const USAGE = `Usage: npm run payments:simulate -- --seed N [--buyers 150] [--merchants 20] [--minutes 60] [--history-days 14] [--patterns a,b|none] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait] [--disputes [--dispute-day-ms N]]
       npm run payments:simulate -- --cleanup <runId>
       npm run payments:simulate -- --status <runId>
  --seed N          integer seed 0-${MAX_SEED} (required for a run); the same inputs give the same events
  --buyers K        simulated accounts (5-1000, default 150; at least ${MIN_BUYERS_WITH_PATTERNS} with patterns)
  --merchants M     existing sellers acting as merchants (1-100, default 20; read only)
  --minutes M       simulated live window ending at --anchor (30-240, default 60); attacks happen inside it
  --history-days D  backdated benign history (1-30, default 14)
  --patterns LIST   comma list of ${PATTERNS.join(', ')}; 'none' = benign only (default: all six)
  --max-events E    refuse a plan above E events (1-${HARD_MAX_EVENTS}, default 20000)
  --anchor ISO      end of the live window (default: now, floored to the minute)
  --dry-run         plan and print the summary; write nothing, no Kafka
  --wait            after producing, wait for the gateway's ingestion and print scores by band and pattern
  --disputes        also produce the planned chargebacks on the compressed clock (opt-in; the process stays up until the last one)
  --dispute-day-ms N one simulated day in ms for --disputes (${DAY_MS_MIN}-${DAY_MS_MAX}, default 60000)
  --cleanup RUN     delete the run's checkouts, scores, cards, ground truth and payments risk events
  --status RUN      print the run's row counts per table
  --help, -h        print this and exit (no DB, no Kafka)
Free: no LLM. Requires PAYMENTS_HASH_KEY, DB_BACKEND=postgres and migration 026; a run also needs STREAMING_BACKEND=kafka.`;
const FLAGS = Object.freeze({ seed: 'value', buyers: 'value', merchants: 'value', minutes: 'value', 'history-days': 'value', patterns: 'value', 'max-events': 'value', anchor: 'value', 'dry-run': 'boolean', wait: 'boolean', disputes: 'boolean', 'dispute-day-ms': 'value', cleanup: 'value', status: 'value' });

function int(v, name, lo, hi, dflt) {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (String(v).trim() === '' || !Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi}`);
  return n;
}

export function parseOptions(values, nowMs) {
  if (values.cleanup !== undefined || values.status !== undefined) {
    const mode = values.cleanup !== undefined ? 'cleanup' : 'status';
    if (Object.keys(values).length !== 1) throw new Error(`--${mode} takes no other flags`);
    if (!RUN_ID_RE.test(values[mode])) throw new Error(`--${mode} needs a run id`);
    return { mode, runId: values[mode] };
  }
  if (values.seed === undefined) throw new Error('--seed is required (see --help)');
  const seedN = Number(values.seed);
  if (String(values.seed).trim() !== '' && Number.isInteger(seedN) && seedN > MAX_SEED) throw Object.assign(new Error(`seed_out_of_range: --seed must be an integer 0-${MAX_SEED}`), { code: 'seed_out_of_range' });
  const seed = int(values.seed, 'seed', 0, MAX_SEED);
  const patterns = values.patterns === undefined ? [...PATTERNS] : values.patterns === 'none' ? [] : values.patterns.split(',').map(s => s.trim()).filter(Boolean);
  const unknown = patterns.filter(p => !PATTERNS.includes(p));
  if (unknown.length) throw new Error(`unknown pattern(s): ${unknown.join(',')}`);
  const buyers = int(values.buyers, 'buyers', 5, 1000, 150);
  if (patterns.length && buyers < MIN_BUYERS_WITH_PATTERNS) throw new Error(`--buyers must be >= ${MIN_BUYERS_WITH_PATTERNS} with patterns`);
  let anchorMs = Math.floor(nowMs / 60000) * 60000;
  if (values.anchor !== undefined) {
    const t = Date.parse(values.anchor);
    if (!Number.isFinite(t)) throw new Error('--anchor must be an ISO timestamp');
    if (t > nowMs + 60000) throw new Error('--anchor cannot be in the future');
    anchorMs = Math.floor(t / 60000) * 60000;
  }
  if (values['dispute-day-ms'] !== undefined && values.disputes !== true) throw new Error('--dispute-day-ms needs --disputes');
  const disputeDayMs = int(values['dispute-day-ms'], 'dispute-day-ms', DAY_MS_MIN, DAY_MS_MAX, 60000);
  return {
    mode: 'run', seed, buyers, patterns, anchorMs,
    merchants: int(values.merchants, 'merchants', 1, 100, 20), minutes: int(values.minutes, 'minutes', 30, 240, 60),
    historyDays: int(values['history-days'], 'history-days', 1, 30, 14), maxEvents: int(values['max-events'], 'max-events', 1, HARD_MAX_EVENTS, 20000),
    dryRun: values['dry-run'] === true, wait: values.wait === true, disputes: values.disputes === true, disputeDayMs
  };
}

async function defaultDeps() {
  const [db, streaming] = await Promise.all([import('../../../shared/common/database-factory.js'), import('../../../streaming/streaming-factory.js')]);
  return { initializeDb: db.initializeDb, getDbOps: db.getDbOps, getDbBackendType: db.getDbBackendType, getStreamingBackend: streaming.getStreamingBackend, getStreamingBackendType: streaming.getStreamingBackendType };
}

/** The payments graph for a cleanup, and how to close its shared driver (lazy: neo4j is imported only for GRAPH_BACKEND=neo4j). */
async function defaultCreateGraph() {
  const [{ Neo4jPaymentsGraph }, { CAMPAIGN_CONFIG }, client] = await Promise.all([import('../campaigns/neo4j-graph.js'), import('../campaigns/config.js'), import('../../../graph/neo4j-client.js')]);
  return { graph: new Neo4jPaymentsGraph({ getDriver: client.getNeo4jDriver, timeoutMs: CAMPAIGN_CONFIG.graph.txTimeoutMs }), close: () => client.closeNeo4j() };
}

export async function main(argv = process.argv.slice(2), { env = process.env, out = console.log, err = console.error, now = Date.now, deps = null, sleep = (ms) => new Promise(r => setTimeout(r, ms)) } = {}) {
  let opts;
  try {
    const parsed = parseFlags(argv, FLAGS);
    if (parsed.help) { out(USAGE); return 0; }
    opts = parseOptions(parsed.values, now());
  } catch (e) { err(e.message); return 1; }
  const key = opts.mode === 'run' ? resolvePaymentsHashKey(env) : null;
  if (key && !key.ok) { err(`refused: ${key.reason}`); return 1; }
  try {
    const d = deps ?? await defaultDeps();
    await d.initializeDb();
    if (d.getDbBackendType() !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }
    const getDb = d.getDbOps;
    try { await getDb().count('pay_checkouts'); } catch (e) { err(`refused: ${isMissingPaymentsTable(e) ? 'migration_026_missing' : `db_probe_failed:${errorCode(e)}`}`); return 1; }
    if (opts.mode === 'cleanup') {
      // Plan P4 ruling 23: the run's Neo4j nodes too, only when the payments graph is the configured backend (no driver otherwise)
      const g = env.GRAPH_BACKEND === 'neo4j' ? await (d.createGraph ?? defaultCreateGraph)() : null;
      try { out(JSON.stringify({ runId: opts.runId, deleted: await cleanupRun({ getDb, runId: opts.runId, graph: g?.graph ?? null }) })); } finally { await g?.close?.().catch(() => {}); }
      return 0;
    }
    if (opts.mode === 'status') { out(JSON.stringify({ runId: opts.runId, rows: await countRunRows({ getDb, runId: opts.runId }) })); return 0; }
    const runId = simRunIdFor(opts.seed, opts.anchorMs);
    const merchants = await selectMerchants({ getDb, count: opts.merchants, seed: opts.seed });
    const atoLinked = opts.patterns.includes('ato_linked_spend') ? await resolveAtoLinkedIps({ getDb, nowMs: opts.anchorMs }) : [];
    const plan = planRun({ runId, seed: opts.seed, hasher: createKeyedHasher(key.secret), merchants, buyers: opts.buyers, anchorMs: opts.anchorMs, minutes: opts.minutes, historyDays: opts.historyDays, patterns: opts.patterns, atoLinked });
    if (plan.events.length > opts.maxEvents) { err(`refused: plan_too_large (${plan.events.length} events > --max-events ${opts.maxEvents})`); return 1; }
    const summary = { runId, dryRun: opts.dryRun, counts: plan.counts, patterns: plan.patterns, skipped: plan.skipped, labelsByPattern: Object.fromEntries(PATTERNS.map(p => [p, plan.labels.filter(l => l.pattern === p).length])) };
    out(JSON.stringify(summary));
    if (opts.dryRun) return 0;
    const streaming = await d.getStreamingBackend();
    if (d.getStreamingBackendType() !== 'kafka') { err('refused: kafka_unavailable'); return 1; }
    const r = await writeRun({ plan, getDb, produce: (topic, k, value) => streaming.produce(topic, k, value) });
    out(JSON.stringify({ runId, produced: r.produced, labels: r.labels }));
    if (opts.wait) {
      const end = now() + WAIT_MS;
      const scores = new ScoreStore({ getDb });
      while ((await scores.listByRun(runId)).length < plan.counts.checkouts && now() < end) await new Promise(res => setTimeout(res, 2000));
      out(JSON.stringify(await summarizeRun({ getDb, runId })));
    }
    if (opts.disputes) {
      const last = plan.disputes.at(-1);
      out(JSON.stringify({ runId, disputesPlanned: plan.disputes.length, dayMs: opts.disputeDayMs, lastInMs: last ? last.delayDays * opts.disputeDayMs : 0 }));
      const w = await writeDisputes({ plan, dayMs: opts.disputeDayMs, now, sleep, produce: (topic, k, value) => streaming.produce(topic, k, value) });
      out(JSON.stringify({ runId, disputesProduced: w.produced }));
    }
    return 0;
  } catch (e) {
    err(`failed: ${errorCode(e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
