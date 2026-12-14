// ATO_PACK (R1, R2; plan ATO-2 ruling 2): four action policies, all shadow, registered through initSafety packs; the
// registry serves their mode/version/gates/audit unchanged and never matches them at a content checkpoint.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { PolicyRegistry, normalizePolicy, validatePolicy, evaluateGates, MODE_RANK } from '../../../agents/core/safety/policy-registry.js';
import { mergePacks } from '../../../agents/core/safety/bootstrap.js';
import { AGENT_CHECKPOINTS, MARKETPLACE_CHECKPOINTS } from '../../../agents/core/safety/constants.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { MARKETPLACE_PACK } from '../../trust-safety/policies/marketplace-pack.js';
import { ATO_PACK, ATO_POLICIES, ATO_POLICY_IDS, ATO_ACTION_CHECKPOINT, ATO_CONTENT_TYPE } from '../policies/ato-pack.js';

const memoryStore = () => {
  const rows = new Map();
  return { rows, loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
};

describe('ATO_PACK definitions', () => {
  it('five policies, ids as specified, all shadow, non-content scope, rules layer only, valid', () => {
    expect(ATO_PACK.name).toBe('ato');
    expect(ATO_PACK.detectors).toEqual({});
    expect(ATO_POLICIES.map(p => p.policyId)).toEqual(['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-LOCK', 'TS-ATO-MODEL']);
    expect(Object.values(ATO_POLICY_IDS)).toEqual(ATO_POLICIES.map(p => p.policyId));
    for (const p of ATO_POLICIES) {
      expect(p).toMatchObject({ mode: 'shadow', category: 'account_takeover', layers: ['rules'], scope: { checkpoints: [ATO_ACTION_CHECKPOINT], contentTypes: [ATO_CONTENT_TYPE] }, packVersion: 1 });
      expect(() => validatePolicy(normalizePolicy(p))).not.toThrow();
      expect(p.rules).toBeUndefined();
    }
    expect(ATO_POLICIES.map(p => [p.action, p.automaticAtBlock])).toEqual([['STEP_UP', true], ['REVOKE_SESSION', true], ['PAYOUT_HOLD', true], ['LOCK', false], ['MODEL_BLEND', false]]);
  });
  it('merges with the marketplace pack (no duplicate ids, no detectors) into 25 + 5 policies', () => {
    const { policies, extraDetectors } = mergePacks([MARKETPLACE_PACK, ATO_PACK], { coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: AGENT_SAFETY_POLICIES.map(p => p.policyId) });
    expect(AGENT_SAFETY_POLICIES.length + MARKETPLACE_PACK.policies.length).toBe(25);
    expect(policies).toHaveLength(MARKETPLACE_PACK.policies.length + 5);
    expect(Object.keys(extraDetectors).sort()).toEqual(Object.keys(MARKETPLACE_PACK.detectors).sort());
  });
});

describe('the existing registry serves ATO_PACK unchanged (no extension)', () => {
  it('register: 5 new shadow rows (version 1) with a policy.registered audit each; a second boot is a no-op', async () => {
    const store = memoryStore();
    const audit = { record: vi.fn() };
    const reg = new PolicyRegistry({ store, audit });
    await reg.init();
    for (const def of ATO_POLICIES) await reg.register(def);
    expect([...store.rows.values()].map(p => [p.policyId, p.mode, p.version])).toEqual(ATO_POLICIES.map(p => [p.policyId, 'shadow', 1]));
    expect(audit.record.mock.calls.map(([e]) => [e.type, e.subject.id, e.summary.mode])).toEqual(ATO_POLICIES.map(p => ['policy.registered', p.policyId, 'shadow']));
    const before = JSON.stringify([...store.rows.values()]);
    const reg2 = new PolicyRegistry({ store, audit });
    await reg2.init();
    for (const def of ATO_POLICIES) await reg2.register(def);
    expect(JSON.stringify([...store.rows.values()])).toBe(before);
    expect(audit.record).toHaveBeenCalledTimes(5);
  });
  it('registering never touches existing rows (incl. one at block) and never resets an existing ATO row\'s mode or version', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    for (const def of [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies]) await reg.register(def);
    expect([...store.rows.values()].some(p => p.mode === 'block')).toBe(true);
    const existing = JSON.stringify([...store.rows.values()]);
    for (const def of ATO_POLICIES) await reg.register(def);
    const afterIds = [...store.rows.keys()];
    expect(JSON.stringify(afterIds.filter(id => !id.startsWith('TS-ATO-')).map(id => store.rows.get(id)))).toBe(JSON.stringify(JSON.parse(existing)));
    // an ATO row an operator already promoted stays at its mode and version on re-registration
    const row = structuredClone(store.rows.get('TS-ATO-LOCK'));
    row.mode = 'escalate'; row.version = 3;
    store.rows.set('TS-ATO-LOCK', row);
    const reg2 = new PolicyRegistry({ store });
    await reg2.init();
    for (const def of ATO_POLICIES) await reg2.register(def);
    expect(store.rows.get('TS-ATO-LOCK')).toMatchObject({ mode: 'escalate', version: 3 });
  });
  it('an existing registry with the four ATO rows (one promoted) gains exactly one new row, TS-ATO-MODEL in shadow; the four stay byte-identical', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    const four = ATO_POLICIES.filter(p => p.policyId !== ATO_POLICY_IDS.MODEL);
    for (const def of four) await reg.register(def);
    const lock = structuredClone(store.rows.get('TS-ATO-LOCK'));
    lock.mode = 'escalate'; lock.version = 3;
    store.rows.set('TS-ATO-LOCK', lock);
    const before = JSON.stringify(four.map(p => store.rows.get(p.policyId)));
    const reg2 = new PolicyRegistry({ store });
    await reg2.init();
    for (const def of ATO_POLICIES) await reg2.register(def);
    expect([...store.rows.keys()]).toEqual([...four.map(p => p.policyId), 'TS-ATO-MODEL']);
    expect(JSON.stringify(four.map(p => store.rows.get(p.policyId)))).toBe(before);
    expect(store.rows.get('TS-ATO-MODEL')).toMatchObject({ mode: 'shadow', version: 1 });
  });
  it('match() never returns an ATO policy at any content checkpoint or content type', async () => {
    const reg = new PolicyRegistry({ store: memoryStore() });
    await reg.init();
    for (const def of [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies, ...ATO_POLICIES]) await reg.register(def);
    for (const cp of [...AGENT_CHECKPOINTS, ...MARKETPLACE_CHECKPOINTS]) {
      for (const ct of ['text', 'json', 'image', 'document']) {
        expect(reg.match(cp, ct).filter(p => p.policyId.startsWith('TS-ATO-'))).toEqual([]);
      }
    }
    expect(reg.match(ATO_ACTION_CHECKPOINT, ATO_CONTENT_TYPE).map(p => p.policyId)).toEqual(ATO_POLICIES.map(p => p.policyId));
  });
  it('gates block promotion without evidence (promotions are the user\'s, through the existing gates)', async () => {
    const reg = new PolicyRegistry({ store: memoryStore() });
    await reg.init();
    const p = await reg.register(ATO_POLICIES[0]);
    expect(evaluateGates(p).passed).toBe(false);
    expect(MODE_RANK[p.mode]).toBe(0);
  });
});

describe('gateway wiring', () => {
  it('initSafety registers ATO_PACK next to MARKETPLACE_PACK', () => {
    const src = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
    expect(src).toContain("import { ATO_PACK } from '../services/ato/policies/ato-pack.js';");
    expect(src).toContain('initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] })');
  });
});
