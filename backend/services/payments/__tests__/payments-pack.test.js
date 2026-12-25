// PAYMENTS_PACK (R1; plan P2 ruling 2; P4 R1): four action policies + TS-PAY-MODEL, all shadow, non-content scope, registered next to initSafety
// packs; the registry serves them unchanged, never matches them at a content checkpoint, never overwrites an existing mode.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { PolicyRegistry, normalizePolicy, validatePolicy } from '../../../agents/core/safety/policy-registry.js';
import { mergePacks } from '../../../agents/core/safety/bootstrap.js';
import { AGENT_CHECKPOINTS, MARKETPLACE_CHECKPOINTS } from '../../../agents/core/safety/constants.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { AUDIT_EVENT_TYPES, sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { MARKETPLACE_PACK } from '../../trust-safety/policies/marketplace-pack.js';
import { ATO_PACK } from '../../ato/policies/ato-pack.js';
import { PAYMENTS_PACK, PAYMENTS_POLICIES, PAYMENTS_POLICY_IDS, POLICY_BY_ACTION, PAYMENTS_ACTION_CHECKPOINT, PAYMENTS_CONTENT_TYPE, PAYMENTS_MODEL_POLICY, PAYMENTS_MODEL_POLICY_ID } from '../policies/payments-pack.js';
import { registerPaymentsPack } from '../policies/register-pack.js';

const memoryStore = () => {
  const rows = new Map();
  return { rows, loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
};
const ALL_BEFORE = () => [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies, ...ATO_PACK.policies];

describe('PAYMENTS_PACK definitions', () => {
  it('four policies, ids as specified, all shadow, non-content scope, rules layer only, valid, one per action', () => {
    expect(PAYMENTS_PACK.name).toBe('payments');
    expect(PAYMENTS_PACK.detectors).toEqual({});
    expect(PAYMENTS_POLICIES.map(p => p.policyId)).toEqual(['TS-PAY-3DS', 'TS-PAY-DECLINE', 'TS-PAY-VELOCITY-HOLD', 'TS-PAY-REVIEW']);
    expect(Object.values(PAYMENTS_POLICY_IDS)).toEqual(PAYMENTS_POLICIES.map(p => p.policyId));
    for (const p of PAYMENTS_POLICIES) {
      expect(p).toMatchObject({ mode: 'shadow', category: 'payment_fraud', layers: ['rules'], scope: { checkpoints: [PAYMENTS_ACTION_CHECKPOINT], contentTypes: [PAYMENTS_CONTENT_TYPE] }, packVersion: 1, automaticAtBlock: true });
      expect(() => validatePolicy(normalizePolicy(p))).not.toThrow();
      expect(p.rules).toBeUndefined();
      expect(JSON.stringify(p)).not.toMatch(/buyer|seller|marketplace/i);
    }
    expect(POLICY_BY_ACTION).toEqual({ require_3ds: 'TS-PAY-3DS', decline: 'TS-PAY-DECLINE', velocity_hold: 'TS-PAY-VELOCITY-HOLD', manual_review: 'TS-PAY-REVIEW' });
  });
  it('P4 (R1): the pack holds the four action policies plus TS-PAY-MODEL (shadow, packVersion 1, scoring layer, never automatic)', () => {
    expect(PAYMENTS_PACK.policies.map(p => p.policyId)).toEqual([...PAYMENTS_POLICIES.map(p => p.policyId), 'TS-PAY-MODEL']);
    expect(PAYMENTS_MODEL_POLICY_ID).toBe('TS-PAY-MODEL');
    expect(PAYMENTS_MODEL_POLICY).toMatchObject({ mode: 'shadow', packVersion: 1, action: 'model_blend', automaticAtBlock: false, layers: ['rules'], scope: { checkpoints: [PAYMENTS_ACTION_CHECKPOINT], contentTypes: [PAYMENTS_CONTENT_TYPE] } });
    expect(Object.isFrozen(PAYMENTS_MODEL_POLICY)).toBe(true);
    expect(Object.isFrozen(PAYMENTS_PACK.policies)).toBe(true);
    expect(() => validatePolicy(normalizePolicy(PAYMENTS_MODEL_POLICY))).not.toThrow();
    expect(JSON.stringify(PAYMENTS_MODEL_POLICY)).not.toMatch(/buyer|seller|marketplace/i);
    expect(Object.values(POLICY_BY_ACTION)).not.toContain('TS-PAY-MODEL');
    expect(Object.values(PAYMENTS_POLICY_IDS)).not.toContain('TS-PAY-MODEL');
  });
  it('merges with the agent, marketplace and ATO packs into 30 + 5 = 35 policies (no duplicate id, no detector)', () => {
    const { policies, extraDetectors } = mergePacks([MARKETPLACE_PACK, ATO_PACK, PAYMENTS_PACK], { coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: AGENT_SAFETY_POLICIES.map(p => p.policyId) });
    expect(AGENT_SAFETY_POLICIES.length + MARKETPLACE_PACK.policies.length + ATO_PACK.policies.length).toBe(30);
    expect(AGENT_SAFETY_POLICIES.length + policies.length).toBe(35);
    expect(Object.keys(extraDetectors).sort()).toEqual(Object.keys(MARKETPLACE_PACK.detectors).sort());
  });
  it('the gateway registers the pack right after initSafety, whose (ATO-pinned) call text is unchanged', () => {
    const server = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
    expect(server).toContain('initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] })');   // ato-pack.test.js:115 pins it
    expect(server).toContain("import { registerPaymentsPack } from '../services/payments/policies/register-pack.js';");
    const init = server.indexOf('await initSafety(');
    const reg = server.indexOf('await registerPaymentsPack({ registry: safetyRuntime.registry })');
    expect(reg).toBeGreaterThan(init);
    expect(reg).toBeLessThan(server.indexOf('registerApprovalCaseSubscriber('));
  });
});

describe('the existing registry serves PAYMENTS_PACK unchanged (no extension)', () => {
  it('register: 4 new shadow rows (version 1) with a policy.registered audit each; a second boot is a no-op', async () => {
    const store = memoryStore();
    const audit = { record: vi.fn() };
    const reg = new PolicyRegistry({ store, audit });
    await reg.init();
    for (const def of PAYMENTS_POLICIES) await reg.register(def);
    expect([...store.rows.values()].map(p => [p.policyId, p.mode, p.version])).toEqual(PAYMENTS_POLICIES.map(p => [p.policyId, 'shadow', 1]));
    expect(audit.record.mock.calls.map(([e]) => [e.type, e.subject.id, e.summary.mode])).toEqual(PAYMENTS_POLICIES.map(p => ['policy.registered', p.policyId, 'shadow']));
    const before = JSON.stringify([...store.rows.values()]);
    const reg2 = new PolicyRegistry({ store, audit });
    await reg2.init();
    for (const def of PAYMENTS_POLICIES) await reg2.register(def);
    expect(JSON.stringify([...store.rows.values()])).toBe(before);
    expect(audit.record).toHaveBeenCalledTimes(4);
  });
  it('registering never touches the 30 existing rows (one at block) and never resets an existing TS-PAY row\'s mode or version', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    expect(store.rows.size).toBe(30);
    expect([...store.rows.values()].some(p => p.mode === 'block')).toBe(true);
    const existing = JSON.stringify([...store.rows.values()]);
    for (const def of PAYMENTS_POLICIES) await reg.register(def);
    expect(store.rows.size).toBe(34);
    expect(JSON.stringify([...store.rows.keys()].filter(id => !id.startsWith('TS-PAY-')).map(id => store.rows.get(id)))).toBe(JSON.stringify(JSON.parse(existing)));
    const row = structuredClone(store.rows.get('TS-PAY-DECLINE'));
    row.mode = 'escalate'; row.version = 3;
    store.rows.set('TS-PAY-DECLINE', row);
    const reg2 = new PolicyRegistry({ store });
    await reg2.init();
    for (const def of PAYMENTS_POLICIES) await reg2.register(def);
    expect(store.rows.get('TS-PAY-DECLINE')).toMatchObject({ mode: 'escalate', version: 3 });
  });
  it('is never matched at any content checkpoint, so no cascade layer or paid call runs for it', async () => {
    const reg = new PolicyRegistry({ store: memoryStore() });
    await reg.init();
    for (const def of PAYMENTS_POLICIES) await reg.register(def);
    for (const cp of [...AGENT_CHECKPOINTS, ...MARKETPLACE_CHECKPOINTS]) for (const ct of ['text', 'json', 'image', 'document']) {
      expect(reg.match(cp, ct).filter(p => p.policyId.startsWith('TS-PAY-'))).toEqual([]);
    }
    expect(reg.match(PAYMENTS_ACTION_CHECKPOINT, PAYMENTS_CONTENT_TYPE).map(p => p.policyId)).toEqual(PAYMENTS_POLICIES.map(p => p.policyId));
  });
});

describe('registerPaymentsPack (ruling 2): the bootstrap pack path next to initSafety', () => {
  it('30 existing rows -> 35; re-registration is a no-op; a promoted row keeps its mode; no registry -> nothing, a code', async () => {
    const store = memoryStore();
    const audit = { record: vi.fn() };
    const reg = new PolicyRegistry({ store, audit });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    const log = vi.fn();
    expect(await registerPaymentsPack({ registry: reg, log })).toEqual({ registered: 5, total: 35 });
    expect(log).toHaveBeenCalledWith('[payments] PAYMENTS_PACK: 5 policies (5 new, shadow), registry now 35');
    expect(audit.record.mock.calls.filter(([e]) => e.type === 'policy.registered' && e.subject.id.startsWith('TS-PAY-'))).toHaveLength(5);
    expect(store.rows.get('TS-PAY-MODEL')).toMatchObject({ mode: 'shadow', version: 1 });
    const row = structuredClone(store.rows.get('TS-PAY-REVIEW')); row.mode = 'flag'; store.rows.set('TS-PAY-REVIEW', row);
    const reg2 = new PolicyRegistry({ store, audit });
    await reg2.init();
    expect(await registerPaymentsPack({ registry: reg2, log })).toEqual({ registered: 0, total: 35 });
    expect(store.rows.get('TS-PAY-REVIEW').mode).toBe('flag');
    expect(await registerPaymentsPack({ registry: null, log })).toEqual({ registered: 0, reason: 'registry_unavailable' });
  });
  it('P4 upgrade boot: 30 + the four P2 rows (one promoted to flag) -> only TS-PAY-MODEL is added, in shadow; the four rows are untouched', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    for (const def of PAYMENTS_POLICIES) await reg.register(def);
    const promoted = structuredClone(store.rows.get('TS-PAY-3DS')); promoted.mode = 'flag'; promoted.version = 2;
    promoted.versions = [...(promoted.versions || []), { version: 1, mode: 'shadow', at: '2026-12-17T00:00:00.000Z' }];
    store.rows.set('TS-PAY-3DS', promoted);
    expect(store.rows.size).toBe(34);
    const pick = (p) => ({ mode: p.mode, version: p.version, versions: p.versions, packVersion: p.packVersion, layers: p.layers });
    const fourBefore = PAYMENTS_POLICIES.map(p => structuredClone(pick(store.rows.get(p.policyId))));
    const othersBefore = JSON.stringify([...store.rows.keys()].filter(id => !id.startsWith('TS-PAY-')).map(id => store.rows.get(id)));
    const audit = { record: vi.fn() };
    const reg2 = new PolicyRegistry({ store, audit });
    await reg2.init();
    const log = vi.fn();
    expect(await registerPaymentsPack({ registry: reg2, log })).toEqual({ registered: 1, total: 35 });
    expect(log).toHaveBeenCalledWith('[payments] PAYMENTS_PACK: 5 policies (1 new, shadow), registry now 35');
    expect(PAYMENTS_POLICIES.map(p => pick(store.rows.get(p.policyId)))).toEqual(fourBefore);
    expect(store.rows.get('TS-PAY-3DS')).toMatchObject({ mode: 'flag', version: 2 });
    expect(JSON.stringify([...store.rows.keys()].filter(id => !id.startsWith('TS-PAY-')).map(id => store.rows.get(id)))).toBe(othersBefore);
    expect(store.rows.get('TS-PAY-MODEL')).toMatchObject({ mode: 'shadow', version: 1, packVersion: 1 });
    expect(audit.record.mock.calls.map(([e]) => [e.type, e.subject.id])).toEqual([['policy.registered', 'TS-PAY-MODEL']]);
  });
  it('refuses, before writing anything, a pack id outside TS-PAY- (it could otherwise claim another policy) or a duplicate id', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    const foreign = { name: 'payments', detectors: {}, policies: [{ ...PAYMENTS_POLICIES[0], policyId: 'TS-ATO-LOCK' }] };
    await expect(registerPaymentsPack({ registry: reg, pack: foreign, log: () => {} })).rejects.toMatchObject({ code: 'pack_invalid' });
    const dup = { name: 'payments', detectors: {}, policies: [PAYMENTS_POLICIES[0], PAYMENTS_POLICIES[0]] };
    await expect(registerPaymentsPack({ registry: reg, pack: dup, log: () => {} })).rejects.toThrow(/defined twice/);
    expect(store.rows.size).toBe(30);
  });
  it('refuses, before writing anything, a pack entry whose mode is not shadow (a TS-PAY row is only ever created in shadow)', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    const spy = vi.spyOn(reg, 'register');
    for (const mode of ['block', 'escalate', 'flag', 'draft', undefined]) {
      const bad = { name: 'payments', detectors: {}, policies: [PAYMENTS_POLICIES[0], { ...PAYMENTS_POLICIES[1], mode }] };
      await expect(registerPaymentsPack({ registry: reg, pack: bad, log: () => {} })).rejects.toMatchObject({ code: 'pack_invalid' });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(30);
  });
});

describe('payments audit types (plan P2 ruling 11)', () => {
  it('the four payments types are accepted, additive, and their summaries keep the executor keys', () => {
    for (const t of ['payments.action_flagged', 'payments.review_queued', 'payments.action_executed', 'payments.would_have_rollup']) expect(AUDIT_EVENT_TYPES).toContain(t);
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['policy.registered', 'account_security.would_have_rollup']));
    const e = sanitizeAuditEvent({ type: 'payments.action_executed', actor: 'payments-prevention', subject: { kind: 'checkout', id: 'CHK-ABCDEFGH-000001' },
      summary: { policyId: 'TS-PAY-DECLINE', policyVersion: 1, mode: 'block', action: 'decline', outcome: 'executed', band: 'critical', basis: 'deterministic', amountAtRisk: 12.5, carrier: 'merchant', reasonCodes: ['band_critical'] },
      refs: ['PAC-abcdefghijklmnopabcd', 'CHK-ABCDEFGH-000001'] });
    expect(e.summary).toEqual({ policyId: 'TS-PAY-DECLINE', policyVersion: 1, mode: 'block', action: 'decline', outcome: 'executed', band: 'critical', basis: 'deterministic', amountAtRisk: 12.5, carrier: 'merchant', reasonCodes: ['band_critical'] });
    expect(e.refs).toEqual(['PAC-abcdefghijklmnopabcd', 'CHK-ABCDEFGH-000001']);
  });
});
