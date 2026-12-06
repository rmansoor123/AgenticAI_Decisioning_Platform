// backend/agents/core/safety/__tests__/capability-manifest.test.js
import { describe, it, expect } from 'vitest';
import { ManifestRegistry, AGENT_MANIFESTS } from '../containment/capability-manifest.js';
import { tierOf, evaluateDecisionGrounding } from '../containment/action-tiers.js';

function memoryStore() {
  const rows = new Map();
  return { rows, async loadAll() { return [...rows.entries()].map(([agentId, data]) => ({ agentId, ...data })); }, async save(agentId, data) { rows.set(agentId, structuredClone(data)); } };
}

describe('ManifestRegistry', () => {
  it('serves defaults for the six privileged agents, all in shadow', async () => {
    const reg = new ManifestRegistry({ store: memoryStore() });
    await reg.init();
    for (const id of ['SELLER_ONBOARDING', 'PAYOUT_RISK', 'ATO_DETECTION', 'PAYMENT_RISK', 'LISTING_INTELLIGENCE', 'ALERT_TRIAGE']) {
      expect(reg.getAgent(id)).toMatchObject({ agentId: id, privileged: true, mode: 'shadow' });
    }
    expect(reg.getAgent('LISTING_INTELLIGENCE').freeTextInputFields).toEqual(['title', 'description']);
  });

  it('gives unknown agents a permissive, non-privileged shadow manifest', async () => {
    const reg = new ManifestRegistry({ store: memoryStore() });
    await reg.init();
    expect(reg.getAgent('SHIPPING_RISK')).toMatchObject({ privileged: false, mode: 'shadow', allowedTools: '*', allowedActions: '*' });
  });

  it('persists mode changes and discovered-tool approvals as overrides', async () => {
    const store = memoryStore();
    const reg = new ManifestRegistry({ store });
    await reg.init();
    await reg.setMode('PAYOUT_RISK', 'enforce', { actor: 'alice' });
    await reg.approveDiscoveredTool('PAYOUT_RISK', 'mcp_lookup', { actor: 'alice' });
    const fresh = new ManifestRegistry({ store });
    await fresh.init();
    expect(fresh.getAgent('PAYOUT_RISK')).toMatchObject({ mode: 'enforce', approvedDiscoveredTools: ['mcp_lookup'], approvedBy: 'alice' });
    await expect(reg.setMode('PAYOUT_RISK', 'yolo', { actor: 'a' })).rejects.toThrow(/mode/);
    await expect(reg.setMode('PAYOUT_RISK', 'enforce', {})).rejects.toThrow(/actor/);
  });

  it('returns default manifest for prototype pollution attempts', async () => {
    const reg = new ManifestRegistry({ store: memoryStore() });
    await reg.init();
    expect(reg.getAgent('constructor')).toMatchObject({ privileged: false, mode: 'shadow', allowedTools: '*', allowedActions: '*' });
  });

  it('declares every tool the privileged agents register', () => {
    expect(AGENT_MANIFESTS.PAYMENT_RISK.allowedTools).toContain('detect_3ds_bypass');
    expect(AGENT_MANIFESTS.PAYOUT_RISK.allowedTools).toHaveLength(5);
    expect(AGENT_MANIFESTS.SELLER_ONBOARDING.allowedTools).toHaveLength(19);
  });
});

describe('action tiers', () => {
  it('maps actions to tiers, unknown to tier 2', () => {
    expect(tierOf('APPROVE')).toBe(0);
    expect(tierOf('challenge')).toBe(1);
    expect(tierOf('HOLD')).toBe(2);
    expect(tierOf('REJECT')).toBe(3);
    expect(tierOf('SOMETHING_NEW')).toBe(2);
  });

  it('requires trusted or internal evidence for tiers 0, 2 and 3', () => {
    expect(evaluateDecisionGrounding({ action: 'APPROVE', evidenceTrust: ['UNTRUSTED'] })).toMatchObject({ violation: true, downgradeTo: 'REVIEW' });
    expect(evaluateDecisionGrounding({ action: 'APPROVE', evidenceTrust: ['UNTRUSTED', 'INTERNAL'] })).toMatchObject({ violation: false });
    expect(evaluateDecisionGrounding({ action: 'FLAG', evidenceTrust: [] })).toMatchObject({ violation: false });
    expect(evaluateDecisionGrounding({ action: 'BLOCK', evidenceTrust: [] })).toMatchObject({ violation: true, downgradeTo: 'REVIEW' });
  });

  it('requires human approval for grounded tier-3 decisions', () => {
    expect(evaluateDecisionGrounding({ action: 'REJECT', evidenceTrust: ['INTERNAL'] })).toMatchObject({ violation: false, requiresHumanApproval: true });
  });
});
