// backend/services/payments/scoring.js — the payments wiring of the scoring core: the ACTIVE versioned weights file (in
// agents/core/payment-risk/weights/, plan P1 ruling 10) and the scorer handed to ingestion. A bad file carries a code
// (ENOENT, weights_parse, weights_schema); boot loads this module lazily, so it never stops the gateway.
import { readFileSync } from 'fs';
import { validateWeights } from '../../agents/core/payment-risk/scorer.js';
import { scoreCheckout } from '../../agents/core/payment-risk/score-event.js';

// Switched by Task 10 only when the held-out targets are met (plan ruling 16).
export const ACTIVE_WEIGHTS_FILE = 'pay-weights-v1.json';
export const weightsUrl = (file) => new URL(`../../agents/core/payment-risk/weights/${file}`, import.meta.url);

export function loadPaymentsWeights(url = weightsUrl(ACTIVE_WEIGHTS_FILE)) {
  const text = readFileSync(url, 'utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { throw Object.assign(new Error('weights file is not valid JSON', { cause: err }), { code: 'weights_parse' }); }
  try { return Object.freeze(validateWeights(parsed)); } catch (err) { throw Object.assign(err, { code: 'weights_schema' }); }
}
export const PAYMENTS_WEIGHTS = loadPaymentsWeights();

export function createPaymentsScorer({ weights = PAYMENTS_WEIGHTS } = {}) {
  return { weights, score: (event, history, transient) => scoreCheckout({ event, history, transient, weights }) };
}
