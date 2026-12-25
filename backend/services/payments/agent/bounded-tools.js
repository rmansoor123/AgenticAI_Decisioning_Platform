// backend/services/payments/agent/bounded-tools.js — the seven PAYMENT_RISK manifest tools, re-implemented over the current
// review's context (plan P2 ruling 12): no table scan, no id, the legacy result shapes payment-risk-agent's analyzeEvidence
// reads (cardTestingDetected, binAttackDetected, stolenCardPattern, repeatedFailures, predominantlyVirtual, ...). Counts
// come from the scoring-time features; there is no card-number data, so sequential-number checks are always false.
import { currentReview } from './review-context.js';

export const BOUNDED_TOOL_NAMES = Object.freeze(['detect_card_testing', 'detect_bin_attack', 'check_stolen_card_velocity', 'detect_3ds_bypass', 'check_virtual_card_velocity', 'search_knowledge_base', 'retrieve_memory']);
const level = (r) => (r >= 50 ? 'CRITICAL' : r >= 30 ? 'HIGH' : r >= 15 ? 'MEDIUM' : 'LOW');
const n = (v) => (typeof v === 'number' ? v : 0);
const NO_CONTEXT = Object.freeze({ success: false, error: 'no_review_context' });
const withReview = (fn) => async () => { const r = currentReview(); return r ? fn(r.counts) : { ...NO_CONTEXT }; };

export function boundedTools() {
  return [
    ['detect_card_testing', 'Small-amount checkouts and distinct cards on this checkout\'s device (counts from scoring time)', withReview((c) => {
      const small = n(c.small_device_h1); const cards = n(c.device_cards_h24);
      const cardTestingDetected = small >= 3 && cards >= 2; const aggressiveProbing = small >= 10;
      const riskScore = Math.min((cardTestingDetected ? 40 : 0) + (aggressiveProbing ? 30 : 0) + (cards > 5 ? 20 : 0), 90);
      return { success: true, data: { microTransactions: small, uniqueCards: cards, cardTestingDetected, aggressiveProbing, riskScore, riskLevel: level(riskScore) } };
    })],
    ['detect_bin_attack', 'Small-amount checkouts in this checkout\'s BIN in 15 minutes (count from scoring time)', withReview((c) => {
      const binSmall = n(c.bin_small_m15);
      const binAttackDetected = binSmall >= 5; const highVolumeAttack = binSmall >= 20;
      const riskScore = Math.min((binAttackDetected ? 35 : 0) + (highVolumeAttack ? 25 : 0), 90);
      return { success: true, data: { binSmallCheckouts: binSmall, binAttackDetected, highVolumeAttack, sequentialDetected: false, riskScore, riskLevel: level(riskScore) } };
    })],
    ['check_stolen_card_velocity', 'Devices per card, card velocity and country mismatches (from scoring time)', withReview((c) => {
      const devices = n(c.card_devices_d7); const velocity = n(c.card_velocity_h1);
      const multipleCards = devices >= 3;
      const geoMismatch = c.bin_ip_country === 'mismatch' || c.ship_bill_mismatch === 'cross_border';
      const stolenCardPattern = multipleCards && geoMismatch; const highCardVelocity = velocity >= 5;
      const riskScore = Math.min((stolenCardPattern ? 40 : 0) + (highCardVelocity ? 25 : 0), 90);
      return { success: true, data: { devicesPerCard: devices, cardVelocity: velocity, multipleCards, geoMismatch, stolenCardPattern, highCardVelocity, riskScore, riskLevel: level(riskScore) } };
    })],
    ['detect_3ds_bypass', 'Failed or abandoned 3-D Secure on this card in 7 days (count from scoring time)', withReview((c) => {
      const failures = n(c.three_ds_failed_card_d7);
      const repeatedFailures = failures >= 2;
      const riskScore = repeatedFailures ? 30 : 0;
      return { success: true, data: { threeDsFailures: failures, bypassAttempted: false, repeatedFailures, mitAbuse: false, riskScore, riskLevel: level(riskScore) } };
    })],
    ['check_virtual_card_velocity', 'Prepaid card use and its velocity (from scoring time)', withReview((c) => {
      const predominantlyVirtual = c.card_type === 'prepaid';
      const highVirtualVolume = predominantlyVirtual && n(c.card_velocity_h1) >= 3;
      const riskScore = (highVirtualVolume ? 35 : predominantlyVirtual ? 25 : 0);
      return { success: true, data: { predominantlyVirtual, highVirtualVolume, highVirtualAmount: false, riskScore, riskLevel: level(riskScore) } };
    })],
    ['search_knowledge_base', 'Not used for grey-zone checkout reviews (no shared knowledge read)', async () => ({ success: true, data: { results: [], count: 0 } })],
    ['retrieve_memory', 'Not used for grey-zone checkout reviews (no long-term memory read)', async () => ({ success: true, data: { memories: [], count: 0 } })]
  ];
}
