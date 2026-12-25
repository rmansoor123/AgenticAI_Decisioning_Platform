// plan K2 Task 2: KYA_PACK, its action policies (the fifth, TS-KYA-MODEL: policies/__tests__/kya-pack-k3.test.js) that start in shadow, and its registration beside initSafety. The count beside
// the Payments pack is tested in gateway/__tests__/kya-pack-registry.test.js (KYA imports no Payments code, tests included).
import { describe, it, expect, vi } from 'vitest';
import { PolicyRegistry, normalizePolicy, validatePolicy } from '../../../agents/core/safety/policy-registry.js';
import { AGENT_CHECKPOINTS, MARKETPLACE_CHECKPOINTS } from '../../../agents/core/safety/constants.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { KYA_PACK, KYA_POLICY_IDS, KYA_ACTION_CHECKPOINT, KYA_CONTENT_TYPE } from '../policies/kya-pack.js';
import { registerKyaPack } from '../policies/register-pack.js';

const memoryStore = () => {
  const rows = new Map();
  return { rows, loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
};
async function registryWith(defs = AGENT_SAFETY_POLICIES, store = memoryStore(), audit = null) {
  const registry = new PolicyRegistry({ store, audit });
  await registry.init();
  for (const def of defs) await registry.register(def);
  return { registry, store };
}
const log = () => {};
const packOf = (policies, detectors = {}) => ({ name: 'kya', policies, detectors });

describe('KYA_PACK definitions', () => {
  it('four action policies and the one of the model, all in shadow, for a checkpoint and content type of their own', () => {
    expect(KYA_POLICY_IDS).toEqual({ REFUSE: 'TS-KYA-REFUSE', STEPUP: 'TS-KYA-STEPUP', REVIEW: 'TS-KYA-REVIEW', RESTRICT: 'TS-KYA-RESTRICT' });
    expect(KYA_PACK.name).toBe('kya');
    expect(KYA_PACK.detectors).toEqual({});
    expect(KYA_PACK.policies.map(p => [p.policyId, p.action, p.automaticAtBlock])).toEqual([
      ['TS-KYA-REFUSE', 'refuse_checkout', true], ['TS-KYA-STEPUP', 'principal_confirmation', true],
      ['TS-KYA-REVIEW', 'manual_review', true], ['TS-KYA-RESTRICT', 'recommend_restriction', false], ['TS-KYA-MODEL', 'model_blend', false]
    ]);
    expect([KYA_ACTION_CHECKPOINT, KYA_CONTENT_TYPE]).toEqual(['kya_action', 'agent_checkout']);
    for (const p of KYA_PACK.policies) {
      expect(p).toMatchObject({ category: 'agent_commerce', scope: { checkpoints: ['kya_action'], contentTypes: ['agent_checkout'] }, layers: ['rules'], severity: 'high', mode: 'shadow', packVersion: 1, owner: 'kya' });
      expect(() => validatePolicy(normalizePolicy(p))).not.toThrow();
      expect(Object.isFrozen(p)).toBe(true);
    }
  });
  it('is never matched at a content checkpoint, so no detector, verdict or paid call runs for it', async () => {
    const { registry } = await registryWith(KYA_PACK.policies);
    for (const cp of [...AGENT_CHECKPOINTS, ...MARKETPLACE_CHECKPOINTS]) for (const ct of ['text', 'json', 'image', 'document']) expect(registry.match(cp, ct), `${cp} ${ct}`).toEqual([]);
    expect(registry.match(KYA_ACTION_CHECKPOINT, KYA_CONTENT_TYPE)).toHaveLength(5);
  });
});

describe('registerKyaPack', () => {
  it('adds five shadow rows once; an existing row keeps its mode and version', async () => {
    const { registry, store } = await registryWith();
    const n = AGENT_SAFETY_POLICIES.length;
    const spy = vi.fn();
    expect(await registerKyaPack({ registry, log: spy })).toEqual({ registered: 5, total: n + 5 });
    expect(spy).toHaveBeenCalledWith(`[kya] KYA_PACK: 5 policies (5 new, shadow), registry now ${n + 5}`);
    for (const id of Object.values(KYA_POLICY_IDS)) expect(store.rows.get(id)).toMatchObject({ mode: 'shadow', version: 1 });
    expect(store.rows.get('TS-KYA-RESTRICT').automaticAtBlock).toBe(false);
    store.rows.set('TS-KYA-REFUSE', { ...store.rows.get('TS-KYA-REFUSE'), mode: 'escalate', version: 3 });
    const before = JSON.stringify([...store.rows]);
    const again = await registryWith([], store);
    expect(await registerKyaPack({ registry: again.registry, log })).toEqual({ registered: 0, total: n + 5 });
    expect(JSON.stringify([...store.rows])).toBe(before);
  });
  it('without a registry it registers nothing and says so', async () => {
    expect(await registerKyaPack({ registry: null, log })).toEqual({ registered: 0, reason: 'registry_unavailable' });
  });
  it('refuses, before writing anything, a foreign id, a mode other than shadow, a duplicate and a detector override', async () => {
    const { registry, store } = await registryWith();
    const [first, second] = KYA_PACK.policies;
    const size = store.rows.size;
    for (const policyId of ['TS-PAY-DECLINE', 'TS-ATO-LOCK', 'TS-KYA-', 'TS-KYA-refuse', 'XTS-KYA-REFUSE', undefined]) {
      await expect(registerKyaPack({ registry, pack: packOf([first, { ...second, policyId }]), log }), String(policyId)).rejects.toMatchObject({ code: 'pack_invalid' });
    }
    for (const mode of ['flag', 'escalate', 'block', 'draft', 'retired', undefined]) {
      await expect(registerKyaPack({ registry, pack: packOf([first, { ...second, mode }]), log }), String(mode)).rejects.toMatchObject({ code: 'pack_invalid' });
    }
    await expect(registerKyaPack({ registry, pack: packOf([first, first]), log })).rejects.toThrow(/defined twice/);
    await expect(registerKyaPack({ registry, pack: packOf([first], { [Object.keys(DETECTORS)[0]]: () => null }), log })).rejects.toThrow(/detector/i);
    expect(store.rows.size).toBe(size);
  });
});
