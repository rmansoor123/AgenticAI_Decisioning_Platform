// backend/services/ato/governance/fairness-source.js
/**
 * ATO checks for fairness audits (spec §10; plan ATO-4 ruling 18). One check per scored auth event of a step-up-eligible
 * type in [windowStart, windowEnd): wouldBe = the actions recorded for it (step_up: TS-ATO-STEP-UP, lock: TS-ATO-LOCK, any
 * outcome); effective = those applied (step-up `applied`, lock `case_opened`). Groups from the sellers row exactly as the
 * marketplace source does. Both reads bound ts in the WHERE clause and are capped at `limit` (truncated flagged). Checks
 * and exact counts stay in process: the runner buckets them before anything is stored or served. Label-blind.
 */
import { groupKeysFor, languageSourceOf } from '../../../agents/core/safety/governance/fairness.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { ACTION_RULES } from '../decide.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';

export const ATO_FAIRNESS_RATES = Object.freeze(['step_up', 'lock', 'actioned']);
const RATE_OF = Object.freeze({ [ATO_POLICY_IDS.STEP_UP]: 'step_up', [ATO_POLICY_IDS.LOCK]: 'lock' });
const APPLIED = Object.freeze({ step_up: 'applied', lock: 'case_opened' });
const POLICY_BY_RATE = Object.freeze({ step_up: ATO_POLICY_IDS.STEP_UP, lock: ATO_POLICY_IDS.LOCK });
const byBasis = (rates) => (rates.length === 1 ? { ...POLICY_BY_RATE, actioned: POLICY_BY_RATE[rates[0]] } : POLICY_BY_RATE);
const ELIGIBLE = new Set(ACTION_RULES.rules.filter(r => r.policyId === ATO_POLICY_IDS.STEP_UP).flatMap(r => r.types));
const WHERE = "data->>'ts' >= ? AND data->>'ts' < ?";

export async function loadAtoChecks(getDb, { windowStart, windowEnd, limit = 20000 }) {
  const db = getDb();
  const inWindow = (r) => r && r.ts >= windowStart && r.ts < windowEnd;
  const evRows = await db.query('auth_events', WHERE, [windowStart, windowEnd], limit);
  const events = evRows.map(rowData).filter(e => inWindow(e) && e.score && ELIGIBLE.has(e.type));
  const actRows = await db.query('ato_actions', WHERE, [windowStart, windowEnd], limit);
  const actions = actRows.map(rowData).filter(a => inWindow(a) && Object.hasOwn(RATE_OF, a.policyId));
  const byEvent = new Map();
  for (const a of actions) { const s = byEvent.get(a.eventId) ?? []; s.push(a); byEvent.set(a.eventId, s); }
  const sellers = new Map();
  for (const id of new Set(events.map(e => e.sellerId))) sellers.set(id, rowData(await db.getById('sellers', 'seller_id', id)));
  const sorted = (xs) => [...new Set(xs)].sort();
  const checks = events.sort((a, b) => a.ts.localeCompare(b.ts)).map((e) => {
    const acts = byEvent.get(e.eventId) ?? [];
    const seller = sellers.get(e.sellerId);
    const wouldBe = sorted(acts.map(a => RATE_OF[a.policyId]));
    const effective = sorted(acts.filter(a => a.outcome === APPLIED[RATE_OF[a.policyId]]).map(a => RATE_OF[a.policyId]));
    return {
      sellerId: e.sellerId, at: e.ts, source: 'ato', policyId: ATO_POLICY_IDS.STEP_UP, policyByRate: POLICY_BY_RATE,
      // final fix minor 10: `actioned` names the policy actually recorded on that basis when exactly one fired (lock-only ->
      // TS-ATO-LOCK); with both, the step-up default stands
      policyByBasis: { wouldBe: byBasis(wouldBe), effective: byBasis(effective) },
      wouldBe, effective, groups: groupKeysFor(seller, e.ts), languageSource: languageSourceOf(seller)
    };
  });
  return { checks, source: { events: checks.length, actions: actions.length, sellersMissing: [...sellers.values()].filter(s => !s).length, truncated: evRows.length >= limit || actRows.length >= limit, windowStart, windowEnd } };
}
