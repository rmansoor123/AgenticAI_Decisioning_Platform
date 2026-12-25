// backend/services/payments/simulator/issuer.js — the issuer simulator (ruling 13). The outcome depends ONLY on the card's
// state, the holder relation (owner or impostor), the amount and the card's issuing country: never on a pattern or label.
// Strong customer authentication: SCA countries require 3-D Secure above $30; elsewhere issuers ask for it on half of the
// checkouts above $500. Liability shifts when the cardholder was authenticated (frictionless or challenge passed).
import { SCA_COUNTRIES } from '../bins.js';
import { LIABILITY_SHIFT_OUTCOMES } from '../../../agents/core/payment-risk/vocabulary.js';

export const CARD_STATES = Object.freeze(['valid', 'invalid', 'expired', 'cvv_mismatch', 'reported_lost', 'insufficient', 'do_not_honor']);
const STATE_CODE = Object.freeze({ invalid: '14', expired: '54', cvv_mismatch: 'N7', insufficient: '51', do_not_honor: '05' });
export const OWNER_3DS = Object.freeze([['frictionless', 70], ['challenge_passed', 25], ['abandoned', 4], ['challenge_failed', 1]]);
export const IMPOSTOR_3DS = Object.freeze([['frictionless', 15], ['challenge_passed', 5], ['abandoned', 35], ['challenge_failed', 45]]);
const declined = (responseCode) => ({ decision: 'declined', responseCode, threeDS: 'not_attempted', liabilityShift: false });

export function issuerOutcome(rng, { state, cardCountry, amount, holder }) {
  if (!CARD_STATES.includes(state)) throw new Error(`unknown card state: ${state}`);
  if (state === 'reported_lost') return declined(rng.pick(['41', '43']));
  if (STATE_CODE[state]) return declined(STATE_CODE[state]);
  const sca = SCA_COUNTRIES.includes(cardCountry) && amount > 30;
  const asked = sca || (amount > 500 && rng.chance(0.5));
  const threeDS = asked ? rng.weighted(holder === 'owner' ? OWNER_3DS : IMPOSTOR_3DS) : 'not_attempted';
  if (threeDS === 'abandoned' || threeDS === 'challenge_failed') return { decision: 'not_authorized', responseCode: null, threeDS, liabilityShift: false };
  const liabilityShift = LIABILITY_SHIFT_OUTCOMES.includes(threeDS);
  const issuerCheck = holder === 'owner' ? 0.005 : (amount > 300 ? 0.2 : 0.05);   // the issuer's own fraud model (code 59)
  if (rng.chance(issuerCheck)) return { decision: 'declined', responseCode: '59', threeDS, liabilityShift };
  return { decision: 'approved', responseCode: '00', threeDS, liabilityShift };
}
