import { describe, it, expect, vi } from 'vitest';
import { evaluateDecisionGrounding } from '../containment/action-tiers.js';
import { Gatekeeper } from '../containment/gatekeeper.js';
import { AgentSafetyHooks } from '../agent-hooks.js';
import { attachTrust } from '../containment/trust-labels.js';
import { ContainmentEventStore } from '../containment/containment-event-store.js';

const ABSTAIN = { status: 'ok', abstain: true, samples: 5, normalizedEntropy: 0.7, threshold: 0.5, method: 'nli', majorityAction: 'BLOCK', agreesWithDecision: true, clusters: [{ action: 'BLOCK', size: 2, statement: 's' }], costUsd: 0.0003 };
const CALM = { ...ABSTAIN, abstain: false, normalizedEntropy: 0 };

describe('evaluateDecisionGrounding with semantic entropy (c1)', () => {
  it('an abstaining grounded tier-3 decision is high_semantic_entropy -> REVIEW, still needing a human', () => {
    expect(evaluateDecisionGrounding({ action: 'BLOCK', evidenceTrust: ['INTERNAL'], uncertainty: ABSTAIN }))
      .toEqual({ tier: 3, grounded: true, violation: true, reason: 'high_semantic_entropy', downgradeTo: 'REVIEW', requiresHumanApproval: true });
    expect(evaluateDecisionGrounding({ action: 'BLOCK', evidenceTrust: ['INTERNAL'], uncertainty: CALM })).toMatchObject({ violation: false, requiresHumanApproval: true });
    expect(evaluateDecisionGrounding({ action: 'BLOCK', evidenceTrust: [], uncertainty: ABSTAIN })).toMatchObject({ reason: 'ungrounded_decision' });
    expect(evaluateDecisionGrounding({ action: 'HOLD', evidenceTrust: ['INTERNAL'], uncertainty: ABSTAIN })).toMatchObject({ violation: false });
  });
});

function gatekeeper(mode) {
  const events = { record: vi.fn(async (e) => e) };
  const manifests = { getAgent: () => ({ agentId: 'A', mode, allowedActions: '*', privileged: false }) };
  return { gk: new Gatekeeper({ manifests, controls: { isKillSwitchOn: () => false }, events }), events };
}

describe('Gatekeeper and semantic entropy (c1)', () => {
  it('shadow: an abstaining tier-3 decision is recorded, never enforced (day-one behaviour unchanged)', async () => {
    const { gk, events } = gatekeeper('shadow');
    const d = await gk.authorizeDecision({ agentId: 'A', action: 'BLOCK', evidenceTrust: ['INTERNAL'], uncertainty: ABSTAIN });
    expect(d).toMatchObject({ allowed: true, violation: true, enforced: false, enforcedAction: null, requiresHumanApproval: false, reason: 'high_semantic_entropy' });
    expect(events.record.mock.calls[0][0]).toMatchObject({ type: 'decision', reason: 'high_semantic_entropy', detail: { uncertainty: { abstain: true, normalizedEntropy: 0.7 } } });
  });

  it('enforce: the action becomes REVIEW with human approval, as for every enforced tier-3 decision', async () => {
    const { gk } = gatekeeper('enforce');
    expect(await gk.authorizeDecision({ agentId: 'A', action: 'BLOCK', evidenceTrust: ['INTERNAL'], uncertainty: ABSTAIN }))
      .toMatchObject({ enforced: true, enforcedAction: 'REVIEW', requiresHumanApproval: true, reason: 'high_semantic_entropy' });
    expect(await gk.authorizeDecision({ agentId: 'A', action: 'BLOCK', evidenceTrust: ['INTERNAL'], uncertainty: CALM }))
      .toMatchObject({ enforcedAction: 'REVIEW', requiresHumanApproval: true, violation: false });
  });

  it('recordDecisionUncertainty writes a decision_uncertainty event, violation = abstained', async () => {
    const { gk, events } = gatekeeper('shadow');
    await gk.recordDecisionUncertainty({ agentId: 'A', action: 'reject', uncertainty: CALM });
    await gk.recordDecisionUncertainty({ agentId: 'A', action: 'reject', uncertainty: ABSTAIN });
    expect(events.record.mock.calls.map(c => [c[0].type, c[0].violation, c[0].enforced, c[0].reason, c[0].detail.action]))
      .toEqual([['decision_uncertainty', false, false, null, 'REJECT'], ['decision_uncertainty', true, false, 'high_semantic_entropy', 'REJECT']]);
    expect(await gk.recordDecisionUncertainty({ agentId: 'A', action: 'BLOCK', uncertainty: null })).toBe(null);
  });
});

const allow = { action: 'allow', verdictId: 'SV-1', policyResults: [], triggeredPolicyId: null, quarantined: false };
const thought = (action) => ({
  actions: [{ action: { type: 'check_velocity' }, result: attachTrust({ success: true, data: { txCount24h: 42 } }, { level: 'INTERNAL', source: 'test' }) }],
  result: { decision: action, reasoning: 'Velocity is 42 per day.' }
});
function hooks(mode, estimate) {
  const gatekeeper = { modeFor: () => mode, authorizeDecision: vi.fn(async () => ({ enforcedAction: null, reason: null, requiresHumanApproval: false })), recordDecisionUncertainty: vi.fn(async () => {}) };
  const entropy = { estimate: vi.fn(estimate) };
  const h = new AgentSafetyHooks({ engine: { check: vi.fn(async () => allow) }, gatekeeper, manifests: { getAgent: () => ({ privileged: false }) }, reader: null, refStore: null, entropy });
  return { h, gatekeeper, entropy };
}

describe('checkFinalDecision and semantic entropy (c1)', () => {
  it('runs only for tier-3 decisions', async () => {
    const { h, entropy } = hooks('shadow', async () => CALM);
    for (const a of ['HOLD', 'REVIEW', 'APPROVE']) await h.checkFinalDecision({ agentId: 'A', thought: thought(a) });
    expect(entropy.estimate).not.toHaveBeenCalled();
  });

  it('shadow: the decision does not wait; the result is recorded afterwards', async () => {
    let release;
    const { h, gatekeeper, entropy } = hooks('shadow', () => new Promise(r => { release = r; }));
    const out = await h.checkFinalDecision({ agentId: 'A', thought: thought('BLOCK') });
    expect(out.uncertainty).toBe(null);
    expect(gatekeeper.authorizeDecision.mock.calls[0][0].uncertainty).toBe(null);
    expect(entropy.estimate.mock.calls[0][0]).toMatchObject({ agentId: 'A', action: 'BLOCK', evidence: [expect.objectContaining({ id: 'E1', trust: 'INTERNAL' })] });
    release(ABSTAIN);
    await new Promise(r => setTimeout(r, 0));
    expect(gatekeeper.recordDecisionUncertainty).toHaveBeenCalledWith({ agentId: 'A', action: 'BLOCK', uncertainty: ABSTAIN });
  });

  it('enforce: the decision waits and the gatekeeper gets the estimate', async () => {
    const { h, gatekeeper } = hooks('enforce', async () => ABSTAIN);
    const out = await h.checkFinalDecision({ agentId: 'A', thought: thought('SUSPEND') });
    expect(out.uncertainty).toEqual(ABSTAIN);
    expect(gatekeeper.authorizeDecision.mock.calls[0][0].uncertainty).toEqual(ABSTAIN);
    expect(gatekeeper.recordDecisionUncertainty).not.toHaveBeenCalled();
  });

  it('a throwing estimator never breaks the decision', async () => {
    const { h } = hooks('enforce', async () => { throw new Error('boom'); });
    const out = await h.checkFinalDecision({ agentId: 'A', thought: thought('BLOCK') });
    expect(out.uncertainty).toMatchObject({ status: 'error', abstain: false });
  });
});

describe('semantic-entropy statements are PII-redacted before they are stored or broadcast (c1, ruling Q5)', () => {
  const PII = { ...ABSTAIN, clusters: [
    { action: 'BLOCK', size: 3, statement: 'The case should be BLOCK because jane.doe@example.com shares a device with phone +1 (415) 555-0123.' },
    { action: 'REVIEW', size: 2, statement: 'The case should be REVIEW because SSN 123-45-6789 and 415-555-0199 appear on the payout.' }
  ] };

  it('redacts emails, phone numbers and other PII in the recorded event, the safety:containment broadcast and /containment/recent', async () => {
    const inserted = [];
    const published = [];
    const events = new ContainmentEventStore({ getDb: () => ({ insert: async (t, k, id, row) => { inserted.push(row); } }), eventBus: { publish: (ch, e) => published.push([ch, e]) } });
    const manifests = { getAgent: () => ({ agentId: 'A', mode: 'shadow', allowedActions: '*', privileged: false }) };
    const gk = new Gatekeeper({ manifests, controls: { isKillSwitchOn: () => false }, events });
    await gk.recordDecisionUncertainty({ agentId: 'A', action: 'BLOCK', uncertainty: PII });
    await gk.authorizeDecision({ agentId: 'A', action: 'BLOCK', evidenceTrust: ['INTERNAL'], uncertainty: PII });

    // The decision event is in the containment ring; the decision_uncertainty event in its own ring (review M1).
    const recent = [...events.getRecent(10), ...events.getRecent(10, { type: 'decision_uncertainty' })];
    expect(recent.map(e => e.type)).toEqual(['decision', 'decision_uncertainty']);
    for (const serialized of [JSON.stringify(inserted), JSON.stringify(published), JSON.stringify(recent)]) {
      expect(serialized).not.toContain('jane.doe@example.com');
      expect(serialized).not.toContain('555-0123');
      expect(serialized).not.toContain('415-555-0199');
      expect(serialized).not.toContain('123-45-6789');
    }
    expect(published.every(([ch]) => ch === 'safety:containment')).toBe(true);
    const statements = recent.flatMap(e => (e.detail.clusters || e.detail.uncertainty.clusters).map(c => c.statement));
    expect(statements[0]).toBe('The case should be BLOCK because [REDACTED-EMAIL] shares a device with phone [REDACTED-PHONE].');
    expect(statements[1]).toBe('The case should be REVIEW because SSN [REDACTED-SSN] and [REDACTED-PHONE] appear on the payout.');
  });
});

describe('day-one behaviour with a slow estimator (c1, shadow containment)', () => {
  function realHooks(entropy) {
    const events = { record: vi.fn(async (e) => e) };
    const manifests = { getAgent: () => ({ agentId: 'A', mode: 'shadow', allowedActions: '*', privileged: false }) };
    const gatekeeper = new Gatekeeper({ manifests, controls: { isKillSwitchOn: () => false }, events });
    vi.spyOn(gatekeeper, 'recordDecisionUncertainty');
    const eventBus = { publish: vi.fn() };
    const h = new AgentSafetyHooks({ engine: { check: vi.fn(async () => allow) }, gatekeeper, manifests, reader: null, refStore: null, eventBus, entropy });
    return { h, gatekeeper, eventBus };
  }
  const strip = ({ originalAction, enforcedAction, reason, requiresHumanApproval, decision }) => ({ originalAction, enforcedAction, reason, requiresHumanApproval, decision });

  it('returns without waiting on a 5 s estimate, with exactly the action and approval of a run without the estimator', async () => {
    let timer;
    const slow = { estimate: vi.fn(() => new Promise(r => { timer = setTimeout(() => r(ABSTAIN), 5000); })) };
    const baseline = await realHooks(null).h.checkFinalDecision({ agentId: 'A', thought: thought('BLOCK') });
    const { h, gatekeeper, eventBus } = realHooks(slow);
    const started = performance.now();
    const out = await h.checkFinalDecision({ agentId: 'A', thought: thought('BLOCK') });
    const elapsed = performance.now() - started;
    clearTimeout(timer);
    expect(slow.estimate).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeLessThan(200);
    expect(strip(out)).toEqual(strip(baseline));
    expect(out).toMatchObject({ enforcedAction: null, requiresHumanApproval: false, uncertainty: null });
    expect(eventBus.publish).not.toHaveBeenCalled();
    expect(gatekeeper.recordDecisionUncertainty).not.toHaveBeenCalled();     // still pending when the decision returned
  });
});
