/**
 * Base Agent Class - Foundation for all Agentic AI components
 *
 * Agents are autonomous entities that can:
 * - Reason about problems
 * - Plan multi-step actions
 * - Use tools to accomplish goals
 * - Maintain memory across interactions
 * - Collaborate with other agents
 * - Learn from successful investigations
 * - Emit events during execution
 */

import { v4 as uuidv4 } from 'uuid';
import { getAgentMessenger, MESSAGE_TYPES, PRIORITY } from './agent-messenger.js';
import { getPatternMemory, PATTERN_TYPES, CONFIDENCE_LEVELS } from './pattern-memory.js';
import { createChainOfThought, STEP_TYPES, CONFIDENCE } from './chain-of-thought.js';
import { getMemoryBackend } from './memory-factory.js';
import { getContextEngine } from './context-engine.js';
import {
  getObservabilityTraceCollector,
  getObservabilityMetricsCollector,
  getObservabilityDecisionLogger,
} from './observability-factory.js';
import { getTemporalMemory } from './temporal-factory.js';
import { getLLMClient } from './llm-client.js';
import {
  buildThinkPrompt,
  buildPlanPrompt,
  buildObservePrompt,
  buildReflectPrompt,
  buildRePlanPrompt,
  parseLLMJson,
  formatToolCatalog
} from './prompt-templates.js';
import { getKnowledgeBase } from './knowledge-base.js';
import { getOutcomeSimulator } from './outcome-simulator.js';
import { getThresholdManager } from './threshold-manager.js';
import { getPolicyEngine } from './policy-engine.js';
import { getEvalTracker } from './eval-tracker.js';
import { inPrivateScope } from './private-scope.js';
import { AgentRuns } from './run-state.js';
import { actionOf, changeDecision } from './decision-shape.js';
import { withoutHonestAssessment } from '../../shared/common/seller-view.js';
import { getPromptRegistry } from './prompt-registry.js';
import { getConfidenceCalibrator } from './confidence-calibrator.js';
import { getCitationTracker } from './citation-tracker.js';
import { getAgentSafetyHooks } from './safety/index.js';
import { TRUST } from './safety/constants.js';
import { getAgentJudge } from './agent-judge.js';
import { getToolDiscovery } from './tool-discovery.js';
import { buildDefaultGraph } from './reasoning-graph.js';
import { getInputSanitizer } from './input-sanitizer.js';
import { getOutputValidator } from './output-validator.js';
import { getAgentRateLimiter } from './agent-rate-limiter.js';
import { getReasoningCheckpoint } from './reasoning-checkpoint.js';
import { getPlatformIntegrator } from './platform-integrator.js';

// Import event bus (only if running in context with WebSocket)
let eventBus = null;
try {
  const module = await import('../../gateway/websocket/event-bus.js');
  eventBus = module.getEventBus();
} catch {
  // Event bus not available, that's okay
}

// Map agent IDs to prompt directory names
const AGENT_PROMPT_MAP = {
  'SELLER_ONBOARDING': 'seller-onboarding',
  'FRAUD_INVESTIGATOR': 'fraud-investigation',
  'ALERT_TRIAGE': 'alert-triage',
  'RULE_OPTIMIZER': 'rule-optimization',
  'CROSS_DOMAIN_CORRELATION': 'cross-domain',
  'POLICY_EVOLUTION': 'policy-evolution',
  'PAYOUT_RISK': 'payout-risk',
  'LISTING_INTELLIGENCE': 'listing-intelligence',
  'PROFILE_MUTATION': 'profile-mutation',
  'RETURNS_ABUSE': 'returns-abuse',
  'ATO_DETECTION': 'ato-detection',
  'SHIPPING_RISK': 'shipping-risk',
  'ACCOUNT_SETUP': 'account-setup',
  'ITEM_SETUP': 'item-setup',
  'PRICING_RISK': 'pricing-risk',
  'TRANSACTION_RISK': 'transaction-risk',
  'PAYMENT_RISK': 'payment-risk',
  'COMPLIANCE_AML': 'compliance',
  'NETWORK_INTELLIGENCE': 'network-intelligence',
  'REVIEW_INTEGRITY': 'review-integrity',
  'BEHAVIORAL_ANALYTICS': 'behavioral-analytics',
  'BUYER_TRUST': 'buyer-trust',
  'POLICY_ENFORCEMENT': 'policy-enforcement',
  'DATA_AGENT': 'data-agent',
  'DATA_PLAYGROUND': 'data-playground',
  'QUERY_FEDERATION': 'query-federation',
  'FEATURE_ENGINEERING': 'feature-engineering'
};

/**
 * A stored seller row can carry the honest assessment (seller-risk). It is recorded beside the decisions of the
 * agents and must not enter them, so it is taken out of the input. Any other input is passed on untouched.
 */
function withCleanSeller(value) {
  const sellerData = withoutHonestAssessment(value?.sellerData);
  return sellerData === value?.sellerData ? value : { ...value, sellerData };
}

/** Traces and checkpoints are kept under this id: the time alone is the same for runs that start together. */
const newTraceId = (agentId) => `TRACE-${agentId}-${Date.now().toString(36)}-${uuidv4().slice(0, 8)}`;

export class BaseAgent {
  constructor(config) {
    this._runs = new AgentRuns();   // state of the runs; behind the accessors below
    this.agentId = config.agentId || `AGENT-${uuidv4().slice(0, 8).toUpperCase()}`;
    this.name = config.name;
    this.role = config.role;
    this.capabilities = config.capabilities || [];
    this.tools = new Map();
    this.memory = {
      shortTerm: [],      // Recent context (last N interactions)
      longTerm: new Map(), // Persistent knowledge
      working: {}          // Current task state
    };
    this.status = 'IDLE';
    this.currentTask = null;
    this.thoughtLog = [];
    this.maxMemorySize = config.maxMemorySize || 100;

    // Inter-agent communication
    this.messenger = getAgentMessenger();
    this.patternMemory = getPatternMemory();
    this.memoryStore = null;       // lazy-init via _ensureServicesInit()
    this.sessionId = `SESSION-${Date.now().toString(36)}`;
    this.contextEngine = getContextEngine();
    this.metricsCollector = null;   // lazy-init via _ensureServicesInit()
    this.traceCollector = null;     // lazy-init via _ensureServicesInit()
    this.decisionLogger = null;     // lazy-init via _ensureServicesInit()
    this._servicesReady = false;
    this.llmClient = getLLMClient(this.agentId);   // native mode (c2a): a listed agent gets its own client
    this.outcomeSimulator = getOutcomeSimulator();
    this.thresholdManager = getThresholdManager();
    this.policyEngine = getPolicyEngine();
    this.evalTracker = getEvalTracker();
    this.promptRegistry = getPromptRegistry();

    // Temporal memory (initialized by _ensureServicesInit, may be null if TEMPORAL_BACKEND=none)
    this.temporalMemory = null;

    // Listen for outcome feedback events
    if (eventBus) {
      eventBus.subscribe('agent:outcome:received', (payload) => {
        if (payload.agentId === this.agentId) {
          this.handleOutcomeFeedback(payload);
        }
      });
    }

    // Register with messenger
    this.messenger.register(this.agentId, (message) => this.handleMessage(message));

    // Chain of thought for current reasoning
    this.currentChain = null;

    // Re-planning: max 1 re-plan cycle per reason() call
    this._replanCount = 0;

    // Graph-based reasoning (opt-in via subclass setting this.useReasoningGraph = true)
    this.useReasoningGraph = false;
    this._reasoningGraph = null;

    // Per-instance overrides; null = the process singletons (production). The MarketDojo sandbox (phase d1, D2) sets
    // an inert checkpoint store (reasoning_checkpoints table) and a judge whose LLM client is its per-task wrapper.
    this.reasoningCheckpoint = null;
    this.agentJudge = null;
  }

  /**
   * The actions of an agent whose `result.decision` is an object and stays one when a later step changes it (reflection, citations, policy,
   * judge, safety); its revisions and holds also survive a second round of investigation. null: a change writes the action as a text, and
   * services rely on that, so an agent sets this only together with its service. Listed from the mildest to the most severe.
   */
  get decisionActions() { return null; }

  /** `decision` with a new action, in the shape that this agent keeps. */
  _changeDecision(decision, action, change) {
    return this.decisionActions ? changeDecision(decision, action, change) : action;
  }
  /** The action that a result holds. Without decisionActions an object decision is returned whole, also for memory, knowledge and policies. */
  _actionIn(result) {
    return result?.recommendation?.action || (this.decisionActions ? actionOf(result?.decision) : result?.decision);
  }

  // Parallel runs share the agent object, so these read and write the state of the surrounding run (run-state.js).
  get currentChain() { return this._runs.current.chain; }
  set currentChain(v) { this._runs.current.chain = v; }
  /** The input of the run as the tools and prompts may see it: with references where the safety hooks put some. */
  get _runInput() { return this._runs.current.input; }
  set _runInput(v) { this._runs.current.input = v; }
  get _replanCount() { return this._runs.current.replanCount; }
  set _replanCount(v) { this._runs.current.replanCount = v; }
  get _investigationRound() { return this._runs.current.investigationRound; }
  set _investigationRound(v) { this._runs.current.investigationRound = v; }
  get _correlationId() { return this._runs.current.correlationId; }
  set _correlationId(v) { this._runs.current.correlationId = v; }
  // What the outside reads: about all active runs together.
  get status() { return this._runs.statusNow; }
  set status(v) { this._runs.status = v; }
  get currentTask() { return this._runs.taskNow; }
  set currentTask(v) { this._runs.task = v; }

  /**
   * Lazy async initialization of factory-based services.
   * Called once at the start of reason() — allows env-based backend switching.
   */
  async _ensureServicesInit() {
    if (this._servicesReady) return;
    if (this._servicesInitPromise) return this._servicesInitPromise;

    this._servicesInitPromise = (async () => {
      // Memory backend (Mem0, Letta, or SQLite)
      this.memoryStore = await getMemoryBackend();

      // Observability backend (Langfuse, Phoenix, or SQLite)
      this.traceCollector = await getObservabilityTraceCollector();
      this.metricsCollector = await getObservabilityMetricsCollector();
      this.decisionLogger = await getObservabilityDecisionLogger();

      // Temporal memory (Zep, in-memory, or null)
      this.temporalMemory = await getTemporalMemory();

      this._servicesReady = true;
    })();

    return this._servicesInitPromise;
  }

  /**
   * Get or build the reasoning graph for this agent.
   * Subclasses can override to customize the graph.
   */
  getReasoningGraph() {
    if (!this._reasoningGraph) {
      this._reasoningGraph = buildDefaultGraph(this);
    }
    return this._reasoningGraph;
  }

  /**
   * Get the prompt directory key for this agent.
   */
  getPromptKey() {
    return AGENT_PROMPT_MAP[this.agentId] || this.agentId.toLowerCase().replace(/_/g, '-');
  }

  // Register a tool the agent can use
  registerTool(name, description, handler, meta = {}) {
    this.tools.set(name, { name, description, handler, meta });
  }

  /** Step 5.45: final_decision checkpoint — shared by the standard and graph reasoning paths. */
  async _applyFinalDecisionSafety(thought, input) {
    const safetyHooks = getAgentSafetyHooks();
    if (!safetyHooks || !thought.result) return;
      const fd = await safetyHooks.checkFinalDecision({ agentId: this.agentId, thought, input });
      thought.result._safety = {
        verdictId: fd.verdict?.verdictId || null,
        wouldBeAction: fd.verdict?.wouldBeAction || 'allow',
        containmentReason: fd.decision?.reason || null,
        requiresHumanApproval: fd.requiresHumanApproval
      };
      if (fd.enforcedAction) {
        thought.result.recommendation = { ...(thought.result.recommendation || {}), action: fd.enforcedAction, safetyOverride: true };
        const prior = thought.result.decision;
        const changed = this.decisionActions ? changeDecision(prior, fd.enforcedAction, { by: 'safety', reason: fd.reason }) : prior;
        thought.result.decision = prior && typeof prior === 'object' ? { ...changed, action: fd.enforcedAction, safetyOverride: true } : fd.enforcedAction;
        thought.result.safetyOverride = { originalAction: fd.originalAction, reason: fd.reason, verdictId: fd.verdict?.verdictId || null };
        this.emitEvent('agent:safety:override', {
          agentId: this.agentId,
          originalAction: fd.originalAction,
          enforcedAction: fd.enforcedAction,
          reason: fd.reason,
          verdictId: fd.verdict?.verdictId || null
        });
      }
  }

  /** Writes the revision of a reflection into the result. `emit`: false when it was announced before. */
  _applyRevision(result, reflection, { emit = true } = {}) {
    const originalAction = this._actionIn(result);
    result.recommendation = {
      ...result.recommendation,
      action: reflection.revisedAction,
      originalAction,
      revisedByReflection: true,
      reflectionConcerns: reflection.concerns
    };
    result.confidence = reflection.revisedConfidence || (result.confidence || 0.8) * 0.8;
    // a model may answer the concerns as an object; that must not stop the run
    const reason = Array.isArray(reflection.concerns) ? reflection.concerns.join('; ') : undefined;
    result.decision = this._changeDecision(result.decision, reflection.revisedAction, { by: 'reflection', reason, confidence: result.confidence });
    if (!emit) return;
    this.emitEvent('agent:reflection:revision', {
      agentId: this.agentId,
      originalAction,
      revisedAction: reflection.revisedAction,
      concerns: reflection.concerns
    });
  }

  /**
   * A second observation decides anew. What the first round had held or revised is written into its result again, except that an earlier
   * revision never softens the new decision: that one saw more evidence.
   */
  _keepAfterReobserving(result, hold, revision) {
    const now = this._actionIn(result);
    if (hold && now === 'APPROVE') {
      result.decision = changeDecision(result.decision, 'REVIEW', hold);
      if (result.recommendation) result.recommendation = { ...result.recommendation, action: 'REVIEW', originalAction: now, citationDowngrade: true };
    }
    if (!revision || revision.revisedAction === now) return;
    // a word that is no action still says that the approval was not accepted, but it does not soften a rejection
    const severity = (action) => this.decisionActions.indexOf(action);
    const valid = severity(revision.revisedAction) >= 0;
    if (valid ? severity(revision.revisedAction) > Math.max(severity(now), 0) : now === 'APPROVE') this._applyRevision(result, revision, { emit: false });
  }

  // Core reasoning loop - "Think, Act, Observe"
  // Supports both linear TPAOR flow and graph-based routing.
  async reason(input, context = {}) {
    return this._runs.start(() => this._reason(input, context));
  }

  async _reason(input, context) {
    // One object stays one object: the quarantine (safety prepareInput) replaces context.input only when it is the input itself.
    const cleanInput = withCleanSeller(input);
    const cleanContextInput = context?.input === input ? cleanInput : withCleanSeller(context?.input);
    if (cleanContextInput !== context?.input) context = { ...context, input: cleanContextInput };
    input = cleanInput;
    this._runInput = input;

    // Initialize factory-based services (memory, observability, temporal)
    await this._ensureServicesInit();

    // Reset re-plan counter and investigation round for each reasoning session
    this._replanCount = 0;
    this._investigationRound = 0;

    // Extract correlation ID for event scoping
    this._correlationId = context._correlationId || null;

    // Rate limit check
    const rateLimiter = getAgentRateLimiter();
    // rateLimitKey: a subclass serving a separate workload under the same agent id can take its own window (default: agentId).
    const rateCheck = rateLimiter.checkLimit(this.rateLimitKey || this.agentId, 'decision');
    if (!rateCheck.allowed) {
      return {
        timestamp: new Date().toISOString(),
        input,
        context,
        reasoning: [],
        actions: [],
        result: { success: false, error: rateCheck.reason, _rateLimited: true, retryAfterMs: rateCheck.retryAfterMs },
        chainOfThought: null
      };
    }

    // Graph-based reasoning (opt-in): delegates to configurable state graph
    if (this.useReasoningGraph) {
      return this._reasonWithGraph(input, context);
    }

    // Create chain of thought for this reasoning session
    this.currentChain = createChainOfThought({
      agentId: this.agentId,
      agentName: this.name,
      input,
      context
    });

    const thought = {
      timestamp: new Date().toISOString(),
      input,
      context,
      reasoning: [],
      actions: [],
      result: null,
      chainOfThought: null
    };

      // Safety: agent_input checkpoint + quarantined reader (privileged agents).
      // Falls back to the legacy sanitizer when the safety runtime is not initialized.
      const safety = getAgentSafetyHooks();
      if (safety) {
        const inputCheck = await safety.checkAgentInput({ agentId: this.agentId, input });
        if (inputCheck.blocked) {
          const blockingPolicies = inputCheck.verdict.policyResults.filter(r => r.effective === 'block').map(r => r.policyId);
          thought.result = {
            success: false,
            error: 'Input blocked by safety policy',
            _injectionBlocked: true,
            _safetyVerdictId: inputCheck.verdict.verdictId,
            _threats: blockingPolicies
          };
          this.emitEvent('agent:injection:blocked', { agentId: this.agentId, threats: blockingPolicies, verdictId: inputCheck.verdict.verdictId });
          this.thoughtLog.push(thought);
          return thought;
        }
        const prepared = await safety.prepareInput({ agentId: this.agentId, input, context });
        input = prepared.input;
        this._runInput = input;
        context = prepared.context;
        if (prepared.quarantined.length) thought._quarantine = { applied: prepared.applied, paths: prepared.quarantined.map(q => q.path) };
      } else {
        const sanitizer = getInputSanitizer();
        const inputText = typeof input === 'string' ? input : JSON.stringify(input);
        const scanResult = sanitizer.scan(inputText);
        if (!scanResult.safe) {
          thought._injectionScan = scanResult;
          if (scanResult.riskLevel === 'HIGH') {
            thought.result = {
              success: false,
              error: 'Input blocked: potential prompt injection detected',
              _injectionBlocked: true,
              _threats: scanResult.threats
            };
            this.emitEvent('agent:injection:blocked', {
              agentId: this.agentId,
              threats: scanResult.threats,
              riskLevel: scanResult.riskLevel
            });
            this.thoughtLog.push(thought);
            return thought;
          }
        }
      }

    // Start trace for this reasoning session
    const traceId = newTraceId(this.agentId);
    this.traceCollector.startTrace(traceId, this.agentId, input);
    thought.traceId = traceId;
    const reasonStartTime = Date.now();

    try {
      // Emit agent start event
      this.emitEvent('agent:action:start', {
        agentId: this.agentId,
        agentName: this.name,
        input: this.sanitizeInput(input)
      });

      // Assemble context from all sources
      const assembledContext = await this.contextEngine.assembleContext(this.agentId, input, {
        sessionId: this.sessionId,
        systemPrompt: `You are ${this.name}, a ${this.role} agent.`,
        domain: input?.domain || context?.domain || null,
        sellerId: input?.sellerId || context?.sellerId || null,
        agentRole: this.role
      });
      context._assembledContext = assembledContext;

      // Step 1: Check pattern memory (BEFORE think)
      const patternMatches = this.checkPatterns(input);
      if (patternMatches.matches.length > 0) {
        this.currentChain.recordEvidence(
          `Found ${patternMatches.matches.length} similar patterns in memory`,
          [],
          [],
          0.8
        );
        thought.patternMatches = patternMatches;
      }
      context._patternMatches = patternMatches;

      // Step 2: THINK - Analyze the situation
      this.emitEvent('agent:step:start', {
        agentId: this.agentId, step: 'THINK', description: 'Analyzing input and identifying risk factors',
        input: this.sanitizeInput(input)
      });
      this.currentChain.observe('Received input for analysis', input);
      thought.reasoning.push(await this.think(input, context));
      this.emitEvent('agent:step:complete', {
        agentId: this.agentId, step: 'THINK',
        understanding: thought.reasoning[0]?.understanding || null,
        keyRisks: thought.reasoning[0]?.key_risks || [],
        confidence: thought.reasoning[0]?.confidence || null,
        suggestedApproach: thought.reasoning[0]?.suggested_approach || null,
        llmEnhanced: thought.reasoning[0]?.llmEnhanced || false,
        patternMatches: patternMatches?.matches?.length || 0
      });

      // Checkpoint after think
      try { (this.reasoningCheckpoint ?? getReasoningCheckpoint()).save(traceId, this.agentId, 'think', { input, thinkResult: thought.reasoning }); } catch { /* non-critical */ }

      // Step 3: PLAN - Determine actions needed
      this.emitEvent('agent:step:start', {
        agentId: this.agentId, step: 'PLAN', description: 'Selecting tools and building investigation plan'
      });
      const plan = await this.plan(thought.reasoning[0], context);
      this.currentChain.analyze(`Created plan with ${plan.actions.length} actions`);
      thought.reasoning.push({ plan });
      this.emitEvent('agent:step:complete', {
        agentId: this.agentId, step: 'PLAN',
        goal: plan.goal || null,
        reasoning: plan.reasoning || null,
        actions: plan.actions?.map(a => ({ tool: a.type, rationale: a.rationale || null })) || [],
        actionCount: plan.actions?.length || 0,
        llmEnhanced: plan.llmEnhanced || false
      });

      // Checkpoint after plan
      try { (this.reasoningCheckpoint ?? getReasoningCheckpoint()).save(traceId, this.agentId, 'plan', { plan: { actions: plan.actions?.map(a => a.type) } }); } catch { /* non-critical */ }

      // Step 4: ACT - Execute the plan
      this.emitEvent('agent:step:start', {
        agentId: this.agentId, step: 'ACT', description: `Executing ${plan.actions.length} tool(s)`,
        tools: plan.actions.map(a => a.type)
      });
      for (const action of plan.actions) {
        // Emit action start with rationale
        this.emitEvent('agent:action:start', {
          agentId: this.agentId,
          action: action.type,
          rationale: action.rationale || null,
          params: this.sanitizeInput(action.params)
        });

        this.traceCollector.startSpan(traceId, `action:${action.type}`, action.params);
        const actionResult = await this.act(action);
        thought.actions.push({ action, result: actionResult });

        // Emit action complete with result summary
        const resultData = actionResult?.data || actionResult || {};
        const actionCompletePayload = {
          agentId: this.agentId,
          action: action.type,
          success: actionResult?.success !== false,
          source: resultData.source || null,
          riskScore: resultData.riskScore ?? resultData.risk_score ?? null,
          verified: resultData.verified ?? resultData.valid ?? null,
          summary: this._summarizeToolResult(action.type, resultData)
        };
        // Attach platform integration details for ML/pipeline/feature tools
        if (action.type === 'run_ml_inference' && resultData.mlScore != null) {
          actionCompletePayload.platform = {
            type: 'ml_inference',
            model: 'onboarding-risk-v1',
            architecture: '25→128→64→32→1 (sigmoid)',
            framework: 'TensorFlow.js',
            score: resultData.mlScore,
            decision: resultData.mlDecision,
            confidence: resultData.mlConfidence,
            version: resultData.modelVersion,
            latencyMs: resultData.latencyMs,
            featureCount: resultData.featureCount,
            topContributors: resultData.topRiskContributors?.slice(0, 5),
            riskBreakdown: resultData.riskBreakdown,
            featureStore: { group: 'seller_onboarding', ttl: '10min', written: true },
            streamingTopic: 'onboarding.scored',
            persistence: 'prediction_history'
          };
        }
        if (action.type === 'ingest_to_data_pipeline') {
          actionCompletePayload.platform = {
            type: 'streaming_pipeline',
            topic: resultData.topic || 'onboarding.received',
            partition: resultData.partition,
            offset: resultData.offset,
            engine: 'Kafka-style (in-process)',
            stages: ['Ingest', 'Enrich', 'Feature Extract', 'Score', 'Decide', 'Emit'],
            partitions: 4,
            consumerGroups: 6
          };
        }
        if (action.type === 'get_seller_features') {
          actionCompletePayload.platform = {
            type: 'feature_store',
            store: 'Hybrid (in-memory + SQLite)',
            groups: ['seller_profile', 'seller_onboarding', 'network_risk'],
            sellerProfile: resultData.sellerProfile?.exists !== false,
            onboardingFeatures: resultData.onboardingFeatures?.exists !== false,
            networkRisk: resultData.networkRisk?.exists !== false,
            onboardingData: resultData.onboardingFeatures?.exists !== false ? resultData.onboardingFeatures : null
          };
        }
        this.emitEvent('agent:action:complete', actionCompletePayload);
        this.traceCollector.endSpan(traceId, `action:${action.type}`, { success: actionResult?.success !== false });

        // Record as evidence in chain of thought
        if (actionResult?.data) {
          this.currentChain.recordEvidence(
            `Action ${action.type} result`,
            [],
            [],
            1.0
          );
        }
      }

      // Checkpoint after act
      try { (this.reasoningCheckpoint ?? getReasoningCheckpoint()).save(traceId, this.agentId, 'act', { actionsCompleted: thought.actions.length }); } catch { /* non-critical */ }

      // Step 4.5: RE-PLAN — if majority of actions failed, attempt a revised plan
      if (this.shouldRePlan(thought.actions)) {
        this._replanCount++;
        const successes = thought.actions.filter(a => a.result?.success !== false);
        const failures = thought.actions.filter(a => a.result?.success === false);

        const originalGoal = plan.goal || thought.reasoning[0]?.understanding || JSON.stringify(input).slice(0, 200);
        const domainKnowledge = this.promptRegistry.getPrompts(this.getPromptKey(), 'think');
        const toolList = formatToolCatalog(this.tools);
        const rePlanPrompt = buildRePlanPrompt({
          agentName: this.name,
          agentRole: this.role,
          originalGoal,
          successes,
          failures,
          tools: toolList,
          domainKnowledge
        });

        let revisedActions = [];

        if (this.llmClient?.enabled) {
          try {
            const parsed = await this.llmClient.completeWithJsonRetry(
              rePlanPrompt.system,
              rePlanPrompt.user,
              null,
              { actions: [] }
            );
            if (parsed?.actions?.length > 0) {
              revisedActions = parsed.actions
                .filter(a => this.tools.has(a.tool))
                .slice(0, 5)
                .map(a => ({ type: a.tool, params: a.params || {}, rationale: a.rationale }));
            }
          } catch {
            // LLM re-plan failed, skip
          }
        }

        // Execute revised actions
        for (const action of revisedActions) {
          this.traceCollector.startSpan(traceId, `replan:${action.type}`, action.params);
          const actionResult = await this.act(action);
          thought.actions.push({ action, result: actionResult, replanned: true });
          this.traceCollector.endSpan(traceId, `replan:${action.type}`, { success: actionResult?.success !== false });

          if (actionResult?.data) {
            this.currentChain.recordEvidence(
              `Re-plan action ${action.type} result`,
              [],
              [],
              1.0
            );
          }
        }

        // Record chain-of-thought step about the re-plan
        this.currentChain.addStep({
          type: 'analysis',
          content: `Re-planned after ${failures.length}/${thought.actions.length - revisedActions.length} actions failed. Executed ${revisedActions.length} revised action(s).`,
          confidence: CONFIDENCE.POSSIBLE
        });
      }

      // Step 5: OBSERVE - Evaluate results
      this.emitEvent('agent:step:start', {
        agentId: this.agentId, step: 'OBSERVE', description: 'Synthesizing findings from all tool results',
        toolCount: thought.actions.length,
        successCount: thought.actions.filter(a => a.result?.success !== false).length
      });
      thought.result = await this.observe(thought.actions, context);

      // Validate observation output schema
      const outputValidator = getOutputValidator();
      const obsValidation = outputValidator.validateAndCoerce(thought.result, 'observation');
      if (obsValidation.wasCoerced) {
        thought.result = obsValidation.data;
        thought.result._outputCoerced = true;
      }

      // Calibrate confidence
      if (thought.result?.confidence) {
        const calibrator = getConfidenceCalibrator();
        const rawConfidence = thought.result.confidence;
        thought.result.confidence = calibrator.getCalibratedConfidence(rawConfidence);
        thought.result._rawConfidence = rawConfidence;
      }

      // With decisionActions: why no later step may approve
      let hold = null;

      // Extract citations from reasoning
      if (thought.result?.reasoning) {
        const citationTracker = getCitationTracker();
        const citations = citationTracker.parseCitations(thought.result.reasoning);
        if (citations.length > 0) {
          thought.result.citations = citationTracker.enrichCitations(citations, thought.actions);
          thought.result.reasoning = citationTracker.stripCitations(thought.result.reasoning);

          // Citation validation gate: enforce minimum citation quality for high-stakes decisions
          const decision = thought.result?.recommendation?.action || thought.result?.decision;
          if (decision) {
            const validation = citationTracker.validateCitations(thought.result.citations, decision, thought.actions.length);
            if (!validation.valid) {
              thought.result._citationValidation = validation;
            }
            if (validation.shouldDowngrade) {
              const originalDecision = this._actionIn(thought.result);
              if (thought.result.recommendation) {
                thought.result.recommendation.action = 'REVIEW';
                thought.result.recommendation.originalAction = originalDecision;
                thought.result.recommendation.citationDowngrade = true;
              }
              if (this.decisionActions) hold = { by: 'citations', reason: `Too little cited evidence for ${originalDecision}` };
              thought.result.decision = this._changeDecision(thought.result.decision, 'REVIEW', hold);
              thought.result._citationDowngrade = true;
              thought.result._citationIssues = validation.issues;
              this.emitEvent('agent:citation:downgrade', {
                agentId: this.agentId,
                originalDecision,
                downgradedTo: 'REVIEW',
                issues: validation.issues
              });
            }
          }
        }
      }

      // Checkpoint after observe
      try { (this.reasoningCheckpoint ?? getReasoningCheckpoint()).save(traceId, this.agentId, 'observe', { decision: thought.result?.decision || thought.result?.recommendation?.action, riskScore: thought.result?.riskScore, confidence: thought.result?.confidence }); } catch { /* non-critical */ }

      this.emitEvent('agent:step:complete', {
        agentId: this.agentId, step: 'OBSERVE',
        decision: thought.result?.recommendation?.action || thought.result?.decision || null,
        riskScore: thought.result?.riskScore || thought.result?.overallRisk?.score || null,
        confidence: thought.result?.confidence || null,
        reasoning: thought.result?.reasoning || thought.result?.summary || null,
        riskFactors: thought.result?.riskFactors?.slice(0, 5) || [],
        llmEnhanced: thought.result?.llmEnhanced || false
      });

      // Step 5.1: REFLECT — critique proposed decision before policy check
      this.emitEvent('agent:step:start', {
        agentId: this.agentId, step: 'REFLECT',
        description: 'Self-critiquing proposed decision before policy check',
        proposedDecision: thought.result?.recommendation?.action || thought.result?.decision
      });
      this.traceCollector.startSpan(traceId, 'reflection', {
        proposedDecision: thought.result?.recommendation?.action || thought.result?.decision
      });

      let reflection = await this.reflect(thought.result, thought.actions, input, context);
      thought.reflection = reflection;

      if (reflection.concerns.length > 0) {
        this.currentChain.addStep({
          type: 'validation',
          content: `Reflection raised ${reflection.concerns.length} concern(s): ${reflection.concerns.join('; ')}`,
          confidence: reflection.shouldRevise ? CONFIDENCE.POSSIBLE : CONFIDENCE.LIKELY
        });
      }

      const revises = (r) => r.shouldRevise && r.revisedAction && !(hold && r.revisedAction === 'APPROVE');
      const firstRevision = revises(reflection) ? reflection : null;
      if (firstRevision) this._applyRevision(thought.result, firstRevision);

      this.traceCollector.endSpan(traceId, 'reflection', {
        shouldRevise: reflection.shouldRevise,
        concerns: reflection.concerns.length
      });
      this.emitEvent('agent:step:complete', {
        agentId: this.agentId, step: 'REFLECT',
        shouldRevise: reflection.shouldRevise,
        concerns: reflection.concerns || [],
        revisedAction: reflection.revisedAction || null,
        revisedConfidence: reflection.revisedConfidence || null,
        llmEnhanced: reflection.llmEnhanced || false
      });

      // Step 5.15: MULTI-TURN INVESTIGATION — deepen analysis if findings are uncertain
      if (this._shouldDeepenInvestigation(thought, reflection) && (this._investigationRound || 0) < 2) {
        this._investigationRound = (this._investigationRound || 0) + 1;
        this.traceCollector.startSpan(traceId, 'investigation-round-2', {});

        this.emitEvent('agent:step:start', {
          agentId: this.agentId, step: 'INVESTIGATE',
          description: `Deepening investigation (round ${this._investigationRound}) — initial findings uncertain`,
          investigationRound: this._investigationRound
        });

        // Generate follow-up plan based on round 1 findings
        const followUpPlan = await this._planFollowUp(thought, reflection, context);

        // Execute follow-up actions
        for (const action of followUpPlan.actions) {
          this.traceCollector.startSpan(traceId, `followup:${action.type}`, action.params);
          const result = await this.act(action);
          thought.actions.push({ action, result, investigationRound: this._investigationRound });
          this.traceCollector.endSpan(traceId, `followup:${action.type}`, { success: result?.success !== false });

          if (result?.data) {
            this.currentChain.recordEvidence(`Follow-up action ${action.type} result`, [], [], 1.0);
          }
        }

        // Re-observe with all evidence (round 1 + round 2)
        this.emitEvent('agent:step:start', {
          agentId: this.agentId, step: 'OBSERVE',
          description: `Re-observing with combined evidence (round ${this._investigationRound})`,
          toolCount: thought.actions.length,
          investigationRound: this._investigationRound
        });
        thought.result = await this.observe(thought.actions, context);

        // Re-calibrate confidence
        if (thought.result?.confidence) {
          const calibrator = getConfidenceCalibrator();
          const rawConfidence = thought.result.confidence;
          thought.result.confidence = calibrator.getCalibratedConfidence(rawConfidence);
          thought.result._rawConfidence = rawConfidence;
        }

        this.emitEvent('agent:step:complete', {
          agentId: this.agentId, step: 'OBSERVE',
          decision: thought.result?.recommendation?.action || thought.result?.decision || null,
          riskScore: thought.result?.riskScore || thought.result?.overallRisk?.score || null,
          confidence: thought.result?.confidence || null,
          investigationRound: this._investigationRound
        });

        if (this.decisionActions) this._keepAfterReobserving(thought.result, hold, firstRevision);

        // Re-reflect on updated findings
        this.emitEvent('agent:step:start', {
          agentId: this.agentId, step: 'REFLECT',
          description: `Re-reflecting on updated findings (round ${this._investigationRound})`,
          investigationRound: this._investigationRound
        });
        reflection = await this.reflect(thought.result, thought.actions, input, context);
        thought.reflection = reflection;
        thought.result._investigationRounds = this._investigationRound;
        // the last revision counts, but a word that is no action does not replace a valid earlier one
        const isAction = (r) => this.decisionActions.includes(r.revisedAction);
        if (this.decisionActions && revises(reflection) && (isAction(reflection) || !firstRevision || !isAction(firstRevision))) {
          this._applyRevision(thought.result, reflection);
        }

        this.emitEvent('agent:step:complete', {
          agentId: this.agentId, step: 'REFLECT',
          shouldRevise: reflection.shouldRevise,
          concerns: reflection.concerns || [],
          investigationRound: this._investigationRound
        });

        this.emitEvent('agent:step:complete', {
          agentId: this.agentId, step: 'INVESTIGATE',
          description: `Investigation round ${this._investigationRound} complete`,
          actionsExecuted: followUpPlan.actions.length,
          investigationRound: this._investigationRound
        });

        this.currentChain.addStep({
          type: 'analysis',
          content: `Investigation round ${this._investigationRound}: executed ${followUpPlan.actions.length} follow-up actions`,
          confidence: CONFIDENCE.LIKELY
        });

        this.traceCollector.endSpan(traceId, 'investigation-round-2', {
          actionsExecuted: followUpPlan.actions.length
        });
      }

      // Step 5.2: PLATFORM ENRICH — fold ML, rules, and experiment signals
      if (!this.skipPlatformEnrich) {
        try {
          const platformIntegrator = getPlatformIntegrator();
          const domain = input?.domain || this.agentId.toLowerCase().replace(/_/g, '-');
          const platformSignals = await platformIntegrator.enrich(
            this.agentId, domain, input, thought.result
          );

          // Append enriched risk factors
          if (platformSignals.enrichedRiskFactors.length > 0) {
            if (!thought.result.riskFactors) thought.result.riskFactors = [];
            thought.result.riskFactors.push(...platformSignals.enrichedRiskFactors);
          }

          // Adjust overall risk score
          if (thought.result.overallRisk) {
            const mlAdj = platformSignals.mlScore ? Math.round(platformSignals.mlScore.score * 15) : 0;
            const ruleAdj = platformSignals.ruleRiskScore || 0;
            thought.result.overallRisk.score = Math.min(100, Math.max(0,
              thought.result.overallRisk.score + mlAdj + ruleAdj));
            // Recalculate level
            const s = thought.result.overallRisk.score;
            thought.result.overallRisk.level = s >= 86 ? 'CRITICAL' : s >= 61 ? 'HIGH' : s >= 31 ? 'MEDIUM' : 'LOW';
          }

          // Attach for audit trail
          thought.result._platformSignals = platformSignals;
          if (platformSignals.experimentVariant) {
            thought.result._experimentVariant = platformSignals.experimentVariant;
          }

          this.currentChain.addStep({
            type: 'analysis',
            content: `Platform: ML=${platformSignals.mlScore?.score?.toFixed(3) || 'N/A'}, Rules=${platformSignals.triggeredRules.length} triggered, Exp=${platformSignals.experimentVariant?.variant || 'none'} (${platformSignals.platformLatencyMs.toFixed(1)}ms)`,
            confidence: CONFIDENCE.LIKELY
          });
        } catch (e) {
          thought.result._platformSignals = { error: e.message, _platformEnriched: false };
        }
      }

      // Step 5.25: POLICY CHECK — enforce hard/soft policies on the proposed decision
      this.emitEvent('agent:step:start', {
        agentId: this.agentId, step: 'POLICY', description: 'Enforcing hard/soft policy rules',
        proposedDecision: thought.result?.recommendation?.action || thought.result?.decision
      });
      // with decisionActions the policies get the word; the object of another agent equals no action, so rules about an approval do not read it
      const proposedDecision = thought.result?.recommendation || { action: this._actionIn(thought.result), confidence: thought.result?.confidence };
      if (proposedDecision?.action) {
        const policyResult = this.policyEngine.enforce(
          proposedDecision,
          thought.actions.map(a => ({ source: a.action?.type, data: a.result?.data, success: a.result?.success !== false })),
          {
            riskScore: thought.result?.riskScore || thought.result?.overallRisk?.score || 0,
            thresholds: this.thresholdManager.getThresholds(this.agentId),
            patternRecommendation: thought.patternMatches?.recommendation?.action,
            criticalFactors: thought.result?.overallRisk?.criticalFactors || 0
          }
        );

        // Apply policy enforcement
        if (!policyResult.allowed) {
          thought.result.recommendation = policyResult.enforcedDecision;
          thought.result.decision = this._changeDecision(thought.result.decision, policyResult.enforcedDecision.action, { by: 'policy', reason: policyResult.violations.map(v => v.message).join('; ') });
          thought.result.policyOverride = true;
          thought.result.policyViolations = policyResult.violations;
          this.emitEvent('agent:policy:override', {
            agentId: this.agentId,
            originalAction: policyResult.originalDecision.action,
            enforcedAction: policyResult.enforcedDecision.action,
            violations: policyResult.violations.map(v => v.policyId)
          });
        } else if (policyResult.flags.length > 0) {
          thought.result.policyFlags = policyResult.flags;
        }
        this.emitEvent('agent:step:complete', {
          agentId: this.agentId, step: 'POLICY',
          allowed: policyResult.allowed,
          violations: policyResult.violations?.map(v => ({ policyId: v.policyId, severity: v.severity, message: v.message })) || [],
          flags: policyResult.flags || [],
          enforcedAction: !policyResult.allowed ? policyResult.enforcedDecision?.action : null
        });
      } else {
        this.emitEvent('agent:step:complete', {
          agentId: this.agentId, step: 'POLICY', allowed: true, violations: [], flags: []
        });
      }

      // Step 5.4: AGENT JUDGE — cross-agent review for high-stakes decisions
      const rawDecision = thought.result?.recommendation?.action || thought.result?.decision;
      const judgeDecision = typeof rawDecision === 'object' ? rawDecision?.action : rawDecision;
      if (['REJECT', 'BLOCK'].includes(judgeDecision) && (thought.result?.confidence || 0) >= 0.7) {
        this.emitEvent('agent:step:start', {
          agentId: this.agentId, step: 'JUDGE',
          description: 'Independent cross-agent review of high-stakes decision',
          decisionUnderReview: judgeDecision,
          judgeRole: 'cross-agent'
        });
        try {
          const judge = this.agentJudge ?? getAgentJudge();
          const review = await judge.evaluate(thought, this.agentId);
          thought.result._judgeReview = review;

          this.emitEvent('agent:step:complete', {
            agentId: this.agentId, step: 'JUDGE',
            quality: review.quality,
            recommendation: review.recommendation,
            issues: review.issues || [],
            reasoning: review.reasoning || null,
            judgeAgent: review.judgeAgent || null,
            llmEnhanced: review.llmEnhanced || false
          });

          if (review.recommendation === 'overturn') {
            const originalAction = judgeDecision;
            if (thought.result.recommendation) {
              thought.result.recommendation.action = 'REVIEW';
              thought.result.recommendation.originalAction = originalAction;
              thought.result.recommendation.judgeOverturned = true;
            }
            thought.result.decision = this._changeDecision(thought.result.decision, 'REVIEW', { by: 'judge', reason: review.reasoning || review.issues?.join('; ') });
            thought.result._judgeOverturned = true;
            this.emitEvent('agent:judge:overturn', {
              agentId: this.agentId,
              originalDecision: originalAction,
              judgeRecommendation: review.recommendation,
              judgeQuality: review.quality,
              issues: review.issues
            });
          }
        } catch (e) {
          this.emitEvent('agent:step:complete', {
            agentId: this.agentId, step: 'JUDGE', skipped: true, reason: e.message
          });
        }
      } else {
        // Judge not triggered — log why
        this.emitEvent('agent:step:complete', {
          agentId: this.agentId, step: 'JUDGE', skipped: true,
          reason: !['REJECT', 'BLOCK'].includes(judgeDecision)
            ? `Decision "${judgeDecision}" does not require judge review`
            : `Confidence ${(thought.result?.confidence || 0).toFixed(2)} below 0.7 threshold`
        });
      }

      // Step 5.45: SAFETY — final_decision checkpoint (after POLICY and JUDGE, so it sees the final decision)
      await this._applyFinalDecisionSafety(thought, input);

      // Step 5.5: Write decision back to knowledge base
      await this.writeBackKnowledge(input, thought.result);

      // Step 6: Form conclusion
      if (this.currentChain) {
        this.currentChain.conclude(
          thought.result?.summary || 'Analysis complete',
          CONFIDENCE.LIKELY
        );
      }

      // Step 7: LEARN - Update memory and patterns
      this.updateMemory(thought);
      this.learnFromResult(input, thought.result);

      // Save investigation episode for replay
      try {
        const episodeDecision = this._actionIn(thought.result);
        Promise.resolve(this.memoryStore.saveEpisode(this.agentId, {
          input: this.sanitizeInput(input),
          decision: episodeDecision,
          riskScore: thought.result?.riskScore || thought.result?.overallRisk?.score || null,
          confidence: thought.result?.confidence || null,
          outcome: null, // Will be updated when outcome arrives
          steps: thought.actions.map(a => ({
            phase: 'act',
            summary: a.action?.type || 'unknown',
            toolResults: [{ tool: a.action?.type, success: a.result?.success !== false, data: a.result?.data }],
          })),
          reflection: thought.reflection || null,
          chainOfThought: thought.chainOfThought,
        })).catch(() => {});
      } catch {
        // Episodic memory save is non-fatal
      }

      // Step 7.5: Schedule simulated outcome for feedback loop
      // An object decision is passed as it is and counts as inconclusive: its action would change the calibration that all agents share.
      const decision = thought.result?.recommendation?.action || thought.result?.decision;
      if (decision) {
        const decisionId = `DEC-${this.agentId}-${Date.now().toString(36)}`;
        const decisionConfidence = thought.result?.confidence || 0.5;
        this.outcomeSimulator.scheduleOutcome({
          agentId: this.agentId,
          decisionId,
          action: decision,
          riskScore: thought.result?.riskScore || thought.result?.overallRisk?.score || 50,
          confidence: decisionConfidence,
          callback: (outcome) => {
            // Record outcome in confidence calibrator for calibration tracking
            try {
              const calibrator = getConfidenceCalibrator();
              calibrator.recordPrediction(decisionId, decisionConfidence, outcome.wasCorrect);
            } catch {
              // Non-fatal: calibration recording failed
            }
          }
        });

        // Save pattern IDs for feedback later
        if (thought.patternMatches?.matches?.length > 0) {
          this.memory.working._lastPatternIds = thought.patternMatches.matches.map(m => m.patternId);
        }
      }

      // Emit thought event
      this.emitEvent('agent:thought', {
        agentId: this.agentId,
        agentName: this.name,
        summary: thought.result?.summary,
        actionCount: thought.actions.length
      });

      // Attach chain of thought to result
      thought.chainOfThought = this.currentChain?.generateTrace() || null;

      // Record metrics and end trace
      const reasonDuration = Date.now() - reasonStartTime;
      this.metricsCollector.recordExecution(this.agentId, reasonDuration, thought.result?.success !== false);
      await this.traceCollector.endTrace(traceId, { success: thought.result?.success !== false, summary: thought.result?.summary });

      // Clear checkpoints on successful completion
      try { (this.reasoningCheckpoint ?? getReasoningCheckpoint()).clear(traceId); } catch { /* non-critical */ }

      // Log decision
      if (thought.result?.recommendation || thought.result?.decision) {
        this.decisionLogger.logDecision(
          this.agentId,
          thought.result.recommendation || thought.result.decision,
          { input: this.sanitizeInput(input), actionCount: thought.actions.length },
          thought.result.summary || ''
        );
      }

      // Step 9: EVALUATE (async, non-blocking). Skipped inside the private scope: the eval service is a paid
      // (TruLens/RAGAS) call outside any budget and its payload carries the run's input.
      if (!inPrivateScope()) {
        const evalDecisionId = `DEC-${this.agentId}-${Date.now().toString(36)}`;
        this.evalTracker.evaluateDecision(
          this.agentId,
          evalDecisionId,
          input,
          thought.actions,
          thought.result,
          thought.chainOfThought
        ).catch(err => console.warn('[EvalTracker] Async eval failed:', err.message));
      }

    } catch (error) {
      thought.error = error.message;
      thought.result = { success: false, error: error.message };
      if (this.currentChain) {
        this.currentChain.conclude(`Error: ${error.message}`, CONFIDENCE.CERTAIN);
        thought.chainOfThought = this.currentChain?.generateTrace() || null;
      }
      const reasonDuration = Date.now() - reasonStartTime;
      this.metricsCollector.recordExecution(this.agentId, reasonDuration, false);
      await this.traceCollector.endTrace(traceId, { success: false, error: error.message });
    }

    this.thoughtLog.push(thought);
    this.currentChain = null;
    return thought;
  }

  /**
   * Graph-based reasoning — executes the configurable state graph.
   * Provides the same result structure as the linear reason() method
   * but routes through nodes and conditional edges.
   */
  async _reasonWithGraph(input, context) {
    const graph = this.getReasoningGraph();
    const traceId = newTraceId(this.agentId);
    this.traceCollector.startTrace(traceId, this.agentId, input);
    const reasonStartTime = Date.now();

    this.currentChain = createChainOfThought({
      agentId: this.agentId,
      agentName: this.name,
      input,
      context
    });

    const thought = {
      timestamp: new Date().toISOString(),
      input,
      context,
      reasoning: [],
      actions: [],
      result: null,
      chainOfThought: null,
      _graphBased: true,
    };

    try {
      const graphContext = {
        input,
        context,
        _investigationRound: 0,
      };

      const result = await graph.execute('think', graphContext);

      // Map graph results back to thought structure
      thought.reasoning.push(result.think);
      thought.actions = result.act || [];
      thought.result = result.observe || { success: true, summary: 'Graph-based analysis complete' };
      thought.reflection = result.reflect || {};
      thought.result._judgeReview = result.judge || null;
      thought.result._graphTrace = result._graphTrace;
      thought.result._visitedNodes = result._visitedNodes;
      // Step 5.45 parity with the standard path
      await this._applyFinalDecisionSafety(thought, input);

      if (this.currentChain) {
        this.currentChain.conclude(
          thought.result?.summary || 'Graph-based analysis complete',
          CONFIDENCE.LIKELY
        );
      }
    } catch (error) {
      thought.error = error.message;
      thought.result = { success: false, error: error.message };
      if (this.currentChain) {
        this.currentChain.conclude(`Error: ${error.message}`, CONFIDENCE.CERTAIN);
      }
    }

    thought.chainOfThought = this.currentChain?.generateTrace() || null;
    const reasonDuration = Date.now() - reasonStartTime;
    this.metricsCollector.recordExecution(this.agentId, reasonDuration, thought.result?.success !== false);
    await this.traceCollector.endTrace(traceId, { success: thought.result?.success !== false });

    this.thoughtLog.push(thought);
    this.currentChain = null;
    return thought;
  }

  // Analyze input and context — LLM-enhanced with structured prompts
  async think(input, context) {
    // Gather advisory context for the LLM
    let recentMemory = [];
    try {
      const mem = await this.memoryStore.getShortTerm(this.agentId, this.sessionId);
      recentMemory = (mem instanceof Promise ? await mem : mem).slice(0, 5);
    } catch (_) { /* memory retrieval failed */ }
    const patternMatches = this.checkPatterns(input);
    // Try dual retrieval (vector + TF-IDF)
    const queryText = typeof input === 'string' ? input : JSON.stringify(input).slice(0, 200);
    const domain = input?.domain || context?.domain || 'fraud';
    let knowledgeResults = [];
    try {
      knowledgeResults = await this.dualRetrieve(queryText, domain);
    } catch {
      // Knowledge retrieval failed, proceed without it
    }

    // Try LLM-enhanced thinking
    if (this.llmClient?.enabled) {
      try {
        const domainKnowledge = this.promptRegistry.getPrompts(this.getPromptKey(), 'think');
        const { system, user } = buildThinkPrompt({
          agentName: this.name,
          agentRole: this.role,
          input,
          recentMemory,
          knowledgeResults,
          patternMatches,
          tools: this.tools,
          domainKnowledge
        });

        const llmResult = await this.llmClient.complete(system, user);
        const parsed = parseLLMJson(llmResult?.content, null);

        if (parsed?.understanding) {
          return {
            ...parsed,
            relevantMemory: await this.retrieveRelevantMemory(input),
            availableTools: Array.from(this.tools.keys()),
            patternMatches,
            llmEnhanced: true
          };
        }
      } catch {
        // Fall through to hardcoded logic
      }
    }

    // Fallback: hardcoded analysis
    return {
      understanding: `Analyzing: ${JSON.stringify(input).slice(0, 200)}`,
      key_risks: [],
      confidence: 0.5,
      suggested_approach: 'default',
      relevantMemory: await this.retrieveRelevantMemory(input),
      availableTools: Array.from(this.tools.keys()),
      patternMatches
    };
  }

  // Create action plan — LLM selects tools with reasoning
  async plan(analysis, context) {
    // Gather long-term memory for lessons learned
    const queryText = analysis.understanding || JSON.stringify(context).slice(0, 200);
    let longTermMemory = [];
    try {
      longTermMemory = await this.memoryStore.queryLongTerm(this.agentId, queryText, 3) || [];
    } catch (_) { /* memory retrieval failed */ }

    // Try LLM-enhanced planning
    if (this.llmClient?.enabled) {
      try {
        const domainKnowledge = this.promptRegistry.getPrompts(this.getPromptKey(), 'plan');
        const { system, user } = buildPlanPrompt({
          agentName: this.name,
          agentRole: this.role,
          thinkResult: analysis,
          longTermMemory,
          tools: this.tools,
          input: context?.input || context,
          domainKnowledge
        });

        const llmResult = await this.llmClient.complete(system, user);
        const parsed = parseLLMJson(llmResult?.content, null);

        if (parsed?.actions?.length > 0) {
          // Dynamic tool discovery: try to find unknown tools via MCP
          for (const action of parsed.actions) {
            // allowToolDiscovery === false: a fixed-toolset subclass never asks the shared discovery service (no lookup, no cache write).
            if (!this.tools.has(action.tool) && this.allowToolDiscovery !== false) {
              try {
                const toolDiscovery = getToolDiscovery();
                const discovered = await toolDiscovery.discoverTools(action.tool);
                if (discovered.length > 0) {
                  this.registerTool(discovered[0].name, discovered[0].description, discovered[0].handler, { discovered: true });
                }
              } catch {
                // Discovery failed; tool will be filtered out below
              }
            }
          }

          // Validate tool names — only allow tools the agent actually has
          const validActions = parsed.actions
            .filter(a => this.tools.has(a.tool))
            .map(a => ({ type: a.tool, params: a.params || {}, rationale: a.rationale }));

          if (validActions.length > 0) {
            return {
              goal: parsed.goal || 'LLM-planned investigation',
              reasoning: parsed.reasoning || '',
              actions: validActions.slice(0, 10), // Guardrail: max 10 actions
              fallback: null,
              llmEnhanced: true
            };
          }
        }
      } catch {
        // Fall through to hardcoded logic
      }
    }

    // Fallback: generic analyze action
    return {
      goal: 'Process input and generate response',
      actions: [{ type: 'analyze', params: {} }],
      fallback: null
    };
  }

  // Execute an action
  async act(action) {
    if (!this.tools.has(action.type)) return { executed: false, reason: 'Unknown action type' };
    const tool = this.tools.get(action.type);
    const safety = getAgentSafetyHooks();
    if (!safety) return await tool.handler(action.params);

    const pre = await safety.beforeTool({ agentId: this.agentId, toolName: action.type, params: action.params, tool });
    if (!pre.allowed) {
      return { success: false, error: `Tool call denied by containment: ${pre.reason}`, reason: pre.reason, _containmentDenied: true };
    }
    const raw = await safety.runInToolContext({ agentId: this.agentId, toolName: action.type }, () => tool.handler(pre.params));
    const post = await safety.afterTool({ agentId: this.agentId, toolName: action.type, result: raw });
    return post.result;
  }

  /**
   * Determine whether the agent should re-plan after the ACT phase.
   * Returns true if more than 50% of action results failed and we haven't
   * already re-planned (max 1 re-plan cycle per reason() call).
   */
  shouldRePlan(actionResults) {
    if (this._replanCount >= 1) return false;
    if (!actionResults || actionResults.length === 0) return false;
    const failCount = actionResults.filter(a => a.result?.success === false).length;
    return failCount / actionResults.length > 0.5;
  }

  /**
   * Build a prompt pair for the LLM to generate a revised plan after failures.
   * @param {string} originalGoal - The original task/goal description
   * @param {Array} successes - Actions that succeeded
   * @param {Array} failures - Actions that failed
   * @returns {{ system: string, user: string }}
   */
  /**
   * @deprecated Use centralized buildRePlanPrompt from prompt-templates.js instead.
   * Kept for backward compatibility with any subclass overrides.
   */
  buildRePlanPrompt(originalGoal, successes, failures) {
    const domainKnowledge = this.promptRegistry.getPrompts(this.getPromptKey(), 'think');
    const toolList = formatToolCatalog(this.tools);
    return buildRePlanPrompt({
      agentName: this.name,
      agentRole: this.role,
      originalGoal,
      successes,
      failures,
      tools: toolList,
      domainKnowledge
    });
  }

  // Evaluate results — LLM synthesizes findings into risk assessment
  async observe(actions, context) {
    // Try LLM-enhanced observation
    if (this.llmClient?.enabled) {
      try {
        const domainKnowledge = this.promptRegistry.getPrompts(this.getPromptKey(), 'observe');
        const { system, user } = buildObservePrompt({
          agentName: this.name,
          agentRole: this.role,
          actions,
          input: context?.input || context,
          domainKnowledge
        });

        const llmResult = await this.llmClient.complete(system, user);
        const parsed = parseLLMJson(llmResult?.content, null);

        if (parsed?.summary) {
          return {
            success: true,
            summary: parsed.summary,
            riskScore: parsed.risk_score,
            recommendation: { action: parsed.recommendation, confidence: parsed.confidence, reason: parsed.reasoning },
            decision: parsed.recommendation,
            confidence: parsed.confidence,
            key_findings: parsed.key_findings || [],
            actions,
            llmEnhanced: true
          };
        }
      } catch {
        // Fall through to hardcoded logic
      }
    }

    // Fallback: rule-based observation
    return {
      success: actions.every(a => a.result?.success !== false),
      summary: `Completed ${actions.length} actions`,
      actions
    };
  }

  /**
   * Reflect on proposed decision — LLM-enhanced with rule-based fallback.
   * Catches contradictions, overconfidence, and reasoning errors before policy check.
   */
  async reflect(observation, actions, input, _context) {
    // LLM-enhanced reflection
    if (this.llmClient?.enabled) {
      try {
        const domainKnowledge = this.promptRegistry.getPrompts(this.getPromptKey(), 'reflect');
        const proposedDecision = observation?.recommendation || { action: observation?.decision, reason: observation?.summary };
        const { system, user } = buildReflectPrompt({
          agentName: this.name,
          agentRole: this.role,
          input,
          evidence: actions,
          proposedDecision,
          riskScore: observation?.riskScore || observation?.overallRisk?.score,
          confidence: observation?.confidence,
          domainKnowledge
        });

        const llmResult = await this.llmClient.complete(system, user);
        const parsed = parseLLMJson(llmResult?.content, null);

        if (parsed) {
          return {
            shouldRevise: parsed.shouldRevise || false,
            revisedAction: parsed.revisedAction || null,
            revisedConfidence: parsed.revisedConfidence || null,
            concerns: parsed.concerns || [],
            contraArgument: parsed.contraArgument || '',
            reflectionConfidence: parsed.reflectionConfidence || 0.5,
            llmEnhanced: true
          };
        }
      } catch {
        // Fall through to rule-based reflection
      }
    }

    // Hardcoded fallback: mechanical contradiction checks
    return this._ruleBasedReflection(observation, actions);
  }

  /**
   * Rule-based reflection fallback — works without LLM.
   * Checks for evidence contradictions, confidence mismatches, and alignment issues.
   */
  _ruleBasedReflection(observation, actions) {
    const concerns = [];
    const decision = observation?.recommendation?.action || observation?.decision;
    const riskScore = observation?.riskScore || observation?.overallRisk?.score || 0;
    const confidence = observation?.confidence || 0;

    // 1. Evidence contradiction: count approve vs reject signals
    const safeActions = Array.isArray(actions) ? actions : [];
    const toolResults = safeActions.map(a => a.result).filter(Boolean);
    let approveSignals = 0;
    let rejectSignals = 0;
    for (const r of toolResults) {
      if (r.success === false) rejectSignals++;
      else approveSignals++;
      if (r.data?.riskLevel === 'HIGH' || r.data?.riskLevel === 'CRITICAL') rejectSignals++;
      if (r.data?.riskLevel === 'LOW') approveSignals++;
      if (r.data?.verified === true) approveSignals++;
      if (r.data?.verified === false) rejectSignals++;
      if (r.data?.matched === true || r.data?.onWatchlist === true) rejectSignals++;
    }
    const totalSignals = approveSignals + rejectSignals;
    if (totalSignals > 0) {
      const disagreement = Math.min(approveSignals, rejectSignals) / totalSignals;
      if (disagreement > 0.3) {
        concerns.push(`Evidence is contradictory: ${approveSignals} approve signals vs ${rejectSignals} reject signals`);
      }
    }

    // 2. Confidence-evidence mismatch
    const toolsRun = safeActions.length;
    if (confidence > 0.8 && toolsRun < 3) {
      concerns.push(`High confidence (${confidence}) with only ${toolsRun} tools executed — potentially overconfident`);
    }

    // 3. Risk score vs decision alignment
    if (riskScore > 60 && decision === 'APPROVE') {
      concerns.push(`Risk score ${riskScore} is elevated but decision is APPROVE`);
    }
    if (riskScore < 20 && (decision === 'REJECT' || decision === 'BLOCK')) {
      concerns.push(`Risk score ${riskScore} is low but decision is ${decision}`);
    }

    // 4. Tool failures
    const failedTools = actions.filter(a => a.result?.success === false);
    if (failedTools.length > 0) {
      concerns.push(`${failedTools.length} tool(s) failed: ${failedTools.map(a => a.action?.type).join(', ')} — incomplete evidence`);
    }

    // Only recommend revision if 2+ concerns
    const shouldRevise = concerns.length >= 2;
    let revisedAction = null;
    if (shouldRevise && riskScore > 60 && decision === 'APPROVE') {
      revisedAction = 'REVIEW';
    } else if (shouldRevise && riskScore < 20 && decision === 'REJECT') {
      revisedAction = 'REVIEW';
    }

    return {
      shouldRevise,
      revisedAction,
      revisedConfidence: shouldRevise ? Math.min(confidence, 0.6) : null,
      concerns,
      contraArgument: concerns.length > 0 ? concerns[0] : 'No significant concerns found.',
      reflectionConfidence: 0.7,
      llmEnhanced: false
    };
  }

  /**
   * Determine if the investigation should go deeper with a follow-up round.
   * Returns true when evidence is thin and uncertainty is high.
   */
  _shouldDeepenInvestigation(thought, reflection) {
    const confidence = thought.result?.confidence || 0;
    const riskScore = thought.result?.riskScore || thought.result?.overallRisk?.score || 0;
    const toolResults = thought.actions.filter(a => a.result?.data);
    const concerns = reflection?.concerns?.length || 0;

    // Genuinely uncertain (low confidence)
    if (confidence < 0.5 && toolResults.length > 0) return true;

    // Many unresolved concerns from reflection
    if (concerns >= 3) return true;

    // High risk but thin evidence
    if (riskScore > 70 && toolResults.length < 3) return true;

    // Reflection explicitly mentions missing evidence
    if (reflection?.contraArgument && /missing|incomplete|insufficient/i.test(reflection.contraArgument)) return true;

    return false;
  }

  /**
   * Generate a follow-up plan based on round 1 findings and reflection concerns.
   * Uses LLM if available, otherwise picks tools not yet used.
   */
  async _planFollowUp(thought, reflection, _context) {
    // Identify tools already used
    const usedTools = new Set(thought.actions.map(a => a.action?.type).filter(Boolean));
    const availableTools = Array.from(this.tools.keys()).filter(t => !usedTools.has(t));

    // Try LLM-enhanced follow-up planning
    if (this.llmClient?.enabled && availableTools.length > 0) {
      try {
        const toolList = availableTools.map(t => {
          const tool = this.tools.get(t);
          return `- ${t}: ${tool.description || 'No description'}`;
        }).join('\n');

        const system = `You are a fraud investigation agent planning a follow-up investigation round.
Round 1 raised concerns that need deeper analysis. Select 1-3 additional tools to gather more evidence.
Return ONLY valid JSON: {"actions": [{"tool": "tool_name", "params": {}, "rationale": "why"}]}`;

        const user = `Round 1 findings: ${thought.result?.summary || 'No summary'}
Concerns: ${(reflection?.concerns || []).join('; ')}
Risk score: ${thought.result?.riskScore || 'unknown'}
Confidence: ${thought.result?.confidence || 'unknown'}

Available tools (not yet used):
${toolList}

Select follow-up tools to investigate the concerns.`;

        const llmResult = await this.llmClient.complete(system, user);
        const parsed = parseLLMJson(llmResult?.content, null);
        if (parsed?.actions?.length > 0) {
          const validActions = parsed.actions
            .filter(a => this.tools.has(a.tool))
            .slice(0, 3)
            .map(a => ({ type: a.tool, params: a.params || {}, rationale: a.rationale }));
          if (validActions.length > 0) {
            return { actions: validActions };
          }
        }
      } catch {
        // Fall through to heuristic
      }
    }

    // Heuristic fallback: pick up to 2 unused tools
    const fallbackActions = availableTools.slice(0, 2).map(t => ({
      type: t,
      params: {},
      rationale: 'Follow-up investigation with unused tool'
    }));

    return { actions: fallbackActions };
  }

  // Memory management — enhanced with long-term insights
  updateMemory(thought) {
    // Add to short-term memory
    this.memory.shortTerm.push({
      timestamp: thought.timestamp,
      summary: thought.result?.summary || 'Action completed',
      key_facts: this.extractKeyFacts(thought)
    });

    // Trim short-term memory if needed
    if (this.memory.shortTerm.length > this.maxMemorySize) {
      const removed = this.memory.shortTerm.shift();
      this.consolidateToLongTerm(removed);
    }

    // Persist to short-term memory store (fire-and-forget for async backends like Mem0)
    Promise.resolve(this.memoryStore.saveShortTerm(this.agentId, this.sessionId, {
      timestamp: thought.timestamp,
      type: thought.actions?.[0]?.action?.type || 'reasoning',
      summary: thought.result?.summary || 'Action completed',
      key_facts: this.extractKeyFacts(thought),
      success: thought.result?.success
    })).catch(() => {});

    // Save structured insight to long-term memory
    const decision = this._actionIn(thought.result);
    if (decision) {
      const riskScore = thought.result?.overallRisk?.score || thought.result?.riskScore || 0;
      const isUnusual = (decision === 'APPROVE' && riskScore > 50) || (decision === 'REJECT' && riskScore < 30);
      const importance = isUnusual ? 0.8 : (riskScore > 70 ? 0.6 : 0.4);

      this._guardMemoryWrite('long_term', {
        decision,
        riskScore,
        summary: thought.result?.summary || '',
        actionCount: thought.actions?.length || 0,
        wasUnusual: isUnusual,
        timestamp: thought.timestamp
      }).then(payload => payload && this.memoryStore.saveLongTerm(this.agentId, 'insight', payload, importance))
        .catch(() => {});
    }

    // Save temporal fact if entity ID present in context (fire-and-forget)
    if (this.temporalMemory && decision) {
      const entityId = thought.result?.sellerId || thought.result?.transactionId
        || thought.result?.entityId || null;
      if (entityId) {
        const entityType = thought.result?.sellerId ? 'seller'
          : thought.result?.transactionId ? 'transaction' : 'entity';
        try {
          this._guardMemoryWrite('temporal', {
            text: `${decision}: ${thought.result?.summary || ''}`,
            confidence: thought.result?.confidence || 0.5,
            riskScore: thought.result?.overallRisk?.score || thought.result?.riskScore || 0,
          }).then(payload => payload && this.temporalMemory.saveTemporalFact(entityId, entityType, payload, { agentId: this.agentId }))
            .catch(() => {});
        } catch (_) { /* fire-and-forget */ }
      }
    }

    // Periodically consolidate pattern memory (every 20 decisions)
    if (this.thoughtLog.length % 20 === 0 && this.thoughtLog.length > 0) {
      const topPatterns = this.patternMemory.getTopPatterns(50);
      Promise.resolve(this.memoryStore.consolidatePatterns(this.agentId, topPatterns)).catch(() => {});
    }
  }

  async retrieveRelevantMemory(input) {
    const inputStr = JSON.stringify(input).toLowerCase();
    // Check in-memory first (fast)
    const inMemory = this.memory.shortTerm
      .filter(m => JSON.stringify(m).toLowerCase().includes(inputStr.slice(0, 50)))
      .slice(-5);
    // Query persistent long-term memory (properly awaited for async backends like Mem0)
    let longTerm = [];
    try {
      longTerm = await this.memoryStore.queryLongTerm(this.agentId, inputStr.slice(0, 100), 3) || [];
    } catch (_) { /* memory retrieval failed */ }

    // Include temporal history if available
    let temporal = [];
    if (this.temporalMemory) {
      const entityId = input?.sellerId || input?.transactionId || input?.entityId || null;
      if (entityId) {
        try {
          temporal = await this.temporalMemory.queryTemporalHistory(entityId, inputStr.slice(0, 100), 5) || [];
        } catch (_) { /* temporal unavailable */ }
      }
    }

    const safety = getAgentSafetyHooks();
    if (safety) {
      return {
        recent: inMemory,
        learned: await safety.labelRetrieved({ agentId: this.agentId, items: longTerm }),
        temporal: await safety.labelRetrieved({ agentId: this.agentId, items: temporal })
      };
    }
    return { recent: inMemory, learned: longTerm, temporal };
  }

  /**
   * Dual retrieval: Pinecone vector search + TF-IDF knowledge base.
   * Returns merged, deduplicated results with source tags.
   */
  async dualRetrieve(query, domain) {
    const results = [];

    // Map domain to namespace
    const domainToNamespace = {
      'onboarding': 'onboarding-knowledge',
      'transaction': 'fraud-cases',
      'transactions': 'fraud-cases',
      'fraud': 'fraud-cases',
      'risk': 'risk-patterns'
    };
    const vectorNamespace = domainToNamespace[domain] || 'fraud-cases';
    const tfidfNamespace = {
      'onboarding': 'onboarding',
      'transaction': 'transactions',
      'transactions': 'transactions',
      'fraud': 'transactions',
      'risk': 'risk-events'
    }[domain] || 'transactions';

    // 1. Vector search via factory (routes to Pinecone/Qdrant/ChromaDB/Weaviate)
    try {
      const { vectorSearch } = await import('./vector-backend.js');
      const vectorResults = await vectorSearch(vectorNamespace, query, 5);
      for (const r of vectorResults) {
        results.push({
          text: r.metadata?.text || r.text,
          _score: r.score,
          _source: 'vector',
          ...r.metadata
        });
      }
    } catch {
      // Vector search unavailable
    }

    // 2. TF-IDF knowledge base search
    try {
      const knowledgeBase = getKnowledgeBase();
      const tfidfResults = await knowledgeBase.searchKnowledge(tfidfNamespace, query, {}, 5);
      for (const r of tfidfResults) {
        // Deduplicate: skip if similar text already in results
        const isDuplicate = results.some(existing =>
          existing.text && r.text && existing.text.slice(0, 80) === r.text.slice(0, 80)
        );
        if (!isDuplicate) {
          results.push({ ...r, _source: 'tfidf' });
        }
      }
    } catch {
      // TF-IDF search failed
    }

    // Sort by score descending, take top 5
    const top = results
      .sort((a, b) => (b._score || 0) - (a._score || 0))
      .slice(0, 5);
    const safety = getAgentSafetyHooks();
    return safety ? await safety.labelRetrieved({ agentId: this.agentId, items: top }) : top;
  }

  /**
   * Write decision back to knowledge base and Pinecone.
   * Called after observe() in the reason() loop.
   */
  async writeBackKnowledge(input, result) {
    const decision = this._actionIn(result);
    if (!decision) return;

    const domain = input?.domain || 'transactions';
    const namespace = {
      'onboarding': 'onboarding',
      'transaction': 'transactions',
      'transactions': 'transactions',
      'fraud': 'transactions',
      'risk': 'risk-events'
    }[domain] || 'decisions';

    const text = `Decision: ${decision}. ${result?.summary || ''}. Risk: ${result?.riskScore || result?.overallRisk?.score || 'unknown'}.`;
    let knowledgeEntry = {
      text,
      category: domain,
      sellerId: input?.sellerId || null,
      domain,
      outcome: decision === 'APPROVE' ? 'legitimate' : decision === 'REJECT' || decision === 'BLOCK' ? 'fraud' : 'pending',
      riskScore: result?.riskScore || result?.overallRisk?.score || null,
      source: this.agentId,
      timestamp: new Date().toISOString()
    };
    const safety = getAgentSafetyHooks();
    if (safety) {
      const check = await safety.checkMemoryWrite({ agentId: this.agentId, kind: 'knowledge', content: text, trust: TRUST.UNTRUSTED });
      if (!check.allowed) return;
      knowledgeEntry = safety.stampProvenance(knowledgeEntry, { agentId: this.agentId, trust: TRUST.UNTRUSTED, verdictId: check.verdict?.verdictId || null });
    }

    // Write to local knowledge base
    try {
      const knowledgeBase = getKnowledgeBase();
      knowledgeBase.addKnowledge(namespace, [knowledgeEntry]);
    } catch {
      // Local KB write failed — not critical
    }

    // Write to vector backend via factory (routes to Pinecone/Qdrant/ChromaDB/Weaviate)
    try {
      const { vectorIngest } = await import('./vector-backend.js');
      const vectorNamespace = {
        'onboarding': 'onboarding-knowledge',
        'transactions': 'fraud-cases',
        'risk-events': 'risk-patterns'
      }[namespace] || 'fraud-cases';

      // Vector metadata must be flat: no nested _provenance object.
      const { _provenance, ...flatEntry } = knowledgeEntry;
      const metadata = _provenance
        ? {
            ...flatEntry,
            provenanceTrust: _provenance.trust ?? null,
            provenanceAgentId: _provenance.agentId ?? null,
            provenanceVerdictId: _provenance.verdictId ?? null
          }
        : flatEntry;
      await vectorIngest(vectorNamespace, [{
        id: `decision-${Date.now()}`,
        text,
        metadata
      }]);
    } catch {
      // Vector ingest failed — not critical
    }
  }

  /**
   * Handle outcome feedback — update patterns, memory, and knowledge base.
   * Called when agent:outcome:received event fires for this agent's decision.
   */
  handleOutcomeFeedback(payload) {
    if (!this._servicesReady) {
      console.warn(`[${this.agentId}] Outcome feedback received before services initialized, skipping`);
      return;
    }

    const { decisionId, originalDecision, outcome, wasCorrect } = payload;

    // 1. Update pattern memory feedback (provideFeedback finally gets called!)
    if (this.memory.working._lastPatternIds) {
      for (const patternId of this.memory.working._lastPatternIds) {
        this.patternMemory.provideFeedback(patternId, outcome, wasCorrect === true);
      }
    }

    // 2. Record outcome in threshold manager
    this.thresholdManager.recordOutcome(
      this.agentId,
      originalDecision.action,
      outcome,
      originalDecision.riskScore
    );

    // 3. Save outcome to long-term memory
    const importance = wasCorrect === false ? 0.8 : 0.5;
    const type = wasCorrect === false ? 'correction' : 'insight';
    this._guardMemoryWrite('long_term', {
      decisionId,
      originalAction: originalDecision.action,
      originalRiskScore: originalDecision.riskScore,
      outcome,
      wasCorrect,
      lesson: wasCorrect === false
        ? `Decision ${originalDecision.action} at risk ${originalDecision.riskScore} was WRONG (outcome: ${outcome})`
        : `Decision ${originalDecision.action} at risk ${originalDecision.riskScore} was correct (outcome: ${outcome})`,
      timestamp: new Date().toISOString()
    }, TRUST.TRUSTED).then(payload => payload && this.memoryStore.saveLongTerm(this.agentId, type, payload, importance))
      .catch(() => {});

    // 4. Emit feedback event
    this.emitEvent('agent:feedback:processed', {
      agentId: this.agentId,
      decisionId,
      outcome,
      wasCorrect
    });

    // 5. Record in confidence calibrator
    try {
      const calibrator = getConfidenceCalibrator();
      calibrator.recordPrediction(
        decisionId,
        originalDecision?.confidence || 0.5,
        wasCorrect
      );
    } catch {
      // Calibrator not available
    }
  }

  extractKeyFacts(thought) {
    return {
      input_type: typeof thought.input,
      actions_taken: thought.actions.length,
      success: thought.result?.success
    };
  }

  /**
   * Safety: memory_write checkpoint. Resolves to the provenance-stamped
   * payload, or null when the write is refused.
   */
  async _guardMemoryWrite(kind, payload, trust = TRUST.UNTRUSTED) {
    const safety = getAgentSafetyHooks();
    if (!safety) return payload;
    const check = await safety.checkMemoryWrite({ agentId: this.agentId, kind, content: payload, trust });
    if (!check.allowed) return null;
    return safety.stampProvenance(payload, { agentId: this.agentId, trust, verdictId: check.verdict?.verdictId || null });
  }

  consolidateToLongTerm(memory) {
    // Store important patterns in long-term memory
    const key = `memory_${Date.now()}`;
    this.memory.longTerm.set(key, memory);

    // Also persist to long-term memory store (fire-and-forget for async backends)
    this._guardMemoryWrite('long_term', { ...memory, consolidatedAt: new Date().toISOString() })
      .then(payload => payload && this.memoryStore.saveLongTerm(this.agentId, 'insight', payload, 0.5))
      .catch(() => {});
  }

  // ============================================================================
  // PATTERN LEARNING
  // ============================================================================

  /**
   * Check pattern memory for similar cases
   */
  checkPatterns(input) {
    const features = this.extractFeaturesForPatternMatching(input);
    return this.patternMemory.matchPatterns(features);
  }

  /**
   * Extract features for pattern matching
   */
  extractFeaturesForPatternMatching(input) {
    // Override in specialized agents for better feature extraction
    return {
      inputType: typeof input,
      hasAmount: 'amount' in (input || {}),
      hasTransaction: 'transactionId' in (input || {}),
      alertType: input?.alertType || 'unknown'
    };
  }

  /**
   * Learn from successful results
   */
  learnFromResult(input, result) {
    if (!result?.success) return;

    const features = this.extractFeaturesForPatternMatching(input);
    const outcome = this.determineOutcome(result);

    if (outcome) {
      this.patternMemory.learnPattern({
        type: PATTERN_TYPES.FRAUD_INDICATOR,
        features,
        outcome,
        confidence: result.confidence || CONFIDENCE_LEVELS.MEDIUM,
        source: this.agentId
      });
    }
  }

  /**
   * Determine outcome for pattern learning
   */
  determineOutcome(result) {
    if (result?.recommendation?.action === 'BLOCK') return 'FRAUD_CONFIRMED';
    if (result?.recommendation?.action === 'APPROVE') return 'LEGITIMATE_CONFIRMED';
    if (result?.recommendation?.action === 'REVIEW') return 'SUSPICIOUS';
    return null;
  }

  // ============================================================================
  // INTER-AGENT COMMUNICATION
  // ============================================================================

  /**
   * Request help from another agent
   * @param {string} capability - The capability needed
   * @param {Object} task - The task to perform
   * @param {Object} context - Additional context
   */
  async requestHelp(capability, task, context = {}) {
    this.emitEvent('agent:action:start', {
      agentId: this.agentId,
      action: 'request_help',
      capability
    });

    try {
      const response = await this.messenger.requestHelp({
        from: this.agentId,
        capability,
        task,
        context,
        priority: PRIORITY.HIGH
      });

      this.emitEvent('agent:action:complete', {
        agentId: this.agentId,
        action: 'request_help',
        success: response?.content?.success
      });

      return response?.content?.result;
    } catch (error) {
      this.emitEvent('agent:action:complete', {
        agentId: this.agentId,
        action: 'request_help',
        success: false,
        error: error.message
      });
      return null;
    }
  }

  /**
   * Handle incoming messages from other agents
   */
  async handleMessage(message) {
    if (message.type === MESSAGE_TYPES.HELP_REQUEST) {
      return this.handleHelpRequest(message);
    }

    if (message.type === MESSAGE_TYPES.TASK_DELEGATION) {
      return this.handleTaskDelegation(message);
    }

    if (message.type === MESSAGE_TYPES.INFORMATION_SHARE) {
      return this.handleInformationShare(message);
    }

    // Default: process as regular input
    return this.reason(message.content);
  }

  /**
   * Handle help request from another agent
   */
  async handleHelpRequest(message) {
    const { capability, task, context } = message.content;

    // Check if we have the capability
    if (!this.capabilities.includes(capability)) {
      await this.messenger.respondToHelp({
        correlationId: message.correlationId,
        from: this.agentId,
        result: null,
        success: false,
        error: `Agent does not have capability: ${capability}`
      });
      return;
    }

    // Execute the task
    try {
      const result = await this.reason(task, { ...context, fromAgent: message.from });

      await this.messenger.respondToHelp({
        correlationId: message.correlationId,
        from: this.agentId,
        result: result.result,
        success: true
      });
    } catch (error) {
      await this.messenger.respondToHelp({
        correlationId: message.correlationId,
        from: this.agentId,
        result: null,
        success: false,
        error: error.message
      });
    }
  }

  /**
   * Handle task delegation
   */
  async handleTaskDelegation(message) {
    const { task, input, context } = message.content;
    return this.reason(input, { ...context, delegatedTask: task, fromAgent: message.from });
  }

  /**
   * Handle information sharing
   */
  handleInformationShare(message) {
    const { topic, data } = message.content;

    // Store in working memory
    this.memory.working[topic] = {
      data,
      from: message.from,
      receivedAt: new Date().toISOString()
    };

    return { received: true };
  }

  /**
   * Share information with other agents
   */
  async shareInformation(topic, data, targetAgentId = null) {
    if (targetAgentId) {
      return this.messenger.send({
        from: this.agentId,
        to: targetAgentId,
        type: MESSAGE_TYPES.INFORMATION_SHARE,
        content: { topic, data }
      });
    }

    // Broadcast to all
    return this.messenger.broadcast({
      from: this.agentId,
      content: { topic, data }
    });
  }

  /**
   * Delegate a subtask to another agent
   */
  async delegate(targetAgentId, subtask) {
    this.emitEvent('agent:action:start', {
      agentId: this.agentId,
      action: 'delegate',
      target: targetAgentId
    });

    try {
      const result = await this.messenger.delegateTask({
        from: this.agentId,
        to: targetAgentId,
        task: subtask.task || 'delegated_task',
        input: subtask,
        context: { delegatedFrom: this.agentId }
      });

      this.emitEvent('agent:action:complete', {
        agentId: this.agentId,
        action: 'delegate',
        success: true
      });

      return result;
    } catch (error) {
      this.emitEvent('agent:action:complete', {
        agentId: this.agentId,
        action: 'delegate',
        success: false,
        error: error.message
      });
      return null;
    }
  }

  // ============================================================================
  // CHAIN OF THOUGHT HELPERS
  // ============================================================================

  /**
   * Add observation to current chain of thought
   */
  addObservation(observation, data = {}) {
    if (this.currentChain) {
      this.currentChain.observe(observation, data);
    }
  }

  /**
   * Add hypothesis to current chain of thought
   */
  addHypothesis(hypothesis, confidence = CONFIDENCE.POSSIBLE) {
    if (this.currentChain) {
      return this.currentChain.hypothesize(hypothesis, confidence);
    }
    return null;
  }

  /**
   * Add evidence to current chain of thought
   */
  addEvidence(evidence, supports = [], contradicts = []) {
    if (this.currentChain) {
      return this.currentChain.recordEvidence(evidence, supports, contradicts);
    }
    return null;
  }

  // ============================================================================
  // EVENT EMISSION
  // ============================================================================

  /**
   * Emit an event to the event bus
   */
  /**
   * Summarize a tool result into a human-readable string for the flow viewer.
   */
  _summarizeToolResult(toolName, data) {
    if (!data) return 'No data returned';
    try {
      switch (toolName) {
        case 'verify_email':
          return `Email ${data.valid ? 'valid' : 'invalid'}${data.disposable ? ' (disposable)' : ''}${data.reputation ? `, reputation: ${data.reputation}` : ''}`;
        case 'check_ip_reputation':
          return `IP ${data.country || '??'}${data.proxy ? ' PROXY' : ''}${data.hosting ? ' HOSTING' : ''}${data.riskScore != null ? `, risk: ${data.riskScore}` : ''}`;
        case 'verify_identity':
          return `${data.documentType || 'Document'} format ${data.formatValid || data.valid ? 'valid' : 'invalid'}${data.confidence ? `, confidence: ${(data.confidence * 100).toFixed(0)}%` : ''}`;
        case 'verify_business':
          return `Business ${data.found || data.verified ? 'found' : 'not found'}${data.companyName ? `: ${data.companyName}` : ''}${data.status ? `, status: ${data.status}` : ''}`;
        case 'verify_address':
          return `Address ${data.valid || data.found ? 'verified' : 'not verified'}${data.formattedAddress ? `: ${data.formattedAddress.slice(0, 60)}` : ''}`;
        case 'screen_watchlist':
          return `${data.matched ? 'MATCH FOUND' : 'No matches'}${data.ofacMatches?.length ? ` (${data.ofacMatches.length} OFAC)` : ''}${data.forumSpamResult?.found ? ' + forum spam' : ''}`;
        case 'check_fraud_databases':
          return `${data.found ? 'FOUND in fraud DB' : 'Clean'}${data.riskScore != null ? `, risk: ${data.riskScore}` : ''}`;
        case 'verify_bank_account':
          return `Routing ${data.routingValid ? 'valid' : 'invalid'}${data.bankName ? ` (${data.bankName})` : ''}${data.mismatch ? ' MISMATCH' : ''}`;
        case 'check_financial_history':
          return `Financial risk: ${data.riskLevel || 'unknown'}${data.score != null ? `, score: ${data.score}` : ''}`;
        case 'analyze_business_category':
          return `Category risk: ${data.riskLevel || 'unknown'}${data.riskScore != null ? ` (${data.riskScore})` : ''}`;
        case 'check_duplicates':
          return `${data.duplicatesFound || data.matches?.length ? `${data.matches?.length || 0} duplicate(s) found` : 'No duplicates'}`;
        case 'run_ml_inference':
          return `ML score: ${data.mlScore?.toFixed(3) || '?'} → ${data.mlDecision || '?'} (${data.modelVersion || 'v?'}, ${data.latencyMs?.toFixed(1) || '?'}ms, ${data.featureCount || '?'} features)`;
        case 'ingest_to_data_pipeline':
          return `Published to ${data.topic || 'pipeline'} [partition=${data.partition ?? '?'}, offset=${data.offset ?? '?'}]`;
        case 'get_seller_features':
          return `Profile: ${data.sellerProfile?.exists !== false ? 'found' : 'none'}, ML features: ${data.onboardingFeatures?.exists !== false ? 'found' : 'none'}, Network: ${data.networkRisk?.exists !== false ? 'found' : 'none'}`;
        default:
          return data.summary || JSON.stringify(data).slice(0, 100);
      }
    } catch {
      return 'Result processed';
    }
  }

  emitEvent(eventType, data) {
    if (eventBus) {
      eventBus.publish(eventType, {
        ...data,
        ...(this._correlationId ? { correlationId: this._correlationId } : {}),
        timestamp: new Date().toISOString()
      });
    }
  }

  /**
   * Sanitize input for event emission (remove sensitive data)
   */
  sanitizeInput(input) {
    if (!input) return input;

    const sanitized = { ...input };
    const sensitiveFields = ['password', 'ssn', 'cardNumber', 'cvv', 'pin'];

    for (const field of sensitiveFields) {
      if (field in sanitized) {
        sanitized[field] = '***REDACTED***';
      }
    }

    return sanitized;
  }

  // ============================================================================
  // AGENT STATE
  // ============================================================================

  /**
   * Get agent state
   */
  getState() {
    return {
      agentId: this.agentId,
      name: this.name,
      role: this.role,
      status: this.status,
      capabilities: this.capabilities,
      tools: Array.from(this.tools.keys()),
      memorySize: {
        shortTerm: this.memory.shortTerm.length,
        longTerm: this.memory.longTerm.size
      },
      currentTask: this.currentTask,
      thoughtLogSize: this.thoughtLog.length,
      patternStats: this.patternMemory.getStats(),
      llmEnabled: this.llmClient?.enabled || false
    };
  }

  // ============================================================================
  // COLLABORATION INTERFACE (Legacy)
  // ============================================================================

  async receiveMessage(fromAgent, message) {
    return await this.reason({
      type: 'agent_message',
      from: fromAgent,
      message
    });
  }

  async sendMessage(toAgent, message) {
    return {
      from: this.agentId,
      to: toAgent.agentId,
      message,
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Interrupt reasoning mid-flight (human-in-the-loop).
   * Saves current state and returns a resumption token.
   */
  async interruptReasoning(traceId, reason = 'human_review') {
    const checkpoint = getReasoningCheckpoint();
    const current = await checkpoint.load(traceId);
    if (!current) return { success: false, error: 'No active reasoning session found' };

    await checkpoint.save(traceId, this.agentId, `interrupted_at_${current.phase}`, {
      ...current.state,
      interruptedAt: new Date().toISOString(),
      interruptReason: reason,
    });

    return {
      success: true,
      resumeToken: traceId,
      interruptedPhase: current.phase,
      savedAt: current.savedAt,
    };
  }

  /**
   * Resume reasoning from a checkpoint (human-in-the-loop).
   * Loads saved state and continues from where it left off.
   */
  async resumeReasoning(resumeToken, humanFeedback = null) {
    const checkpoint = getReasoningCheckpoint();
    const saved = await checkpoint.load(resumeToken);
    if (!saved) return { success: false, error: 'No checkpoint found for resume token' };

    await checkpoint.clear(resumeToken);

    return this.reason(saved.state.input || {}, {
      resumed: true,
      resumeToken,
      humanFeedback,
      previousPhase: saved.phase,
    });
  }
}

export default BaseAgent;
