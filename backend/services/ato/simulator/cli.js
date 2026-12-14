// backend/services/ato/simulator/cli.js
/**
 * Controller CLI (R10): npm run ato:simulate -- --seed N [--minutes 60] [--campaigns a,b|none] [--sellers 30]
 *   [--history-days 14] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait] | --cleanup <runId> | --status <runId>
 * Free (no LLM). Postgres + migration 022 required; a run also needs real Kafka. The plan is checked against the event
 * cap (never above HARD_MAX_EVENTS) before anything is written. The gateway's ATO ingestion consumes the events (keep
 * it running for --wait). --cleanup also deletes the run's Mailpit messages when Mailpit is reachable, and (with
 * GRAPH_BACKEND=neo4j or an injected createGraph) the run's campaign graph nodes. Output carries counts, bands and run ids only (no seller ids, no PII).
 */
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { ACCOUNT_FIELD, AUTH_TOPIC, RUN_ID_RE } from '../constants.js';
import { isMissingAtoTable } from '../tables.js';
import { planRun, CAMPAIGN_TYPES, ALL_CAMPAIGN_TYPES, MIN_SELLERS_WITH_CAMPAIGNS } from './plan.js';
import { compactTs } from './plan-builder.js';
import { selectSellers, writeRun } from './runner.js';
import { cleanupRun, countRunRows } from './cleanup.js';
import { reportRun } from './report.js';
import { createMailpitClient } from '../notifications/mailpit.js';

const defaultMailbox = () => { try { return createMailpitClient(); } catch { return null; } };
/** The Neo4j campaign graph when GRAPH_BACKEND=neo4j (loaded lazily, so other modes never load the driver), else none. */
async function defaultGraph() {
  if (String(process.env.GRAPH_BACKEND ?? '').toLowerCase() !== 'neo4j') return { graph: null, close: null };
  const [{ Neo4jCampaignGraph }, client] = await Promise.all([import('../campaigns/neo4j-graph.js'), import('../../../graph/neo4j-client.js')]);
  return { graph: new Neo4jCampaignGraph({ getDriver: client.getNeo4jDriver }), close: client.closeNeo4j };
}

export const HARD_MAX_EVENTS = 50000;
export const USAGE = `Usage: npm run ato:simulate -- --seed N [--minutes 60] [--campaigns a,b|none] [--sellers 30] [--history-days 14] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait]
       npm run ato:simulate -- --cleanup <runId>
       npm run ato:simulate -- --status <runId>
  --seed N          integer seed (required for a run); the same inputs give the same events
  --minutes M       simulated live window ending at --anchor (30-240, default 60); attacks happen inside it
  --campaigns LIST  comma list of ${ALL_CAMPAIGN_TYPES.join(', ')}; 'none' = benign only (default: the five; takeover_ring is opt-in)
  --sellers K       sellers in the run (1-100, default 30; at least ${MIN_SELLERS_WITH_CAMPAIGNS} with campaigns); only sellers not in an uncleaned run
  --history-days D  backdated benign history before the window (6-30, default 14), so baselines exist
  --max-events E    refuse a plan above E events before writing anything (1-${HARD_MAX_EVENTS}, default 20000)
  --anchor ISO      end of the live window (default: now, floored to the minute)
  --dry-run         plan and print the summary; write nothing
  --wait            after producing, wait for the gateway's ingestion and print scores by band and attack type
  --cleanup RUN     delete every row of that run from the identity tables and ground truth; also deletes the run's Mailpit messages when Mailpit is reachable, and the run's campaign graph nodes (Neo4j) when GRAPH_BACKEND=neo4j
  --status RUN      print that run's row counts per table
  --help, -h        print this and exit (no DB, no Kafka)
Free: no LLM. Requires DB_BACKEND=postgres and migration 022; a run also needs STREAMING_BACKEND=kafka and the gateway's ATO ingestion.`;
const FLAGS = Object.freeze({ seed: 'value', minutes: 'value', campaigns: 'value', sellers: 'value', 'history-days': 'value', 'max-events': 'value', anchor: 'value', 'dry-run': 'boolean', wait: 'boolean', cleanup: 'value', status: 'value' });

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
  const seed = int(values.seed, 'seed', 0, 2147483647);
  const campaigns = values.campaigns === undefined ? [...CAMPAIGN_TYPES]
    : values.campaigns === 'none' ? [] : values.campaigns.split(',').map(s => s.trim()).filter(Boolean);
  const unknown = campaigns.filter(c => !ALL_CAMPAIGN_TYPES.includes(c));
  if (unknown.length) throw new Error(`unknown campaign(s): ${unknown.join(',')}`);
  const sellers = int(values.sellers, 'sellers', 1, 100, 30);
  if (campaigns.length && sellers < MIN_SELLERS_WITH_CAMPAIGNS) throw new Error(`--sellers must be >= ${MIN_SELLERS_WITH_CAMPAIGNS} with campaigns`);
  let anchorMs = Math.floor(nowMs / 60000) * 60000;
  if (values.anchor !== undefined) {
    const t = Date.parse(values.anchor);
    if (!Number.isFinite(t)) throw new Error('--anchor must be an ISO timestamp');
    if (t > nowMs + 60000) throw new Error('--anchor cannot be in the future');
    anchorMs = Math.floor(t / 60000) * 60000;
  }
  return {
    mode: 'run', seed, campaigns, sellers, anchorMs,
    // planRun's floor (Task 8 M3): the benign bait and diversity need >= 6 days of history.
    minutes: int(values.minutes, 'minutes', 30, 240, 60), historyDays: int(values['history-days'], 'history-days', 6, 30, 14),
    maxEvents: int(values['max-events'], 'max-events', 1, HARD_MAX_EVENTS, 20000),
    dryRun: values['dry-run'] === true, wait: values.wait === true, runId: `SIM-${seed}-${compactTs(anchorMs)}`
  };
}

/** Polls the run's auth_events (exhaustive EventStore.listByRun) until every planned event is there or the deadline. */
export async function waitForIngestion({ getDb, plan, timeoutMs = 600000, pollMs = 2000, sleep, log, now = Date.now }) {
  const events = new EventStore({ getDb, accountField: ACCOUNT_FIELD });
  const deadline = now() + timeoutMs;
  for (;;) {
    const got = await events.listByRun(plan.runId, plan.events.length + 10);
    if (got.length >= plan.events.length || now() >= deadline) return got;
    log(`  ingested ${got.length}/${plan.events.length} ...`);
    await sleep(pollMs);
  }
}

export async function runSimulatorCli({ argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, getStreaming = getStreamingBackend, streamingType = getStreamingBackendType, log = console.log, nowMs = Date.now(), sleep = (ms) => new Promise(r => setTimeout(r, ms)), waitTimeoutMs = 600000, createMailbox = null, createGraph = null } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const opts = parseOptions(parsed.values, nowMs);
  await initDb();
  if (backendType() !== 'postgres') throw new Error('ato:simulate requires DB_BACKEND=postgres (the database factory is not on Postgres)');
  try {
    await getDb().count('auth_events');
  } catch (err) {
    if (isMissingAtoTable(err)) throw new Error('apply migration 022 first (backend/shared/common/migrations/022-ato-identity.pg.sql)');
    throw err;
  }
  if (opts.mode !== 'run') {
    if (opts.mode === 'cleanup') {
      // Task 9: the run's campaign graph nodes too (Neo4j only with GRAPH_BACKEND=neo4j; failure-isolated, reported)
      const graphOf = createGraph ? { graph: createGraph(), close: null } : await defaultGraph();
      try {
        log(`deleted: ${JSON.stringify(await cleanupRun({ getDb, runId: opts.runId, mailbox: (createMailbox ?? defaultMailbox)(), graph: graphOf.graph }))}`);
      } finally {
        await graphOf.close?.().catch(() => {});   // the default driver is closed so the CLI exits
      }
    }
    const left = await countRunRows({ getDb, runId: opts.runId });
    log(`${opts.runId} rows: ${JSON.stringify(left)}`);
    return opts.mode === 'cleanup' && Object.values(left).some(n => n > 0) ? 1 : 0;
  }
  const existing = await countRunRows({ getDb, runId: opts.runId });
  if (Object.values(existing).some(n => n > 0)) {
    throw new Error(`run ${opts.runId} already has rows (${JSON.stringify(existing)}); clean it up first: npm run ato:simulate -- --cleanup ${opts.runId}, or use another --seed / --anchor`);
  }
  const sellers = await selectSellers({ getDb, count: opts.sellers, seed: opts.seed });
  const plan = planRun({ runId: opts.runId, seed: opts.seed, sellers, anchorMs: opts.anchorMs, minutes: opts.minutes, historyDays: opts.historyDays, campaigns: opts.campaigns });
  const byType = plan.events.reduce((acc, e) => { acc[e.type] = (acc[e.type] || 0) + 1; return acc; }, {});
  log(`plan ${plan.runId}: ${plan.events.length} events, ${plan.identities.length} sellers, ${plan.labels.length} labels; history ${plan.windows.historyFrom}, live ${plan.windows.liveFrom} .. ${plan.windows.anchor}`);
  log(`  campaigns: ${plan.campaigns.map(c => `${c.type} (${c.targets.length})`).join(', ') || 'none'}${plan.skipped.length ? `; skipped: ${plan.skipped.map(s => `${s.type} (${s.reason})`).join(', ')}` : ''}`);
  log(`  by type: ${JSON.stringify(byType)}`);
  const cap = Math.min(opts.maxEvents, HARD_MAX_EVENTS);
  if (plan.events.length > cap) throw new Error(`plan has ${plan.events.length} events, above --max-events ${cap}; nothing was written`);
  if (opts.dryRun) { log('dry run: nothing written'); return 0; }
  const engine = await getStreaming();
  if (streamingType() !== 'kafka') throw new Error('ato:simulate requires STREAMING_BACKEND=kafka with Kafka reachable; nothing was written');
  try {
    const { produced } = await writeRun({ plan, getDb, produce: (topic, key, value) => engine.produce(topic, key, value) });
    log(`produced ${produced} events to ${AUTH_TOPIC} for ${plan.runId}. Cleanup: npm run ato:simulate -- --cleanup ${plan.runId}`);
    if (!opts.wait) return 0;
    const r = reportRun(plan, await waitForIngestion({ getDb, plan, timeoutMs: waitTimeoutMs, sleep, log }));
    log(`ingested ${r.ingested}/${r.planned}; scoring latency p50 ${r.latencyMs.p50} ms, p95 ${r.latencyMs.p95} ms (${r.latencyMs.samples} scored)`);
    log(`  benign: ${JSON.stringify(r.benign)}`);
    for (const [type, bands] of Object.entries(r.byAttack)) log(`  attack ${type}: ${JSON.stringify(bands)}`);
    for (const l of r.labels) log(`  label ${l.attackType}: max score ${l.maxScore ?? 'n/a'} (${l.maxBand ?? 'unscored'}), stages ${l.stagesReached.join('>') || 'none'}`);
    return r.ingested === r.planned ? 0 : 1;
  } catch (err) {
    log(`run ${plan.runId} stopped. Clean up with: npm run ato:simulate -- --cleanup ${plan.runId}`);
    throw err;
  } finally {
    await engine.disconnect?.();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSimulatorCli().then((code) => process.exit(code)).catch((err) => { console.error(`ato:simulate: ${err.message}`); process.exit(1); });
}
