// backend/services/kya/governance/fairness-source.js
/**
 * KYA checks for fairness audits (plan K4 Task 6). One check per verification in [windowStart, windowEnd). The subject is the operator:
 * its id stays in this process, the runner stores and serves buckets and rates only. wouldBe = the KYA actions recorded for the
 * checkout, whatever their outcome (`would_have` is what a policy in shadow would have done); effective = those executed.
 * `operator_liability` is a decision people made, so it stands in both and names no policy: a case whose confirmed party is the operator and
 * that was not reversed or reopened when the audit ran. Actions carry no operator, so they are joined through the checkout.
 */
import { ageBand, UNKNOWN } from '../../../agents/core/safety/governance/fairness.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { AGENT_PURPOSES } from '../constants.js';
import { isMissingKyaK4Table } from '../k4-tables.js';
import { KYA_POLICY_IDS as P } from '../policies/kya-pack.js';

export const KYA_FAIRNESS_RATES = Object.freeze(['refuse', 'step_up', 'review', 'operator_liability']);
export const KYA_FAIRNESS_DIMENSIONS = Object.freeze(['agent_purpose', 'operator_age', 'operator_country']);
const POLICY_BY_RATE = Object.freeze({ refuse: P.REFUSE, step_up: P.STEPUP, review: P.REVIEW });
const RATE_OF = Object.freeze(Object.fromEntries(Object.entries(POLICY_BY_RATE).map(([rate, id]) => [id, rate])));
const WHERE = "data->>'ts' >= ? AND data->>'ts' < ?";
const CHUNK = 200;
const HELD = new Set(['confirmed', 'recovered']);

/** The rows of `table` whose `field` is one of `ids`. */
async function byIds(db, table, field, ids) {
  const rows = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    rows.push(...(await db.query(table, `data->>'${field}' IN (${part.map(() => '?').join(', ')})`, part, 5 * CHUNK)).map(rowData).filter(Boolean));
  }
  return rows;
}
const distinct = (xs) => [...new Set(xs.filter(x => typeof x === 'string' && x))];

export async function loadKyaChecks(getDb, { windowStart, windowEnd, limit = 20000 }) {
  const db = getDb();
  const inWindow = (r) => typeof r?.ts === 'string' && r.ts >= windowStart && r.ts < windowEnd;
  const verificationRows = await db.query('kya_verifications', WHERE, [windowStart, windowEnd], limit);
  const verifications = verificationRows.map(rowData).filter(v => inWindow(v) && v.checkoutId);
  const actionRows = await db.query('kya_actions', WHERE, [windowStart, windowEnd], limit);
  const actions = actionRows.map(rowData).filter(a => inWindow(a) && a.checkoutId && Object.hasOwn(RATE_OF, a.policyId));
  const operators = new Map((await byIds(db, 'kya_operators', 'operatorId', distinct(verifications.map(v => v.operatorId)))).map(o => [o.operatorId, o]));
  const agents = new Map((await byIds(db, 'kya_agents', 'agentId', distinct(verifications.map(v => v.agentId)))).map(a => [a.agentId, a]));
  let cases = [];
  try { cases = await byIds(db, 'kya_liability', 'checkoutId', distinct(verifications.map(v => v.checkoutId))); } catch (err) { if (!isMissingKyaK4Table(err)) throw err; }   // migration 033 not applied: no case exists
  const carried = new Set(cases.filter(c => HELD.has(c.status) && c.confirmed?.party === 'operator').map(c => c.checkoutId));
  const byCheckout = new Map();
  for (const a of actions) byCheckout.set(a.checkoutId, [...(byCheckout.get(a.checkoutId) ?? []), a]);
  const checks = verifications.filter(v => v.operatorId).sort((a, b) => a.ts.localeCompare(b.ts)).map((v) => {
    const acts = byCheckout.get(v.checkoutId) ?? [];
    const operator = operators.get(v.operatorId); const purpose = agents.get(v.agentId)?.purpose;
    const ratesOf = (list) => [...new Set([...list.map(a => RATE_OF[a.policyId]), ...(carried.has(v.checkoutId) ? ['operator_liability'] : [])])].sort();
    return {
      subjectId: v.operatorId, at: v.ts, source: 'kya', policyByRate: POLICY_BY_RATE,
      wouldBe: ratesOf(acts), effective: ratesOf(acts.filter(a => a.outcome === 'executed')),
      groups: { agent_purpose: AGENT_PURPOSES.includes(purpose) ? purpose : UNKNOWN, operator_age: ageBand(operator?.createdAt, v.ts), operator_country: /^[A-Za-z]{2}$/.test(String(operator?.country)) ? operator.country.toUpperCase() : UNKNOWN }
    };
  });
  const missing = new Set(checks.map(c => c.subjectId).filter(id => !operators.has(id))).size;
  return { checks, source: { events: checks.length, actions: actions.length, sellersMissing: missing, truncated: verificationRows.length >= limit || actionRows.length >= limit, windowStart, windowEnd } };
}
