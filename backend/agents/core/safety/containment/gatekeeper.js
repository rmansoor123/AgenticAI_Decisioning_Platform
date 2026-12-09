// backend/agents/core/safety/containment/gatekeeper.js
/**
 * Gatekeeper — the single reference monitor for tool calls, final decisions,
 * outbound requests and memory writes. In shadow mode it records would-be
 * denials; in enforce mode it denies. The kill switch forces shadow.
 */
import { getToolManifest, GLOBAL_EGRESS_ALLOWLIST, hostAllowed } from './tool-manifests.js';
import { evaluateDecisionGrounding, tierOf, SAFE_ACTIONS } from './action-tiers.js';
import { redactPII } from '../layers/rules-layer.js';

/** The fields of a semantic-entropy result worth persisting (no sample text beyond one statement per cluster).
 *  Cluster statements (and any error reason) are model text written from case evidence, so they are PII-redacted
 *  (SSN, card, IBAN, email, phone) before they reach containment_events, the safety:containment broadcast and
 *  GET /containment/recent (phase c1, ruling Q5). */
export function summarizeUncertainty(u) {
  const clean = (text, max) => redactPII(String(text || ''), { contact: true }).slice(0, max);
  return { status: u.status, abstain: u.abstain === true, samples: u.samples, normalizedEntropy: u.normalizedEntropy, threshold: u.threshold ?? null,
    method: u.method, majorityAction: u.majorityAction, agreesWithDecision: u.agreesWithDecision,
    clusters: (u.clusters || []).map(c => ({ action: c.action, size: c.size, statement: clean(c.statement, 200) })),
    costUsd: u.costUsd ?? 0, ...(u.reason ? { reason: clean(u.reason, 200) } : {}) };
}

export class Gatekeeper {
  constructor({ manifests, controls, events }) {
    this.manifests = manifests;
    this.controls = controls;
    this.events = events;
  }

  modeFor(agentId) {
    if (this.controls.isKillSwitchOn()) return 'shadow';
    return this.manifests.getAgent(agentId).mode;
  }

  isPrivileged(agentId) {
    return this.manifests.getAgent(agentId).privileged === true;
  }

  async _outcome(type, agentId, reason, detail) {
    const mode = this.modeFor(agentId);
    const violation = Boolean(reason);
    const enforced = violation && mode === 'enforce';
    if (violation) await this.events.record({ type, agentId, mode, violation, enforced, reason, detail });
    return { allowed: !enforced, violation, enforced, reason: reason || null, mode };
  }

  async authorizeTool({ agentId, toolName, discovered = false, usesQuarantinedData = false }) {
    const agent = this.manifests.getAgent(agentId);
    const tool = getToolManifest(toolName);
    let reason = null;
    if (discovered && !(agent.approvedDiscoveredTools || []).includes(toolName)) reason = 'discovered_tool_unapproved';
    else if (agent.allowedTools !== '*' && !agent.allowedTools.includes(toolName)) reason = 'tool_not_allowed';
    else if (tool.riskTier > agent.maxTier) reason = 'tier_exceeded';
    else if (tool.sideEffect === 'external' && usesQuarantinedData && !tool.allowUntrustedEgress) reason = 'untrusted_egress';
    return this._outcome('tool', agentId, reason, { toolName, discovered, usesQuarantinedData, riskTier: tool.riskTier, sideEffect: tool.sideEffect });
  }

  async authorizeDecision({ agentId, action, evidenceTrust = [], uncertainty = null }) {
    const agent = this.manifests.getAgent(agentId);
    const upper = String(action || '').toUpperCase();
    const grounding = evaluateDecisionGrounding({ action: upper, evidenceTrust, uncertainty });
    let reason = null;
    if (!SAFE_ACTIONS.includes(upper) && agent.allowedActions !== '*' && !agent.allowedActions.includes(upper)) reason = 'action_not_allowed';
    else if (grounding.violation) reason = grounding.reason;

    const outcome = await this._outcome('decision', agentId, reason, { action: upper, tier: grounding.tier, evidenceTrust,
      ...(uncertainty ? { uncertainty: summarizeUncertainty(uncertainty) } : {}) });
    const enforcing = outcome.mode === 'enforce';
    // An abstaining tier-3 decision is a violation that still needs a human (it becomes REVIEW either way).
    const requiresHumanApproval = enforcing && grounding.requiresHumanApproval && (!outcome.violation || reason === 'high_semantic_entropy');
    const enforcedAction = outcome.enforced || requiresHumanApproval ? 'REVIEW' : null;
    return { ...outcome, tier: tierOf(upper), enforcedAction, requiresHumanApproval };
  }

  /** Records a semantic-entropy result for a tier-3 decision (phase c1) as a 'decision_uncertainty' event:
   *  violation = abstained. Used for the shadow path, where the estimate finishes after the decision. Never enforces. */
  async recordDecisionUncertainty({ agentId, action, uncertainty }) {
    if (!uncertainty) return null;
    return this.events.record({ type: 'decision_uncertainty', agentId, mode: this.modeFor(agentId), violation: uncertainty.abstain === true, enforced: false,
      reason: uncertainty.abstain === true ? 'high_semantic_entropy' : null, detail: { action: String(action || '').toUpperCase(), ...summarizeUncertainty(uncertainty) } });
  }

  async authorizeEgress({ agentId, toolName, host }) {
    const tool = getToolManifest(toolName);
    const allowlist = tool.egressDomains || GLOBAL_EGRESS_ALLOWLIST;
    const reason = hostAllowed(host, allowlist) ? null : 'egress_host_not_allowed';
    return this._outcome('egress', agentId, reason, { toolName, host });
  }

  async authorizeMemoryWrite({ agentId, kind, trust, instructionLike }) {
    const reason = trust === 'UNTRUSTED' && instructionLike ? 'untrusted_instruction_persistence' : null;
    return this._outcome('memory', agentId, reason, { kind, trust });
  }

  async recordQuarantine({ agentId, paths, applied, extractors }) {
    return this.events.record({ type: 'quarantine', agentId, mode: this.modeFor(agentId), violation: false, enforced: applied, reason: null, detail: { paths, applied, extractors } });
  }
}
