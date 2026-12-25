// backend/services/kya/policies/register-pack.js
/**
 * Registers KYA_PACK through the two steps initSafety uses for packs: mergePacks validation (no duplicate id, no detector
 * override) against the live ids, then registry.register per policy (new: created in shadow; existing: pack upgrade only, never
 * a mode change). It runs beside initSafety so the gateway's initSafety line, pinned by ATO's ato-pack.test.js, stays as it is.
 */
import { mergePacks } from '../../../agents/core/safety/bootstrap.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { KYA_PACK } from './kya-pack.js';

const refuse = (message) => { throw Object.assign(new Error(message), { code: 'pack_invalid' }); };

export async function registerKyaPack({ registry, pack = KYA_PACK, log = console.log }) {
  if (!registry) { log('[kya] KYA_PACK not registered: no policy registry (safety disabled)'); return { registered: 0, reason: 'registry_unavailable' }; }
  for (const p of pack.policies) {
    if (!/^TS-KYA-[A-Z0-9-]{1,40}$/.test(String(p.policyId))) refuse('a KYA pack policy id must start with TS-KYA-');
    // A TS-KYA row is only ever created in shadow; promotion is the user's, through the registry's gates.
    if (p.mode !== 'shadow') refuse(`KYA pack policy ${p.policyId} must be defined in shadow`);
  }
  const own = new Set(pack.policies.map(p => p.policyId));
  const before = new Set(registry.list().map(p => p.policyId));
  const { policies } = mergePacks([pack], { coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: [...before].filter(id => !own.has(id)) });
  for (const def of policies) await registry.register(def);
  const added = policies.filter(d => !before.has(d.policyId)).length;
  const total = registry.list().length;
  log(`[kya] KYA_PACK: ${policies.length} policies (${added} new, shadow), registry now ${total}`);
  return { registered: added, total };
}
