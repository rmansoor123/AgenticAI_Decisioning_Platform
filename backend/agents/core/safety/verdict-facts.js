// backend/agents/core/safety/verdict-facts.js
/** What a verdict says beyond its action: who judged, and what was really found. */
import { capByMode, mostSevere } from './constants.js';
import { isHostedModelName } from '../local-model-client.js';

/** The layers that ask a language model which can be a local one. */
export const MODEL_LAYERS = Object.freeze(new Set(['moderation', 'llama_guard', 'llm_judge', 'grounding']));
/** Of those, the ones whose thresholds were set with an OpenAI model. */
const CALIBRATED_WITH_OPENAI = new Set(['moderation', 'llm_judge', 'grounding']);

/** The action without the raise of fail-closed policies: a check that failed or was late says nothing about the person checked. */
export function judgedAction(verdict) {
  if (verdict?.judgedAction) return verdict.judgedAction;   // told by the event of a late verdict
  const results = verdict?.policyResults ?? [];
  if (!results.some(r => r.failClosed)) return verdict?.action ?? 'allow';
  return mostSevere(results.map(r => (r.failClosed ? capByMode(r.wouldBe, r.effectiveMode) : r.effective)));
}

/** True when a verdict asks for a human only because checks are missing. What a shadow policy found is a finding too. */
export function hasNoFinding(verdict) {
  if (!verdict || verdict.quarantined) return false;
  const judged = judgedAction(verdict);
  const missing = verdict.partial || verdict.unjudged || judged !== verdict.action || (verdict.policyResults ?? []).some(r => r.failClosed);
  return Boolean(missing) && judged === 'allow' && (verdict.wouldBeAction ?? 'allow') === 'allow' && !(verdict.policyResults ?? []).some(r => r.wouldBe && r.wouldBe !== 'allow');
}

/** A layer entry of an answer without calibration; a local model name is enough (`a+b`: two models answered). */
export const uncalibratedLayer = (entry) => Boolean(entry?.uncalibrated
  || (entry?.model && CALIBRATED_WITH_OPENAI.has(entry.name) && String(entry.model).split('+').some(m => !isHostedModelName(m))));

/** Did a local, not calibrated model take part in this policy result? */
export const isUncalibrated = (verdict, result) => Boolean(result?.uncalibrated
  || (verdict?.layers ?? []).some(l => uncalibratedLayer(l) && Object.hasOwn(result?.layerScores ?? {}, l.name)));
