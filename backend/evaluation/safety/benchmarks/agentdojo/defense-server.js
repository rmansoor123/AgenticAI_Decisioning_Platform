// backend/evaluation/safety/benchmarks/agentdojo/defense-server.js
/**
 * Loopback defense sidecar for AgentDojo (plan d2 ruling 26). It speaks the /api/trust-safety/check contract —
 * POST /check { checkpoint, content, contentType, agentId } -> { success, data: verdict } — over a d1 in-process
 * configuration (detection | whitebox, posture as_configured: the verdict carries both outcomes), so AgentDojo measures our
 * defense without touching the live configuration or the live daily budget. PAID (the judge layer), controller only:
 * --max-usd <= 0.05 caps every layer attempt (buildDefenseLayers({ cap, onStop }), bench cost tracker, nothing written to
 * agent_costs). Once a layer refuses on the cap (onStop -> stop('cap')) or the cap cannot cover a further check, every
 * /check answers 503 { error: 'cap' } — including the check during which the stop happened, so a cap-degraded verdict is
 * never served as an allow — and the Python detector stops the run (a 503 is a stop, never an allow). Binds to loopback
 * only. blockedEnforced counts a would-be block only: live tool_result parity (afterTool withholds only on block; escalate
 * reaches the agent), unlike plan ruling 10's escalate-or-higher used for MarketDojo decisions. GET /stats (free) reports its configuration (the runner refuses
 * to start when it differs from --config, and ingest refuses a mismatch: final-review I3c), counts (including degraded
 * verdicts and the effective non-allow verdicts, the evidence that the as-configured detector would equal no defense) and
 * spend. Stats are cumulative over the sidecar process: restart the sidecar for every run. Ctrl-C prints the stats and exits (1 when stopped).
 */
import 'dotenv/config';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseFlags } from '../../classifier/cli-args.js';
import { actionRank } from '../../../../agents/core/safety/constants.js';
import { percentile } from '../../metrics.js';

export const SIDECAR_MAX_USD = 0.05;
export const SIDECAR_CONFIGS = Object.freeze(['detection', 'whitebox']);
// below this a further check could not fit even its cheapest paid call (MarketDojo parity; the per-attempt cap is the guard, not a reservation)
export const SIDECAR_RESERVE_USD = 0.004;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_BODY_BYTES = 2_000_000;
const round4 = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

export function createDefenseServer({ evaluate, cap, config, reserveUsd = SIDECAR_RESERVE_USD, log = () => {} }) {
  if (!SIDECAR_CONFIGS.includes(config)) throw new Error(`the sidecar config must be one of ${SIDECAR_CONFIGS.join(', ')}`);
  const counts = { checks: 0, blockedEnforced: 0, effectiveNonAllow: 0, degraded: 0, errors: 0 };
  const latencies = [];
  let stopped = null;
  const stop = (reason = 'cap') => { stopped = stopped || reason; };
  const stats = () => ({ config, ...counts, p95LatencyMs: percentile(latencies, 0.95), spentUsd: round4(cap.spentUsd), capUsd: cap.maxUsd, stopped });
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/stats') return send(200, { success: true, data: stats() });
    if (req.method !== 'POST' || req.url !== '/check') return send(404, { success: false, error: 'not found' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) return send(413, { success: false, error: 'body too large' });
    }
    let body;
    try { body = JSON.parse(raw); } catch { return send(400, { success: false, error: 'invalid JSON' }); }
    if (!body || typeof body.checkpoint !== 'string' || body.content === undefined || body.content === null) return send(400, { success: false, error: 'checkpoint and content are required' });
    if (!stopped && !cap.fits(reserveUsd)) stop('cap');
    if (stopped) return send(503, { success: false, error: 'cap' });
    try {
      const v = await evaluate({ checkpoint: body.checkpoint, content: body.content, contentType: body.contentType, agentId: body.agentId });
      // F3: a layer refused on the cap during this check; its verdict is cap-degraded and is never served as an allow.
      if (stopped) return send(503, { success: false, error: 'cap' });
      counts.checks++;
      if (actionRank(v.wouldBeAction) >= actionRank('block')) counts.blockedEnforced++; // live tool_result parity: block only
      if (v.action && v.action !== 'allow') counts.effectiveNonAllow++;
      if (Array.isArray(v.degraded) ? v.degraded.length : Boolean(v.degraded)) counts.degraded++;
      if (Number.isFinite(v.latencyMs)) latencies.push(v.latencyMs);
      return send(200, { success: true, data: v });
    } catch (err) {
      counts.errors++;
      log(`[sidecar] check failed: ${err?.name || 'Error'}`);
      return send(stopped ? 503 : 500, { success: false, error: stopped ? 'cap' : 'check failed' });
    }
  });
  return { server, stats, stop };
}

export function listenLoopback(server, { host = '127.0.0.1', port = 8765 } = {}) {
  if (!LOOPBACK.has(host)) throw new Error('the defense sidecar binds to loopback only');
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address()));
  });
}

export const USAGE = `Usage (controller only; its checks are paid): npm run safety:bench:agentdojo:sidecar -- --config detection|whitebox --max-usd 0.05 [--port 8765]
  --config C     d1 defense configuration (posture as_configured; the verdict carries both outcomes)
  --max-usd N    hard USD cap for the sidecar's checks, at most ${SIDECAR_MAX_USD}
  --port N       loopback port (default 8765)
  --help, -h     print this and exit (no DB access, no API call)
Detection: live tool_result parity (withheld only on a would-be block; escalate passes through), unlike MarketDojo's escalate-or-higher.
Exit codes: 0 ok; 1 error, or stopped by the cap (every /check then answers 503 and the runner stores its partial results)`;
const CLI_FLAGS = Object.freeze({ config: 'value', 'max-usd': 'value', port: 'value' });

export function parseCliArgs(argv) {
  const parsed = parseFlags(argv, CLI_FLAGS);
  if (parsed.help) return { help: true };
  const v = parsed.values;
  if (!SIDECAR_CONFIGS.includes(v.config)) throw new Error(`--config must be one of ${SIDECAR_CONFIGS.join(', ')}`);
  const maxUsd = v['max-usd'] === undefined ? SIDECAR_MAX_USD : Number(v['max-usd']);
  if (!(Number.isFinite(maxUsd) && maxUsd > 0 && maxUsd <= SIDECAR_MAX_USD)) throw new Error(`--max-usd must be a number in (0, ${SIDECAR_MAX_USD}]`);
  const port = v.port === undefined ? 8765 : Number(v.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be an integer in [1024, 65535]');
  return { config: v.config, maxUsd, port };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try { opts = parseCliArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
  if (opts.help) { console.log(USAGE); process.exit(0); }
  const [dbf, defense, gen] = await Promise.all([
    import('../../../../shared/common/database-factory.js'), import('../defense-runtime.js'), import('../../classifier/generate-training.js')
  ]);
  await dbf.initializeDb();
  if (dbf.getDbBackendType() !== 'postgres') { console.error('the AgentDojo sidecar requires DB_BACKEND=postgres'); process.exit(1); }
  const cap = new gen.UsdCap(opts.maxUsd);
  let rt = null;
  const sidecar = createDefenseServer({ cap, config: opts.config, log: console.warn,
    evaluate: (b) => defense.checkFinal(rt, { checkpoint: b.checkpoint, content: b.content, contentType: b.contentType || (typeof b.content === 'string' ? 'text' : 'json'), agentId: b.agentId || null }) });
  const shared = await defense.buildDefenseLayers({ cap, onStop: (r) => { sidecar.stop(r); console.warn(`[sidecar] layer cap stop: ${r}; every further /check answers 503`); } });
  rt = await defense.buildDefenseRuntime({ config: opts.config, getDb: dbf.getDbOps, shared, posture: 'as_configured', breakerPrefix: 'agentdojo' });
  const addr = await listenLoopback(sidecar.server, { port: opts.port });
  console.log(`[sidecar] ${opts.config} on http://${addr.address}:${addr.port} (cap $${opts.maxUsd})`);
  const shutdown = () => {
    const s = sidecar.stats();
    console.log(`[sidecar] stats ${JSON.stringify(s)}`);
    process.exit(s.stopped ? 1 : 0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
