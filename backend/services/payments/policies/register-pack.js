// backend/services/payments/policies/register-pack.js
/**
 * Registers PAYMENTS_PACK through the same two steps initSafety uses for packs (bootstrap.js:266-270): mergePacks validation
 * (no duplicate id, no detector override) against the live ids, then registry.register per policy (new -> created in its
 * pack mode, shadow; existing -> pack upgrade only, never a mode change; policy-registry.js:197-227). It runs right after
 * initSafety so the gateway's initSafety line, pinned by ATO's ato-pack.test.js:115, stays byte-identical (plan P2 ruling 2).
 */
import { mergePacks } from '../../../agents/core/safety/bootstrap.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { PAYMENTS_PACK } from './payments-pack.js';

export async function registerPaymentsPack({ registry, pack = PAYMENTS_PACK, log = console.log }) {
  if (!registry) { log('[payments] PAYMENTS_PACK not registered: no policy registry (safety disabled)'); return { registered: 0, reason: 'registry_unavailable' }; }
  for (const p of pack.policies) if (!/^TS-PAY-[A-Z0-9-]{1,40}$/.test(String(p.policyId))) throw Object.assign(new Error('a payments pack policy id must start with TS-PAY-'), { code: 'pack_invalid' });
  // A TS-PAY row is only ever created in shadow; promotion is the user's, through the registry's gates (review M1).
  for (const p of pack.policies) if (p.mode !== 'shadow') throw Object.assign(new Error(`payments pack policy ${p.policyId} must be defined in shadow`), { code: 'pack_invalid' });
  const own = new Set(pack.policies.map(p => p.policyId));
  const before = new Set(registry.list().map(p => p.policyId));
  const { policies } = mergePacks([pack], { coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: [...before].filter(id => !own.has(id)) });
  for (const def of policies) await registry.register(def);
  const added = policies.filter(d => !before.has(d.policyId)).length;
  const total = registry.list().length;
  log(`[payments] PAYMENTS_PACK: ${policies.length} policies (${added} new, shadow), registry now ${total}`);
  return { registered: added, total };
}
