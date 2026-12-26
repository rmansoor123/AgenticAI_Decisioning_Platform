// backend/evaluation/seller-risk/honest.js — the honest decision on simulated sellers (plan S1 Task 5): as the platform records it
// today, without a provider (`assessSeller`), and with the simulated provider.
import { assessSeller } from '../../services/seller-risk/assess.js';
import { honestDecision } from '../../services/seller-risk/decision.js';
import { CHECKS } from '../../services/seller-risk/checks/result.js';
import { createSimulatedProvider } from '../../services/seller-risk/simulator/provider.js';

const kept = ({ action, missing, contradicted }) => ({ action, missing: missing.map(m => m.check), contradicted: contradicted.map(c => c.check) });
/** What the lookup in the database would answer; assessSeller itself compares the values. */
const rowOf = ({ sellerId, email, phone, taxId, businessName }) => ({ seller_id: sellerId, email, phone, taxId, businessName });

/** `present`: the results of the present run with the chosen plan with their evidence, in the order of the plan. */
export async function honestWithoutProvider(plan, present, screenPerson) {
  const results = [];
  for (const [i, { sellerData }] of plan.sellers.entries()) {
    const earlier = plan.sellers.slice(0, i).map(s => rowOf(s.sellerData));
    const found = await assessSeller({ sellerData, evidence: present[i].evidence, screenPerson, findDuplicates: async () => earlier, now: Date.now });
    if (found.duplicates.status !== 'done') throw Object.assign(new Error('duplicate_lookup_failed'), { code: 'duplicate_lookup_failed' });
    results.push({ ...kept(found), duplicateFound: found.duplicates.count > found.duplicates.weakCount });
  }
  return results;
}

/** Here the simulator says whether a seller is a company. */
export function honestWithProvider(plan, seed, variant) {
  const provider = createSimulatedProvider({ plan, seed, variant });
  return plan.sellers.map(({ sellerData, truth }) =>
    kept(honestDecision({ checks: CHECKS.map(c => provider.check(c, sellerData.sellerId, plan.runId)), isCompany: truth.isCompany })));
}
