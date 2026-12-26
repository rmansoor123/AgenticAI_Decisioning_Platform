// backend/agents/core/decision-shape.js
/**
 * `thought.result.decision` is a text in most agents and an object ({ action, confidence, reason, ... }) in some. A later step that
 * changes the action writes a text. An agent whose caller needs the object asks for it with `decisionActions` (base-agent.js).
 */

export const actionOf = (decision) => (decision !== null && typeof decision === 'object' ? decision.action : decision);

/**
 * The decision with a new action. A text, or no decision, gives a text. An object stays one: its reason and confidence belonged to the old
 * action, so they are replaced; the confidence is null when the step that made the change states none. The same action again is no change:
 * only a stated confidence is taken over.
 * @param {{ by: string, reason?: string, confidence?: number }} change by: the step, e.g. 'reflection'
 */
export function changeDecision(prior, action, { by, reason, confidence = null }) {
  if (prior === null || typeof prior !== 'object') return action;
  if (prior.action === action) return { ...prior, confidence: confidence ?? prior.confidence };
  const { reasoning: _old, ...rest } = prior;
  return { ...rest, action, originalAction: prior.action, changedBy: by, confidence, reason: reason || `Changed from ${prior.action} to ${action} by ${by}` };
}
