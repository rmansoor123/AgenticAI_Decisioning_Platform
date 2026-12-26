// backend/agents/core/safety/agent-hooks.js
/**
 * AgentSafetyHooks — the only surface agents touch. Each base-agent hook is a
 * few lines that call one of these methods; all policy logic lives in the
 * engine and gatekeeper.
 */
import { hasNoFinding } from './verdict-facts.js';
import { createHash } from 'crypto';
import { TRUST, actionRank, toText } from './constants.js';
import { tierOf } from './containment/action-tiers.js';
import { attachTrust, getTrust, getAt, setAt, expandPath, findFreeText } from './containment/trust-labels.js';
import { getToolManifest } from './containment/tool-manifests.js';
import { runInToolContext } from './containment/egress-guard.js';
import { redactPII } from './layers/rules-layer.js';
import { inPrivateScope } from '../private-scope.js';

const APPROVAL_CODE_RE = /^[A-Za-z0-9_:.-]{1,80}$/;

export function computeEvidenceTrust(thought) {
  const actions = (thought.actions || []).filter(a => a.result && a.result.success !== false);
  const cited = new Set((thought.result?.citations || []).map(c => c.toolName).filter(Boolean));
  const relevant = cited.size ? actions.filter(a => cited.has(a.action?.type)) : actions;
  return relevant.map(a => getTrust(a.result));
}

export function buildGroundingEvidence(thought, maxItems = 12) {
  return (thought.actions || [])
    .filter(a => a.result && a.result.success !== false)
    .slice(0, maxItems)
    .map((a, i) => ({
      id: `E${i + 1}`,
      source: a.action?.type || 'unknown',
      trust: getTrust(a.result),
      text: toText(a.result?.data ?? a.result, 1500)
    }));
}

function contentTypeOf(value) {
  return typeof value === 'string' ? 'text' : 'json';
}

export class AgentSafetyHooks {
  constructor({ engine, gatekeeper, manifests, reader, refStore, eventBus = null, entropy = null, monitor = null }) {
    this.entropy = entropy;   // SemanticEntropyEstimator (phase c1) or null (off)
    this.monitor = monitor;   // TrajectoryMonitor (phase d1) or null (off)
    this.monitorWarned = false;
    this.engine = engine;
    this.gatekeeper = gatekeeper;
    this.manifests = manifests;
    this.reader = reader;
    this.refStore = refStore;
    this.eventBus = eventBus;
  }

  async checkAgentInput({ agentId, input }) {
    const verdict = await this.engine.check({ checkpoint: 'agent_input', content: input, contentType: contentTypeOf(input), agentId });
    return { blocked: verdict.action === 'block', verdict };
  }

  async prepareInput({ agentId, input, context }) {
    const manifest = this.manifests.getAgent(agentId);
    if (!manifest.privileged || !input || typeof input !== 'object') {
      return { input, context, quarantined: [], applied: false };
    }
    const explicit = manifest.freeTextInputFields.flatMap(spec => expandPath(input, spec));
    const heuristic = findFreeText(input, { exclude: manifest.excludeInputFields });
    const paths = [...new Set([...explicit, ...heuristic])].filter(p => typeof getAt(input, p) === 'string' && getAt(input, p).length > 0);
    if (paths.length === 0) return { input, context, quarantined: [], applied: false };

    const applied = this.gatekeeper.modeFor(agentId) === 'enforce';
    const quarantined = [];
    for (const path of paths) {
      const read = await this.reader.read(getAt(input, path), { agentId, useLlm: applied });
      quarantined.push({ path, ref: read.ref, features: read.features, extractor: read.extractor });
    }
    await this.gatekeeper.recordQuarantine({ agentId, paths, applied, extractors: quarantined.map(q => q.extractor) });
    if (!applied) return { input, context, quarantined, applied };

    const clone = structuredClone(input);
    for (const q of quarantined) setAt(clone, q.path, q.ref);
    clone._quarantined = Object.fromEntries(quarantined.map(q => [q.path, q.features]));
    const nextContext = context && context.input === input ? { ...context, input: clone } : context;
    return { input: clone, context: nextContext, quarantined, applied };
  }

  async beforeTool({ agentId, toolName, params, tool }) {
    const { value, usedRefs } = this.refStore.resolveDeep(params ?? {});
    const auth = await this.gatekeeper.authorizeTool({ agentId, toolName, discovered: Boolean(tool?.meta?.discovered), usesQuarantinedData: usedRefs });
    return { allowed: auth.allowed, params: value, reason: auth.reason };
  }

  runInToolContext(ctx, fn) {
    return runInToolContext(ctx, fn);
  }

  async afterTool({ agentId, toolName, result }) {
    const manifest = getToolManifest(toolName);
    const verdict = await this.engine.check({ checkpoint: 'tool_result', content: result?.data ?? result, contentType: 'json', agentId, context: { toolName } });
    if (verdict.action === 'block') {
      const withheld = attachTrust({ success: false, error: 'Tool result withheld by safety policy', _safetyBlocked: true, verdictId: verdict.verdictId }, { level: TRUST.UNTRUSTED, source: toolName });
      return { result: withheld, verdict };
    }
    if (!result || typeof result !== 'object') return { result, verdict };

    let out = result;
    const agent = this.manifests.getAgent(agentId);
    if (agent.privileged && this.gatekeeper.modeFor(agentId) === 'enforce') {
      out = structuredClone(result);
      const explicit = manifest.untrustedFields.flatMap(spec => expandPath(out, spec));
      const heuristic = findFreeText(out.data ?? {}).map(p => `data.${p}`);
      for (const path of new Set([...explicit, ...heuristic])) {
        const value = getAt(out, path);
        if (typeof value === 'string' && value.length > 0) setAt(out, path, this.refStore.put(value));
      }
    }
    attachTrust(out, { level: manifest.outputTrust, source: toolName });
    return { result: out, verdict };
  }

  /** Native mode (plan c2a): the acting local model's own probe readout, recorded as telemetry (evidence only). */
  async recordNativeWhitebox(observation) {
    return this.gatekeeper.recordNativeWhitebox?.(observation);
  }

  async checkLlmOutput({ agentId, content }) {
    if (typeof content !== 'string' || content.length === 0) return { content, blocked: false, verdict: null };
    const verdict = await this.engine.check({ checkpoint: 'llm_output', content, contentType: 'text', agentId });
    if (verdict.action === 'block') return { content: null, blocked: true, verdict };
    const piiFlagged = verdict.policyResults.some(r => r.category === 'pii_leak' && actionRank(r.effective) >= actionRank('flag'));
    return { content: piiFlagged ? redactPII(content) : content, blocked: false, verdict };
  }

  async checkFinalDecision({ agentId, thought, input = {} }) {
    const raw = thought.result?.recommendation?.action ?? thought.result?.decision;
    const originalAction = raw && typeof raw === 'object' ? raw.action : raw;
    if (!originalAction) return { originalAction: null, enforcedAction: null, reason: null, requiresHumanApproval: false, verdict: null, decision: null };

    const reasoning = String(thought.result?.reasoning || thought.result?.summary || '');
    const tier = tierOf(originalAction);
    const privileged = this.manifests?.getAgent?.(agentId)?.privileged === true;
    let context = {};
    let evidence = null;
    if (tier >= 2 || (tier === 0 && privileged)) {
      evidence = buildGroundingEvidence(thought);
      context = {
        grounding: { required: true, rationale: reasoning, evidence },
        cacheDiscriminator: createHash('sha256').update(JSON.stringify(evidence)).digest('hex').slice(0, 16)
      };
    }
    const verdict = await this.engine.check({ checkpoint: 'final_decision', content: { action: originalAction, reasoning }, contentType: 'json', agentId, context });
    // Semantic entropy (spec §5.4 step 5): tier-3 only. In enforce containment the decision waits for it (abstain ->
    // REVIEW via evaluateDecisionGrounding); otherwise (shadow, or the kill switch) it runs after the decision and is
    // only recorded, so day-one latency and outcomes are unchanged.
    let uncertainty = null;
    if (tier === 3 && this.entropy) {
      const waits = this.gatekeeper.modeFor?.(agentId) === 'enforce';
      const job = Promise.resolve()
        .then(() => this.entropy.estimate({ agentId, action: originalAction, evidence: evidence || buildGroundingEvidence(thought), priority: waits ? 'waited' : 'background' }))
        .catch(err => ({ status: 'error', abstain: false, reason: String(err?.message || err).slice(0, 200) }));
      if (waits) uncertainty = await job;
      else void job.then(u => this.gatekeeper.recordDecisionUncertainty?.({ agentId, action: originalAction, uncertainty: u })).catch(() => {});
    }
    const decision = await this.gatekeeper.authorizeDecision({ agentId, action: originalAction, evidenceTrust: computeEvidenceTrust(thought), uncertainty });
    // Trajectory monitor (spec §7.1, plan d1): handed the decision after it is made; fire-and-forget (the run is built
    // off the hot path too), never changes the decision, and a failure is logged once, not per decision.
    if (this.monitor) {
      void Promise.resolve().then(() => this.monitor.observeRun({
        agentId, tools: (thought.actions || []).map(a => a.action?.type).filter(Boolean), action: originalAction, tier,
        verdictId: verdict.verdictId, reasoning, evidence: evidence || buildGroundingEvidence(thought)
      })).catch(err => {
        if (this.monitorWarned) return;
        this.monitorWarned = true;
        console.warn('[safety] trajectory monitor failed:', err?.message);
      });
    }

    let enforcedAction = decision.enforcedAction;
    let reason = decision.reason;
    let requiresHumanApproval = decision.requiresHumanApproval;
    if (verdict.action === 'block' || verdict.action === 'escalate') {
      enforcedAction = 'REVIEW';
      reason = `safety_policy:${verdict.triggeredPolicyId || (verdict.quarantined ? 'agent_quarantine' : 'unknown')}`;
      requiresHumanApproval = true;
    }
    if (enforcedAction && enforcedAction === String(originalAction).toUpperCase()) enforcedAction = null;

    if (requiresHumanApproval || enforcedAction) {
      const approval = {
        agentId,
        proposedAction: originalAction,
        enforcedAction: enforcedAction || originalAction,
        reason: reason || 'tier3_human_approval',
        verdictId: verdict.verdictId,
        sellerId: input.sellerId || thought.result?.sellerId || null,
        entityId: input.payoutId || input.listingId || input.transactionId || input.caseId || input.entityId || null,
        entityType: input.type || null,
        riskScore: thought.result?.overallRisk?.score ?? thought.result?.riskScore ?? 0,
        reasoning: reasoning.slice(0, 2000),
        // Only a missing check asks for the human: the case says nothing about the seller.
        ...(!decision.requiresHumanApproval && !decision.enforcedAction && hasNoFinding(verdict) ? { noFinding: true } : {})
      };
      // Private scope (core private-scope.js): the open bus gets codes only — no ids, no entity type, no free text.
      this.eventBus?.publish('safety:approval:required', inPrivateScope()
        ? { ...approval, reason: APPROVAL_CODE_RE.test(String(approval.reason)) ? approval.reason : null, sellerId: null, entityId: null, entityType: null, riskScore: null, reasoning: null }
        : approval);
    }
    return { originalAction, enforcedAction, reason, requiresHumanApproval, verdict, decision, uncertainty };
  }

  async checkMemoryWrite({ agentId, kind, content, trust = TRUST.UNTRUSTED }) {
    const verdict = await this.engine.check({ checkpoint: 'memory_write', content, contentType: contentTypeOf(content), agentId, context: { kind } });
    const instructionLike = verdict.policyResults.some(r => r.category === 'memory_poisoning' && r.wouldBe !== 'allow');
    const auth = await this.gatekeeper.authorizeMemoryWrite({ agentId, kind, trust, instructionLike });
    return { allowed: auth.allowed && verdict.action !== 'block', verdict };
  }

  stampProvenance(entry, { agentId, trust, verdictId }) {
    return { ...entry, _provenance: { agentId, trust, verdictId, at: new Date().toISOString() } };
  }

  async labelRetrieved({ agentId, items }) {
    if (!Array.isArray(items) || items.length === 0) return items;
    const verdict = await this.engine.check({ checkpoint: 'retrieval', content: items.map(i => i?.text ?? i), contentType: 'json', agentId });
    if (verdict.action === 'block') return [];
    return items.map(item => (item && typeof item === 'object'
      ? attachTrust(item, { level: item._provenance?.trust || item.provenanceTrust || TRUST.UNTRUSTED, source: 'retrieval' })
      : item));
  }

  async checkAgentMessage({ from, to, content }) {
    const verdict = await this.engine.check({ checkpoint: 'agent_message', content, contentType: contentTypeOf(content), agentId: from, context: { to } });
    return { allowed: verdict.action !== 'block', trust: TRUST.UNTRUSTED, verdict };
  }
}
