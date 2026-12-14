// backend/agents/core/account-security/infra-edges.js — constants only (no imports; F5, final fix minor 2).
/** Which account -> infrastructure edge each auth event type contributes, per infrastructure kind. Defined ONCE: the
 *  real-time counters (infra-counters.js) and the graph job's edge extraction (campaign detection) both read it, so the two
 *  can never seed on different evidence. A blocked event contributes nothing (each reader applies that rule). Whether an
 *  edge counts toward a seed is the campaign config's `seeds.<kind>.edges` (e.g. an ip 'login' edge is recorded in the
 *  graph but is not an ip seed edge in ato-campaign-v1). */
export const INFRA_EDGE_OF = Object.freeze({
  LOGIN_FAILED: Object.freeze({ ip: 'fail', asn: 'fail', device: 'fail' }),
  LOGIN_SUCCESS: Object.freeze({ ip: 'login', device: 'login' }),
  BANK_CHANGED: Object.freeze({ bank: 'bank' }),
  PAYOUT_REQUESTED: Object.freeze({ bank: 'payout' })
});
