// backend/services/kya/behaviour/constants.js — K3 wiring constants, defined once (plan K3 Task 1).
export const K3_ID_PREFIXES = Object.freeze({ behaviour: 'KBV-', campaign: 'KFM-', reputationEvent: 'KRE-' });
/** The fields of a K3 row that hold a keyed hash, and the hash kind (hashing.js) each must be. */
export const KEY_FIELD_KINDS = Object.freeze({
  principalKey: 'principal', instrumentKey: 'instrument', deviceKey: 'device', destinationKey: 'destination',
  issuerRangeKey: 'issuer_range', promoKey: 'promo', counterpartyKey: 'counterparty'
});
