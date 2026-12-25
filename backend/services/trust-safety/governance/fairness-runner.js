// backend/services/trust-safety/governance/fairness-runner.js
/**
 * L14 timing note: the gateway's first due-check runs 10 min after boot. If no audit is stored yet it stores one for the
 * current window, so a controller CLI run for that window should happen BEFORE the first tick, or (when /governance/fairness
 * already shows the window) use --dry-run.
 * Weekly fairness audits (plan e ruling 18). The gateway ticks every 6 h (free, no LLM, unref'd timers) and runs an audit
 * when the newest stored window ends >= 7 days before the current window; SAFETY_FAIRNESS_AUDITS=false disables it.
 * Controller CLI (its composition root registers the extra scopes): npm run safety:fairness -- [--window-days 7] [--end YYYY-MM-DD] [--actor name] [--dry-run]
 */
import 'dotenv/config';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { computeFairness, sizeBucket } from '../../../agents/core/safety/governance/fairness.js';
import { FairnessStore } from '../../../agents/core/safety/governance/fairness-store.js';
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';
import { loadSellerChecks } from './fairness-source.js';
import { extensionFairnessScopes } from './extensions.js';

const DAY = 86_400_000;

/** Published counts are coarse buckets (no exact numbers are stored or served): '0', '1-19', then the fairness size buckets. */
export const countBucket = (n) => (n <= 0 ? '0' : n < 20 ? '1-19' : sizeBucket(n));
const publishSource = (s) => ({ scans: countBucket(s.scans), messages: countBucket(s.messages), sellersMissing: countBucket(s.sellersMissing), truncated: s.truncated === true });
// ATO-4 scopes: the marketplace scope is built in; other scopes (ATO) are injected by the gateway / CLI root through the governance
// extensions (D-m11), so this module never imports a domain. Their sources count events and actions, bucketed like the rest.
const publishScopedSource = (s) => ({ events: countBucket(s.events), actions: countBucket(s.actions), sellersMissing: countBucket(s.sellersMissing), truncated: s.truncated === true });
export const fairnessScopes = (extra = extensionFairnessScopes()) => ({ marketplace: { load: loadSellerChecks, rates: null, dimensions: null }, ...extra });

export function fairnessWindow(now, days = 7) {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { windowStart: new Date(end - days * DAY).toISOString(), windowEnd: new Date(end).toISOString(), windowDays: days };
}

export async function runFairnessAudit({ getDb, store, now = new Date(), windowDays = 7, end = null, actor, dryRun = false, scope = 'marketplace', scopes = fairnessScopes(), load = null, rates = null }) {
  const def = scopes[scope];
  if (!def) throw new Error(`unknown fairness scope: ${String(scope).slice(0, 40)}`);
  load = load ?? def.load;
  rates = rates ?? def.rates;
  const dimensions = def.dimensions ?? null;
  const window = end ? fairnessWindow(new Date(`${end}T00:00:00.000Z`), windowDays) : fairnessWindow(now, windowDays);
  const { checks, source } = await load(getDb, window);
  // Adapted to the bucketed computeFairness: no exact totals, so the runner publishes bucketed totals and source counts.
  const result = { ...computeFairness(checks, { ...(rates ? { rates } : {}), ...(dimensions ? { dimensions } : {}) }), totals: { checks: countBucket(checks.length), sellers: countBucket(new Set(checks.map(c => c.subjectId ?? c.sellerId)).size) } };
  // M2: a scope may name its subjects (payments: buyers); `sellers` stays for the existing readers (FairnessCard)
  if (def.subjectLabel) result.totals[def.subjectLabel] = result.totals.sellers;
  const published = scope === 'marketplace' ? publishSource(source) : publishScopedSource(source);
  const audit = dryRun ? null : await store.record({ ...window, result, source: published, actor, scope });
  return { audit, result, window, source: published, scope };
}

export function startFairnessAudits({ store, run, scope = 'marketplace', checkEveryMs = 6 * 3600e3, initialDelayMs = 600e3, clock = () => Date.now(), log = (m) => console.warn(m) }) {
  let running = null;
  let stopped = false;
  const tick = () => {
    if (running) return running;
    if (stopped) return Promise.resolve();
    running = (async () => {
      const latest = await store.latest({ scope });
      const current = fairnessWindow(new Date(clock()));
      const due = !latest || Date.parse(current.windowEnd) - Date.parse(latest.windowEnd) >= 7 * DAY;
      if (!due) return;
      const r = await run();
      log(`[safety] fairness audit (${scope}) ${r.audit?.auditId ?? '(dry)'}: ${r.result.alerts.length} alert(s) for human policy review`);
    })().catch((err) => {
      if (isMissingPhaseETable(err)) { log(`[safety] fairness audits (${scope}) disabled: apply migration 021`); stop(); return; }   // one warning, then never again
      log(`[safety] fairness audit (${scope}) failed: ${String(err?.code || err?.name || 'error')}`);
    }).finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(tick, checkEveryMs);
  timer.unref?.();
  const first = setTimeout(tick, initialDelayMs);
  first.unref?.();
  function stop() { stopped = true; clearInterval(timer); clearTimeout(first); }
  return { tick, stop };
}

/** `scopes`: those the command has, its default first. */
export const usageOf = (command, scopes) => `Usage: npm run ${command} -- [--window-days 7] [--end YYYY-MM-DD] [--actor name] [--scope ${scopes.join('|')}] [--dry-run]
  --window-days N  days in the window (1-90, default 7)
  --end DATE       window end (exclusive, UTC midnight); default today
  --actor NAME     recorded on the audit (default $USER)
  --scope S        ${[`${scopes[0]} (default)`, ...scopes.slice(1)].join(' or ')}
  --dry-run        compute and print; store nothing
  --help, -h       print this and exit (no DB access)
Free: read-only analytics, no LLM. Requires DB_BACKEND=postgres and migration 021 (unless --dry-run).`;
export const USAGE = usageOf('safety:fairness', ['marketplace', 'ato']);
const FLAGS = Object.freeze({ 'window-days': 'value', end: 'value', actor: 'value', scope: 'value', 'dry-run': 'boolean' });

/** `usage`: the text of a command that has other scopes than safety:fairness. */
export async function runFairnessCli({ argv = process.argv, usage = USAGE, scopes = null, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, log = console.log } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(usage); return 0; }
  const v = parsed.values;
  const windowDays = v['window-days'] === undefined ? 7 : Number(v['window-days']);
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 90) throw new Error('--window-days must be an integer 1-90');
  if (v.end !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(v.end) && Number.isFinite(Date.parse(`${v.end}T00:00:00Z`)))) throw new Error('--end must be YYYY-MM-DD');
  const available = scopes ?? fairnessScopes();
  const scope = v.scope ?? 'marketplace';
  if (!Object.hasOwn(available, scope)) throw new Error(`--scope must be one of ${Object.keys(available).join('|')}`);
  await initDb();
  if (backendType() !== 'postgres') throw new Error('safety:fairness requires DB_BACKEND=postgres (the database factory is not on Postgres)');
  const store = new FairnessStore({ getDb });
  const subjectLabel = available[scope].subjectLabel ?? 'sellers';
  const { audit, result, window, source } = await runFairnessAudit({ getDb, store, scope, scopes: available, windowDays, end: v.end ?? null, actor: v.actor || process.env.USER || 'controller', dryRun: v['dry-run'] === true });
  const counts = scope === 'marketplace' ? `scans ${source.scans}, messages ${source.messages}` : `events ${source.events}, actions ${source.actions}`;
  log(`[${scope}] window ${window.windowStart} .. ${window.windowEnd}: checks ${result.totals.checks}, ${subjectLabel} ${result.totals.sellers} (${counts}, ${subjectLabel} missing ${source.sellersMissing}${source.truncated ? ', TRUNCATED: window capped' : ''})`);
  for (const [dim, d] of Object.entries(result.dimensions)) {
    const ok = d.groups.filter(g => g.status === 'ok').length;
    log(`  ${dim}${d.source ? ` (${d.source})` : ''}: reference ${d.reference ?? '—'}${d.referenceSize ? ` (${d.referenceSize})` : ''}; ${ok} group(s) with enough data, ${d.insufficientGroups} insufficient`);
  }
  // Alerts are decided inside computeFairness (exact comparison); show their kind, never recompute from the rounded ratios.
  for (const a of result.alerts) log(`  ALERT ${a.kind} ${a.dimension}=${a.group} (${a.size}) vs ${a.reference} (${a.referenceSize}) ${a.basis}.${a.rate}: ${a.groupRate} vs ${a.referenceRate} (ratio ${a.ratio ?? 'n/a'}); policies ${a.contributingPolicies.map(p => p.policyId).join(',') || 'none'}`);
  log(audit ? `stored ${audit.auditId}` : 'dry run: nothing stored');
  return 0;
}
