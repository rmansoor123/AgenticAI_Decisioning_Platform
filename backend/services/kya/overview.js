// backend/services/kya/overview.js — the open Overview (plan K1 R12, ruling 22): counts and codes only. Registry tables are
// small (anonymous callers create pending operators only, up to a cap: pending-cap.js) and read exhaustively by status (indexed), READS_AT_ONCE at a time; the request log is ts-bounded (at most 20,000 rows, `truncated`). Names
// that come from rows (codes, routes) are shown only when they are known codes or shaped like a route name.
import { percentiles } from '../../agents/core/account-security/stats.js';
import { OPERATOR_STATUSES, AGENT_STATUSES, CREDENTIAL_STATUSES, MANDATE_STATUSES } from './constants.js';
import { KEY_STATUSES } from '../../agents/core/agent-identity/key-status.js';
import { TRUST_RESULTS, REASON_CODE_RE, isKnownCode } from '../../agents/core/agent-identity/reason-codes.js';
import { MANDATE_VIEW_STATUSES, highestLevel, mandateStatus } from './views.js';
import { openApproval } from './approvals.js';
import { isMissingKyaK2Table } from './tables.js';
import { KYA_POLICY_IDS } from './policies/kya-pack.js';
import { CAMPAIGN_STATUSES, isMissingK3Table } from './k3-tables.js';
import { REPUTATION_STATES } from '../../agents/core/agent-identity/reputation.js';

export const OVERVIEW_HOURS = Object.freeze([1, 6, 24, 168, 720]);
export const REQUEST_SCAN = 20000;
export const READS_AT_ONCE = 4;
const TOP_CODES = 12;
const MANDATE_CHECKS = ['in_scope', 'out_of_scope', 'not_checked'];
const OUTCOMES = ['settled', 'released', 'conflict'];
/** A reservation without a final state is stale after this long. */
export const STALE_HOLD_MS = 15 * 60000;
/** A request is stamped a little before its reservation: this close to the start of the window its verification may lie outside. */
const WINDOW_EDGE_MS = 60000;
const HIJACK_LEVELS = [0, 1, 2, 3];
const ACTION_OUTCOMES = ['would_have', 'flagged', 'review_queued', 'executed'];
const RECOMMENDATIONS = ['approve', 'review', 'decline'];
const isRouteName = (v) => typeof v === 'string' && REASON_CODE_RE.test(v);

/** Runs `jobs` (functions that start one read each), at most `limit` at a time. After the first failure, or once `signal` is
 *  aborted, no further one starts. */
async function runLimited(jobs, limit, signal) {
  const results = []; let next = 0; let failed = false;
  const worker = async () => {
    while (next < jobs.length && !failed) {
      signal?.throwIfAborted();
      const i = next++;
      try { results[i] = await jobs[i](); } catch (err) { failed = true; throw err; }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}
/** How often each of `names` occurs; anything else is left out. */
const countOf = (values, names) => Object.fromEntries(names.map(n => [n, values.filter(v => v === n).length]));
/** [name, count] of the values that pass `keep`, most frequent first. */
function tally(values, keep) {
  const counts = new Map();
  for (const v of values) if (keep(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const isFinal = (reservation) => (reservation?.state ?? null) !== null;
/** Live reservations (no final state) older than STALE_HOLD_MS, over all mandates, whatever the window. On a mandate that has
 *  expired or was revoked they block nobody's room: `onEndedMandates`, outside `total`. The others are
 *  split by whether the request that made them has a verification. Only the window's verifications were read, so for an older
 *  reservation, or when that read was cut off, a missing one proves nothing: `notChecked`. */
function staleHolds({ mandates, verified, sinceMs, nowMs }) {
  const known = new Set(verified.rows.map(v => v.requestId));
  const out = { total: 0, withVerification: 0, withoutVerification: 0, notChecked: 0, onEndedMandates: 0 };
  for (const { r, ended } of mandates.flatMap(m => Object.values(m.reservations ?? {}).map(r => ({ r, ended: mandateStatus(m, nowMs) !== 'active' })))) {
    const at = Date.parse(r?.at);
    if (isFinal(r) || at >= nowMs - STALE_HOLD_MS) continue;   // an unreadable time counts as stale
    if (ended) { out.onEndedMandates++; continue; }
    out.total++;
    if (known.has(r?.requestId)) out.withVerification++;
    else if (!verified.truncated && at >= sinceMs + WINDOW_EDGE_MS) out.withoutVerification++;
    else out.notChecked++;
  }
  return out;
}

/** From this level on a checkout counts as one with a hijack signal on the page. */
const HIGH_LEVEL = 2;
/** The checks for hijacking: levels by the higher assessment, whether everything was checked by the latest one. `raisedLater`: only the later
 *  one reached HIGH_LEVEL (Payments saw the first). `withoutClassifier`: nothing was missed, but the page classifier took no part. */
function hijackCounts(assessed) {
  const latest = assessed.map(v => v.hijackLater ?? v.hijack).filter(Boolean);
  const missed = (h) => h.degraded === true || h.pagesUnscored > 0;
  return {
    hijackLevels: countOf(assessed.map(highestLevel), HIJACK_LEVELS), hijackDegraded: latest.filter(h => h.degraded === true).length,
    raisedLater: assessed.filter(v => highestLevel(v) >= HIGH_LEVEL && v.hijack.level < HIGH_LEVEL).length,
    notFullyChecked: latest.filter(missed).length, withoutClassifier: latest.filter(h => !missed(h) && h.pagesUnscored === undefined).length
  };
}

/** The agent checkouts of the window. Only a verified one is assessed for hijacking, so only those have a level; of those with a
 *  reservation and no outcome, a retry of an earlier purchase is a `duplicate` (the first request has the outcome), one whose
 *  reservation is final lacks only the entry on its row (`outcomeMissing`), and the rest, also when the mandate was not read, is `open`. */
function verificationCounts({ rows, truncated }, mandates, stale) {
  const reservationsOf = new Map(mandates.map(m => [m.mandateId, m.reservations ?? {}]));
  const pending = rows.filter(v => v.reservationId && (v.outcome ?? null) === null && v.decision !== 'duplicate');
  const outcomeMissing = pending.filter(v => isFinal(reservationsOf.get(v.mandateId)?.[v.reservationId])).length;
  return {
    total: rows.length, truncated, results: countOf(rows.map(v => v.result), TRUST_RESULTS), mandateChecks: countOf(rows.map(v => v.mandateCheck), MANDATE_CHECKS),
    ...hijackCounts(rows.filter(v => v.result === 'verified')),
    outcomes: { ...countOf(rows.map(v => v.outcome), OUTCOMES), open: pending.length - outcomeMissing, outcomeMissing, duplicate: rows.filter(v => v.decision === 'duplicate').length, staleHolds: stale }
  };
}
const actionCounts = ({ rows, truncated }) => ({
  total: rows.length, truncated, byPolicy: Object.fromEntries(Object.values(KYA_POLICY_IDS).map(id => [id, countOf(rows.filter(a => a.policyId === id).map(a => a.outcome), ACTION_OUTCOMES)]))
});

/** `watch` is told of every database read (it may outlive the wait for it); `signal` stops new ones. `report` gets the error of a part that
 *  is left out. */
export async function buildKyaOverview({ stores, hours, nowMs, campaigns = null, report = () => {}, signal = undefined, watch = undefined }) {
  const sinceMs = nowMs - hours * 3600e3;
  const sinceIso = new Date(sinceMs).toISOString();
  const tables = [[stores.operators, OPERATOR_STATUSES], [stores.agents, AGENT_STATUSES], [stores.keys, KEY_STATUSES], [stores.credentials, CREDENTIAL_STATUSES], [stores.mandates, MANDATE_STATUSES]];
  const jobs = tables.flatMap(([store, statuses], table) => statuses.map(s => async () => ({ table, rows: await store.listWhere('status', s, { watch }) })));
  // the K2 tables can be missing (migration 031): that takes away their counts only
  const optional = (store) => async () => { try { return await store.listSince(sinceIso, REQUEST_SCAN, { watch }); } catch (err) { if (isMissingKyaK2Table(err)) return null; throw err; } };
  // without K3, or when they cannot be counted, the farms are null, never zero; the rest of the overview does not depend on them
  const farmsOf = async () => {
    if (!campaigns) return null;
    try {
      const out = {};
      for (const status of CAMPAIGN_STATUSES) out[status] = await campaigns.countWhere('status', status, { watch });
      return out;
    } catch (err) { if (!isMissingK3Table(err)) report(err); return null; }
  };
  const [window, verified, acted, farms, ...lists] = await runLimited([() => stores.requests.listSince(sinceIso, REQUEST_SCAN, { watch }), optional(stores.verifications), optional(stores.actions), farmsOf, ...jobs], READS_AT_ONCE, signal);
  const [operators, agents, keys, credentials, mandates] = tables.map((_t, table) => lists.filter(l => l.table === table).flatMap(l => l.rows));
  const byStatus = (rows, statuses) => countOf(rows.map(r => r.status), statuses);
  const pending = operators.filter(o => o.status === 'pending');
  const awaitingSecond = (rows, action) => rows.filter(o => openApproval(o, nowMs)?.action === action).length;
  const { rows } = window;
  return {
    hours, since: sinceIso,
    farms, operatorReputation: { ...countOf(operators.map(o => o.reputation?.state), REPUTATION_STATES), notComputed: operators.filter(o => !o.reputation).length },
    operators: byStatus(operators, OPERATOR_STATUSES), agents: byStatus(agents, AGENT_STATUSES), keys: byStatus(keys, KEY_STATUSES), credentials: byStatus(credentials, CREDENTIAL_STATUSES),
    mandates: countOf(mandates.map(m => mandateStatus(m, nowMs)), MANDATE_VIEW_STATUSES),
    kybQueue: { pending: pending.length, ...countOf(pending.map(o => o.kyb?.recommendation), RECOMMENDATIONS), awaitingSecondReviewer: awaitingSecond(pending, 'activate') },
    reinstatementsAwaitingSecondReviewer: awaitingSecond(operators.filter(o => o.status === 'suspended'), 'reinstate'),
    requests: {
      total: rows.length, truncated: window.truncated, verdicts: countOf(rows.map(r => r.verdict), TRUST_RESULTS),
      routes: Object.fromEntries(tally(rows.map(r => r.route), isRouteName)),
      topCodes: Object.fromEntries(tally(rows.flatMap(r => (Array.isArray(r.codes) ? r.codes : [])), isKnownCode).slice(0, TOP_CODES)),
      verifyMs: { checkout: percentiles(rows.filter(r => r.route === 'checkout').map(r => r.verifyMs)), allRoutes: percentiles(rows.map(r => r.verifyMs)) }
    },
    verifications: verified && verificationCounts(verified, mandates, staleHolds({ mandates, verified, sinceMs, nowMs })), policyActions: acted && actionCounts(acted), ...(verified && acted ? {} : { verificationMigrationRequired: true })
  };
}
