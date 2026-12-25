// backend/evaluation/kya/friendly-fraud/paired-decision.js
/** The with / without comparison (plan K4 ruling 15). No issuer rule about mandates exists anywhere else in the repository:
 *  `recognition` is an ASSUMPTION of this report (how far an issuer would credit agent evidence), swept, never tuned. */
import { evidenceStrength, agentEvidenceVerdict } from '../../../agents/core/payment-risk/representment.js';

export const RECOGNITION_LEVELS = Object.freeze([0, 0.25, 0.5, 1]);
/** One dispute, both arms, one roll: the arms differ only in what the packet cites. */
export function pairedDecision({ disputeId, facts, category, baseCites, agentCites, weights, recognition, rollOf, winProbabilityOf }) {
  const strength = evidenceStrength({ facts, citedIds: baseCites, category, weights });
  const supports = agentEvidenceVerdict(facts, [...baseCites, ...agentCites]) === 'supports';
  const withStrength = supports ? Math.min(1, strength + recognition) : strength;
  const roll = rollOf(disputeId);
  const arm = (s) => { const p = winProbabilityOf(s); return { p, won: roll < p }; };
  return { without: arm(strength), with: arm(withStrength), supports };
}
