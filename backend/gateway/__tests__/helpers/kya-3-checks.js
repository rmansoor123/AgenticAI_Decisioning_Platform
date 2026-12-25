// backend/gateway/__tests__/helpers/kya-3-checks.js — what the K3 integration suite concludes from the rows it read. Pure, so that
// kya-3-checks.test.js can try it without a stack. Counts, kinds and codes only: no id or hash in an answer.
import { detectFarms } from '../../../agents/core/agent-identity/farm-detect.js';

/** Which verified checkouts that Payments took have no behaviour row, and how many of them the services say they left out. `observer`,
 *  `payments`: their status(). Both can count one checkout, or one that has its row after all, so `explained` is an upper bound. */
export function accountForRows({ taken, rows, observer, payments }) {
  const observed = new Set(rows.map(r => r.checkoutId));
  const expected = new Set(taken);
  const missing = taken.filter(id => !observed.has(id)).length;
  const reasons = {
    observer_overloaded: observer.overloaded, skipped_no_budget: observer.codes.skipped_no_budget ?? 0, observer_failed: observer.failed,
    trust_unavailable: payments.agentTrustUnavailable   // the guard refused the call, or it failed or took too long
  };
  const explained = Object.values(reasons).reduce((a, b) => a + b, 0);
  return { missing, explained, unexplained: Math.max(0, missing - explained), foreign: rows.filter(r => !expected.has(r.checkoutId)).length, reasons };
}

/** The stored farms and the index against the rule on the same rows, after the first tick of a run. `declinedOf`: checkout id -> whether the issuer declined
 *  it; `nowIso`: the time of the tick; `activeFarmOf`: the index; `kindsOf`: principal -> the kinds it was simulated as.
 *  -> { expected: how many farms the rule finds, contradictions: [{ what, kinds }] }, one per person and difference. */
export function farmContradictions({ rows, declinedOf, campaigns, activeFarmOf, config, nowIso, kindsOf }) {
  const contradictions = [];
  let expected = 0;
  for (const [operatorId, own] of Map.groupBy(rows.filter(r => r.principalKey), r => r.operatorId)) {
    const { farms } = detectFarms({ rows: own.map(r => ({ ...r, declined: declinedOf.get(r.checkoutId) ?? null })), config, nowIso });
    expected += farms.length;
    const stored = campaigns.filter(c => c.operatorId === operatorId);
    const groupOf = (list, principal) => JSON.stringify(list.filter(f => f.members.includes(principal)).map(f => [...f.members].sort()).sort());
    for (const principalKey of new Set([...own.map(r => r.principalKey), ...stored.flatMap(c => c.members)])) {
      const say = (what) => contradictions.push({ what, kinds: [...(kindsOf.get(principalKey) ?? [])].sort() });
      if (groupOf(farms, principalKey) !== groupOf(stored, principalKey)) say('record');
      const open = stored.filter(c => c.status === 'ACTIVE' && c.members.includes(principalKey)).map(c => c.campaignId);
      const answer = activeFarmOf({ operatorId, principalKey, runId: own[0].runId })?.campaignId ?? null;
      if (open.length ? !open.includes(answer) : answer !== null) say('index');
    }
  }
  const known = new Set(rows.map(r => r.operatorId));
  for (const c of campaigns) if (!known.has(c.operatorId)) contradictions.push({ what: 'operator', kinds: [] });
  return { expected, contradictions };
}
