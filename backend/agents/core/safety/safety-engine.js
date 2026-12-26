// backend/agents/core/safety/safety-engine.js
/**
 * Safety Engine — single entry point: check() → Verdict.
 * Mode caps enforcement; kill switch forces shadow; fail-closed policies
 * escalate when a required layer is degraded; quarantined agents have every
 * final decision escalated. persist: true stores even an allowed, complete
 * verdict, for callers that keep the verdictId and fetch it later (messages).
 */
import { uncalibratedLayer } from './verdict-facts.js';
import { randomUUID, createHash } from 'crypto';
import { redactPII } from './layers/rules-layer.js';
import { DEFAULT_BUDGETS_MS, SCAN_CHECKPOINTS, SEVERITY_RANK, actionRank, capByMode, mostSevere, scoreToAction, toText } from './constants.js';

/** Evidence is persisted and shown in the UI: redact PII in quoted spans and judge rationales. */
function redactEvidence(e) {
  if (!e || typeof e !== 'object') return e;
  const out = { ...e };
  if (typeof out.span === 'string') out.span = redactPII(out.span);
  if (typeof out.rationale === 'string') out.rationale = redactPII(out.rationale);
  return out;
}

const EMPTY_RESULT = { perPolicy: {}, layers: [], degraded: [], partial: false, cacheHit: false, costUsd: 0, continuation: null };

export class SafetyEngine {
  constructor({ registry, cascade, controls, verdictStore, budgets = DEFAULT_BUDGETS_MS, enabled = true, clock = () => Date.now() }) {
    this.registry = registry;
    this.cascade = cascade;
    this.controls = controls;
    this.verdictStore = verdictStore;
    this.budgets = budgets;
    this.enabled = enabled;
    this.clock = clock;
  }

  async check({ checkpoint, content, contentType = 'text', agentId = null, context = {}, dryRun = false, policyIds = null, forceAllLayers = false, budgetMs = null, persist = false }) {
    const started = this.clock();
    let base = { checkpoint, contentType, agentId, dryRun };
    try {
      const text = toText(content);
      base = {
        verdictId: `SV-${randomUUID().slice(0, 12).toUpperCase()}`,
        checkpoint,
        contentType,
        agentId,
        contentHash: createHash('sha256').update(text).digest('hex').slice(0, 16),
        contentPreview: redactPII(text.slice(0, 400)).slice(0, 200),
        createdAt: new Date(started).toISOString(),
        dryRun
      };

      if (!this.enabled) {
        return { ...base, ...this.resolve(base, [], EMPTY_RESULT, { killSwitch: false, latencyMs: 0 }), disabled: true };
      }

      await this.controls.refreshIfStale();
      await this.registry.refreshIfStale?.();
      const killSwitch = this.controls.isKillSwitchOn();
      const selected = dryRun && Array.isArray(policyIds);
      const policies = selected
        ? policyIds.map(id => this.registry.get(id)).filter(Boolean)
        : this.registry.match(checkpoint, contentType);
      const budget = dryRun && Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : (this.budgets[checkpoint] ?? 2000);
      const cascadeResult = policies.length
        ? await this.cascade.run({ checkpoint, contentType, content, context, policies, budgetMs: budget, forceAllLayers: dryRun && forceAllLayers === true, deferExpensive: !SCAN_CHECKPOINTS.includes(checkpoint) })
        : EMPTY_RESULT;

      const verdict = this.resolve(base, policies, cascadeResult, { killSwitch, latencyMs: this.clock() - started });
      if (cascadeResult.continuation) {
        if (dryRun) {
          cascadeResult.continuation.catch(() => {});
        } else {
          cascadeResult.continuation
            .then(final => this.verdictStore.recordLate(verdict, this.resolve(base, policies, final, { killSwitch, latencyMs: this.clock() - started, late: true })))
            .catch(err => console.warn('[safety] late verdict failed:', err.message));
        }
      }
      if (dryRun) return verdict;

      await this.verdictStore.record(verdict, { persist: persist === true });
      return verdict;
    } catch (err) {
      console.error('[safety] engine failure:', err);
      return {
        ...base,
        action: 'allow',
        wouldBeAction: 'allow',
        triggeredPolicyId: null,
        policyResults: [],
        layers: [],
        degraded: ['safety_engine'],
        partial: false,
        cacheHit: false,
        quarantined: false,
        killSwitch: false,
        costUsd: 0,
        latencyMs: this.clock() - started,
        late: false,
        error: err.message
      };
    }
  }

  resolve(base, policies, result, { killSwitch, latencyMs, late = false }) {
    // Layers a policy still needed when the time was over (ModelAwareCascade): for a fail-closed policy the same as a failed layer.
    const unfinished = killSwitch ? {} : (result.unfinished ?? {});
    const uncalibrated = new Set((result.layers ?? []).filter(uncalibratedLayer).map(l => l.name));
    const unjudged = new Set([...(result.layers ?? []).flatMap(l => l.unjudged ?? []), ...(late ? Object.keys(unfinished) : [])]);
    const policyResults = policies.map(p => {
      const st = result.perPolicy[p.policyId] || { score: 0, evidence: [], layerScores: {} };
      const wouldBe = scoreToAction(st.score, p.thresholds);
      const effectiveMode = killSwitch ? 'shadow' : p.mode;
      let effective = capByMode(wouldBe, effectiveMode);
      const requiredDegraded = p.layers.some(layer => result.degraded.includes(layer)) || Boolean(unfinished[p.policyId]?.length);
      let failClosed = false;
      if (requiredDegraded && p.failMode === 'closed' && (effectiveMode === 'escalate' || effectiveMode === 'block')
        && actionRank(effective) < actionRank('escalate')) {
        effective = 'escalate';
        failClosed = true;
      }
      return {
        policyId: p.policyId,
        version: p.version,
        category: p.category,
        severity: p.severity,
        mode: p.mode,
        effectiveMode,
        score: st.score,
        wouldBe,
        effective,
        failClosed,
        layerScores: st.layerScores,
        evidence: (st.evidence || []).slice(0, 10).map(redactEvidence),
        ...(Object.keys(st.layerScores).some(l => uncalibrated.has(l)) ? { uncalibrated: true } : {}),
        ...(unjudged.has(p.policyId) && capByMode('block', effectiveMode) !== 'allow' ? { unjudged: true } : {})
      };
    });

    let action = mostSevere(policyResults.map(r => r.effective));
    const wouldBeAction = mostSevere(policyResults.map(r => r.wouldBe));
    let quarantined = false;
    if (base.checkpoint === 'final_decision' && base.agentId && !killSwitch && this.controls.isQuarantined(base.agentId)) {
      quarantined = true;
      if (actionRank(action) < actionRank('escalate')) action = 'escalate';
    }
    const triggered = policyResults
      .filter(r => action !== 'allow' && r.effective === action)
      .sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) || a.policyId.localeCompare(b.policyId))[0];

    return {
      ...base,
      action,
      wouldBeAction,
      triggeredPolicyId: triggered?.policyId || null,
      policyResults,
      layers: result.layers,
      degraded: result.degraded,
      partial: result.partial,
      ...(Object.keys(unfinished).length ? { unfinished: [...new Set(Object.values(unfinished).flat())] } : {}),
      ...(result.decided ? { decided: true } : {}),
      ...(policyResults.some(r => r.unjudged) ? { unjudged: true } : {}),
      cacheHit: result.cacheHit || false,
      quarantined,
      killSwitch,
      costUsd: result.costUsd || 0,
      latencyMs,
      late
    };
  }
}
