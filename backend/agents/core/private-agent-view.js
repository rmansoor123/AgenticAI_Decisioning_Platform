// backend/agents/core/private-agent-view.js
/**
 * Domain-neutral views for agent runs whose inputs must not reach open channels (plan P2 ruling 12; generalised from the
 * module-private helpers the ATO-2 final fix added to its agent, which keeps its own copy). An agent that serves such runs
 * publishes only privateEventPayload(...) on its event bus and wraps its trace collector and decision logger with
 * scopeAware(...) so they record a code-only view. Nothing here knows a domain: the caller injects the input view.
 */
import { inPrivateScope } from './private-scope.js';

const TOOL_OR_CODE_RE = /^[a-z0-9_]{1,64}$|^[A-Z_]{1,20}$/;
const DECISION_RE = /^[A-Z_]{1,20}$/;
export const PRIVATE_EVENT_FIELDS = Object.freeze({
  agentId: (v) => typeof v === 'string' && TOOL_OR_CODE_RE.test(v),
  step: (v) => typeof v === 'string' && /^[A-Z_]{1,20}$/.test(v),
  action: (v) => typeof v === 'string' && TOOL_OR_CODE_RE.test(v),
  decision: (v) => typeof v === 'string' && DECISION_RE.test(v),
  success: (v) => typeof v === 'boolean',
  llmEnhanced: (v) => typeof v === 'boolean',
  actionCount: Number.isFinite,
  toolCount: Number.isFinite,
  investigationRound: Number.isFinite,
  patternMatches: Number.isFinite,
  latencyMs: Number.isFinite
});

/** The whitelisted event payload: mode + the fields above that have the declared kind; everything else is dropped. */
export function privateEventPayload(data, mode) {
  const out = { mode };
  for (const [k, ok] of Object.entries(PRIVATE_EVENT_FIELDS)) if (data && ok(data[k])) out[k] = data[k];
  return out;
}

/** A proxy that swaps the named methods for their private versions while `when()` holds; everything else passes through. */
export function scopeAware(target, privateMethods, { when = inPrivateScope } = {}) {
  return new Proxy(target, {
    get(t, k) {
      if (when() && Object.hasOwn(privateMethods, k)) return (...args) => privateMethods[k](t, ...args);
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    }
  });
}

const scalarsOnly = (o) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => typeof v === 'boolean' || Number.isFinite(v)));
const decisionCode = (d) => { const a = d && typeof d === 'object' ? d.action : d; return typeof a === 'string' && DECISION_RE.test(a) ? a : null; };

/** Trace collector methods recording the injected input view, spans without params, results reduced to scalars. */
export const privateTraceMethods = (inputView) => Object.freeze({
  startTrace: (t, traceId, agentId, input) => t.startTrace(traceId, agentId, inputView(input)),
  startSpan: (t, traceId, spanName, _data) => t.startSpan(traceId, spanName, {}),
  endSpan: (t, traceId, spanName, result) => t.endSpan(traceId, spanName, scalarsOnly(result)),
  endTrace: (t, traceId, result) => t.endTrace(traceId, { success: result?.success !== false })
});

/** Decision logger method recording the decision code, the injected input view and the action count only. */
export const privateDecisionMethods = (inputView) => Object.freeze({
  logDecision: (t, agentId, decision, context, _reasoning) => t.logDecision(agentId, decisionCode(decision), { input: inputView(context?.input), actionCount: Number.isFinite(context?.actionCount) ? context.actionCount : null }, '')
});
