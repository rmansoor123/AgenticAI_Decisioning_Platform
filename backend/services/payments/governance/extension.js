// backend/services/payments/governance/extension.js — the payments governance extension (plan P4 R6): coverage, controls,
// notes, the payments fairness scope and the pay-risk-v1 card, handed to trust-safety by the gateway (composition root), so
// trust-safety never imports services/payments. The model card is served only through the governance cards route (A22).
import { PAYMENTS_CONTROLS, PAYMENTS_COVERAGE, PAYMENTS_NOTES } from './coverage-payments.js';
import { loadPaymentsChecks, PAYMENTS_FAIRNESS_RATES, PAYMENTS_FAIRNESS_DIMENSIONS } from './fairness-source.js';
import { paymentsModelCards } from '../model/card.js';
import { PAYMENTS_MODEL_POLICY_ID } from '../policies/payments-pack.js';
import { killSwitchOn } from '../../ato/constants.js';

export const paymentsGovernanceExtension = Object.freeze({
  name: 'payments',
  coverage: PAYMENTS_COVERAGE,
  controls: PAYMENTS_CONTROLS,
  notes: PAYMENTS_NOTES,
  fairnessScope: Object.freeze({ scope: 'payments', load: loadPaymentsChecks, rates: PAYMENTS_FAIRNESS_RATES, dimensions: PAYMENTS_FAIRNESS_DIMENSIONS, subjectLabel: 'buyers' }),
  /** The card's status follows the live TS-PAY-MODEL mode in the registry; the kill switch (or unreadable controls) forces shadow. */
  modelCards: ({ registry, controls } = {}) => paymentsModelCards({ policyMode: registry?.get?.(PAYMENTS_MODEL_POLICY_ID)?.mode ?? 'unknown', forcedShadow: killSwitchOn(controls) })
});
