// plan K3 Task 6: TS-KYA-MODEL, the fifth policy of the pack. The count beside the other packs: gateway/__tests__/kya-pack-registry.test.js.
import { describe, it, expect } from 'vitest';
import { PolicyRegistry, normalizePolicy, validatePolicy } from '../../../../agents/core/safety/policy-registry.js';
import { AGENT_CHECKPOINTS, MARKETPLACE_CHECKPOINTS } from '../../../../agents/core/safety/constants.js';
import { KYA_MODEL_POLICY, KYA_MODEL_POLICY_ID, KYA_PACK, KYA_POLICIES, KYA_POLICY_IDS } from '../kya-pack.js';
import { registerKyaPack } from '../register-pack.js';

const storeOf = (rows) => ({ loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => structuredClone(rows.get(id) ?? null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } });
const registryOn = async (rows) => { const r = new PolicyRegistry({ store: storeOf(rows) }); await r.init(); return r; };
const log = () => {};

describe('TS-KYA-MODEL', () => {
  it('is a policy of the scoring, in shadow, that no content check matches', () => {
    expect(KYA_MODEL_POLICY).toMatchObject({ policyId: 'TS-KYA-MODEL', category: 'agent_commerce', action: 'model_blend', mode: 'shadow', automaticAtBlock: false, packVersion: 1, owner: 'kya', scope: { checkpoints: ['kya_action'], contentTypes: ['agent_checkout'] } });
    expect(Object.isFrozen(KYA_MODEL_POLICY)).toBe(true);
    expect(() => validatePolicy(normalizePolicy(KYA_MODEL_POLICY))).not.toThrow();
    expect([...AGENT_CHECKPOINTS, ...MARKETPLACE_CHECKPOINTS]).not.toContain('kya_action');
  });
  it('says that a promotion adds no enforcement yet (ruling S4)', () => {
    for (const text of [KYA_MODEL_POLICY.description, KYA_MODEL_POLICY.constitution]) expect(text).toMatch(/promot\w+ .*(adds|enforces) no/i);
  });
  it('is no action policy: the executor and the action selection do not know it', () => {
    expect(KYA_PACK.policies).toEqual([...KYA_POLICIES, KYA_MODEL_POLICY]);
    expect(Object.values(KYA_POLICY_IDS)).not.toContain(KYA_MODEL_POLICY_ID);
    expect(KYA_POLICIES).toHaveLength(4);
  });
  it('five are registered in shadow; again changes nothing, also not a mode that is no longer shadow', async () => {
    const rows = new Map();
    expect(await registerKyaPack({ registry: await registryOn(rows), log })).toEqual({ registered: 5, total: 5 });
    expect([...rows.values()].map(p => p.mode)).toEqual(Array(5).fill('shadow'));
    rows.set(KYA_MODEL_POLICY_ID, { ...rows.get(KYA_MODEL_POLICY_ID), mode: 'flag', version: 4 });
    const before = JSON.stringify([...rows]);
    expect(await registerKyaPack({ registry: await registryOn(rows), log })).toEqual({ registered: 0, total: 5 });
    expect(JSON.stringify([...rows])).toBe(before);
  });
  it('a registry with the four of K2 gets the fifth', async () => {
    const rows = new Map(); const first = await registryOn(rows);
    for (const p of KYA_POLICIES) await first.register(p);
    expect(await registerKyaPack({ registry: await registryOn(rows), log })).toEqual({ registered: 1, total: 5 });
  });
});
