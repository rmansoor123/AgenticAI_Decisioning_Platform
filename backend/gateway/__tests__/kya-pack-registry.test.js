// plan K2 Task 2: the policy registry as the gateway fills it. Tests that need both Payments and KYA live here (domain separation).
import { describe, it, expect } from 'vitest';
import { PolicyRegistry } from '../../agents/core/safety/policy-registry.js';
import { AGENT_SAFETY_POLICIES } from '../../agents/core/safety/policies/agent-safety-pack.js';
import { MARKETPLACE_PACK } from '../../services/trust-safety/policies/marketplace-pack.js';
import { ATO_PACK } from '../../services/ato/policies/ato-pack.js';
import { PAYMENTS_PACK } from '../../services/payments/policies/payments-pack.js';
import { registerPaymentsPack } from '../../services/payments/policies/register-pack.js';
import { registerKyaPack } from '../../services/kya/policies/register-pack.js';

describe('KYA_PACK beside the other packs', () => {
  it('35 rows become 39; the 35 stay as they were, and the Payments pack is refused by the KYA registration', async () => {
    const rows = new Map();
    const store = { loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => structuredClone(rows.get(id) ?? null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
    const registry = new PolicyRegistry({ store });
    await registry.init();
    for (const def of [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies, ...ATO_PACK.policies]) await registry.register(def);
    const log = () => {};
    expect((await registerPaymentsPack({ registry, log })).total).toBe(35);
    const before = JSON.stringify([...rows.values()]);
    await expect(registerKyaPack({ registry, pack: PAYMENTS_PACK, log })).rejects.toMatchObject({ code: 'pack_invalid' });
    expect(await registerKyaPack({ registry, log })).toEqual({ registered: 4, total: 39 });
    expect(JSON.stringify([...rows.values()].filter(p => !p.policyId.startsWith('TS-KYA-')))).toBe(before);
    expect([...rows.values()].filter(p => p.policyId.startsWith('TS-KYA-')).map(p => p.mode)).toEqual(['shadow', 'shadow', 'shadow', 'shadow']);
  });
});
