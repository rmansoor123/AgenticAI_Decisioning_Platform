// backend/services/kya/overview.js — the open Overview (plan K1 R12, ruling 22): counts and codes only. Registry tables are
// small and read exhaustively by status (indexed); the request log is ts-bounded (at most 20,000 rows, `truncated`). Names
// that come from rows (codes, routes) are shown only when they are known codes or shaped like a route name.
import { percentiles } from '../../agents/core/account-security/stats.js';
import { OPERATOR_STATUSES, AGENT_STATUSES, CREDENTIAL_STATUSES, MANDATE_STATUSES } from './constants.js';
import { KEY_STATUSES } from '../../agents/core/agent-identity/key-status.js';
import { TRUST_RESULTS, REASON_CODE_RE, isKnownCode } from '../../agents/core/agent-identity/reason-codes.js';
import { MANDATE_VIEW_STATUSES, mandateStatus, openApproval } from './views.js';

export const OVERVIEW_HOURS = Object.freeze([1, 6, 24, 168, 720]);
export const REQUEST_SCAN = 20000;
const TOP_CODES = 12;
const RECOMMENDATIONS = ['approve', 'review', 'decline'];
const isRouteName = (v) => typeof v === 'string' && REASON_CODE_RE.test(v);

const readBy = async (store, statuses) => (await Promise.all(statuses.map(s => store.listWhere('status', s)))).flat();
/** How often each of `names` occurs; anything else is left out. */
const countOf = (values, names) => Object.fromEntries(names.map(n => [n, values.filter(v => v === n).length]));
/** [name, count] of the values that pass `keep`, most frequent first. */
function tally(values, keep) {
  const counts = new Map();
  for (const v of values) if (keep(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export async function buildKyaOverview({ stores, hours, nowMs }) {
  const sinceIso = new Date(nowMs - hours * 3600e3).toISOString();
  const [operators, agents, keys, credentials, mandates, window] = await Promise.all([
    readBy(stores.operators, OPERATOR_STATUSES), readBy(stores.agents, AGENT_STATUSES), readBy(stores.keys, KEY_STATUSES),
    readBy(stores.credentials, CREDENTIAL_STATUSES), readBy(stores.mandates, MANDATE_STATUSES), stores.requests.listSince(sinceIso, REQUEST_SCAN)
  ]);
  const byStatus = (rows, statuses) => countOf(rows.map(r => r.status), statuses);
  const pending = operators.filter(o => o.status === 'pending');
  const { rows } = window;
  return {
    hours, since: sinceIso,
    operators: byStatus(operators, OPERATOR_STATUSES), agents: byStatus(agents, AGENT_STATUSES), keys: byStatus(keys, KEY_STATUSES), credentials: byStatus(credentials, CREDENTIAL_STATUSES),
    mandates: countOf(mandates.map(m => mandateStatus(m, nowMs)), MANDATE_VIEW_STATUSES),
    kybQueue: { pending: pending.length, ...countOf(pending.map(o => o.kyb?.recommendation), RECOMMENDATIONS), awaitingSecondReviewer: pending.filter(o => openApproval(o, nowMs)).length },
    requests: {
      total: rows.length, truncated: window.truncated, verdicts: countOf(rows.map(r => r.verdict), TRUST_RESULTS),
      routes: Object.fromEntries(tally(rows.map(r => r.route), isRouteName)),
      topCodes: Object.fromEntries(tally(rows.flatMap(r => (Array.isArray(r.codes) ? r.codes : [])), isKnownCode).slice(0, TOP_CODES)),
      verifyMs: percentiles(rows.map(r => r.verifyMs))
    }
  };
}
