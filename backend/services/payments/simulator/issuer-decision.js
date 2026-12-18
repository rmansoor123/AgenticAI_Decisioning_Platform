// backend/services/payments/simulator/issuer-decision.js
/**
 * The SIMULATED issuer's representment decision (spec §7 "from evidence strength plus a seeded random factor"; plan P3
 * ruling 7). Injected by the gateway (server.js) like ATO-3's simulated identity verifier, so production modules never import
 * the simulator. Mechanism only: strength = the evidence weights of the favorable stored facts the SUBMITTED packet cites
 * (recomputed here; never a value the analyst sends), p(win) = min(max, base + slope x strength), roll = a uniform number
 * from sha256("issuer-decision:v1:" + disputeId); won iff roll < p(win). Simulated disputes only. Never reads ground truth.
 */
import { createHash } from 'crypto';
import { evidenceStrength } from '../../../agents/core/payment-risk/representment.js';
import { EVIDENCE_WEIGHTS } from '../disputes/evidence-config.js';

export const ISSUER_DECISION_MODEL = Object.freeze({ version: 'sim-issuer-decision-v1', base: 0.05, slope: 0.85, max: 0.9 });
export const decisionRoll = (disputeId) => parseInt(createHash('sha256').update(`issuer-decision:v1:${disputeId}`).digest('hex').slice(0, 12), 16) / 2 ** 48;
export const winProbability = (strength, m = ISSUER_DECISION_MODEL) => Math.min(m.max, m.base + m.slope * Math.max(0, Math.min(1, Number(strength) || 0)));

export function createSimulatedIssuerDecider({ model = ISSUER_DECISION_MODEL, weights = EVIDENCE_WEIGHTS } = {}) {
  return {
    model: model.version,
    decide({ dispute, evidence }) {
      if (dispute?.simulated !== true || !dispute.submission || !Array.isArray(evidence?.facts)) return null;
      const strength = evidenceStrength({ facts: evidence.facts, citedIds: new Set(dispute.submission.citedFactIds || []), category: dispute.reasonCategory, weights });
      const roll = decisionRoll(dispute.disputeId);
      return { outcome: roll < winProbability(strength, model) ? 'won' : 'lost', strength, roll: Math.round(roll * 1e4) / 1e4, model: model.version };
    }
  };
}
