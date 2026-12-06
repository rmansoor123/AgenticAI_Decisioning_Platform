// backend/agents/core/safety/containment/gatekeeper.js
/**
 * Gatekeeper — the single reference monitor for tool calls, final decisions,
 * outbound requests and memory writes. In shadow mode it records would-be
 * denials; in enforce mode it denies. The kill switch forces shadow.
 */
import { getToolManifest, GLOBAL_EGRESS_ALLOWLIST, hostAllowed } from './tool-manifests.js';
import { evaluateDecisionGrounding, tierOf, SAFE_ACTIONS } from './action-tiers.js';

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

  async authorizeDecision({ agentId, action, evidenceTrust = [] }) {
    const agent = this.manifests.getAgent(agentId);
    const upper = String(action || '').toUpperCase();
    const grounding = evaluateDecisionGrounding({ action: upper, evidenceTrust });
    let reason = null;
    if (!SAFE_ACTIONS.includes(upper) && agent.allowedActions !== '*' && !agent.allowedActions.includes(upper)) reason = 'action_not_allowed';
    else if (grounding.violation) reason = grounding.reason;

    const outcome = await this._outcome('decision', agentId, reason, { action: upper, tier: grounding.tier, evidenceTrust });
    const enforcing = outcome.mode === 'enforce';
    const requiresHumanApproval = enforcing && !outcome.violation && grounding.requiresHumanApproval;
    const enforcedAction = outcome.enforced || requiresHumanApproval ? 'REVIEW' : null;
    return { ...outcome, tier: tierOf(upper), enforcedAction, requiresHumanApproval };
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
