// backend/services/ato/simulator/step-up-responder.js
/**
 * Simulator-side step-up responder (R5; spec §5): answers a platform step-up challenge the way the actor behind the event
 * would. It knows the actor from the plan's ground-truth labels (simulator code: may read labels). Detection code only
 * ever receives { outcome, delayMs }; the delay is drawn from the same distribution for every actor (no timing leak).
 *   legitimate seller: passes ~98 % | SIM-swap attacker: controls the phone, passes SMS only | phisher: fails ~90 %
 *   MFA-fatigue: the victim already approved after N push prompts during the attack's login, so a push step-up passes and
 *   any other method fails | session hijacker: holds a cookie, not a factor, fails ~95 % | credential stuffing: never passes.
 * Used by unit tests and the in-process enforced-posture evaluation only; the live gateway wires no responder (ATO-2
 * ruling 9). The actor is resolved by the challenged event id (labels list the attacker's events; a hijacked victim's
 * own login is unlabelled and is answered as legitimate).
 */
import { hashInt } from './rng.js';

export const RESPONDER_RULES = Object.freeze({ legitPassRate: 0.98, phishingFailRate: 0.9, hijackFailRate: 0.95, responseDelayMs: Object.freeze([5000, 40000]) });

export function createStepUpResponder({ labels, seed = 0 }) {
  const actorOf = new Map();
  for (const l of labels || []) for (const id of l.eventIds || []) actorOf.set(id, l.attackType);
  const unit = (key) => (hashInt(`responder:${seed}:${key}`) % 1000000) / 1000000;
  const [lo, hi] = RESPONDER_RULES.responseDelayMs;
  return {
    respond(challenge) {
      const actor = actorOf.get(challenge.eventId) ?? null;
      const roll = unit(`roll:${challenge.challengeId}`);
      const delayMs = lo + Math.floor(unit(`delay:${challenge.challengeId}`) * (hi - lo));
      let pass;
      if (actor === null) pass = roll < RESPONDER_RULES.legitPassRate;
      else if (actor === 'sim_swap') pass = challenge.method === 'sms';
      else if (actor === 'phishing' || actor === 'takeover_ring') pass = roll >= RESPONDER_RULES.phishingFailRate;
      else if (actor === 'mfa_fatigue') pass = challenge.method === 'push';
      else if (actor === 'session_hijack') pass = roll >= RESPONDER_RULES.hijackFailRate;
      else pass = false;   // credential stuffing and anything unknown
      return { outcome: pass ? 'PASSED' : 'FAILED', delayMs };
    }
  };
}
