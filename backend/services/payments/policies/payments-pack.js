// backend/services/payments/policies/payments-pack.js
/**
 * Payments domain pack v1 (spec §6; plan P2 rulings 2-4): the four checkout-friction action policies. All start in shadow
 * and are registered at boot by register-pack.js right after initSafety (the bootstrap's pack path: mergePacks, then
 * registry.register); an existing row is never overwritten (the registry upgrades only by packVersion, never a mode). They are NOT content policies: their
 * scope names a checkpoint ('payment_action') and a content type ('checkout_event') that no engine.check() call uses, so no
 * cascade layer, verdict or paid call runs for them. The registry serves their mode, version history, promotion gates and
 * mode-change audit. The executor (services/payments/executor.js) reads mode and version: shadow records the would-have
 * action, flag records and audits, escalate queues the checkout for manual review (recorded, no case-queue write in P2),
 * block executes the action on the simulated checkout (payments tables only). Promotions are the user's.
 */
export const PAYMENTS_ACTION_CHECKPOINT = 'payment_action';
export const PAYMENTS_CONTENT_TYPE = 'checkout_event';
export const PAYMENTS_POLICY_IDS = Object.freeze({ THREE_DS: 'TS-PAY-3DS', DECLINE: 'TS-PAY-DECLINE', VELOCITY_HOLD: 'TS-PAY-VELOCITY-HOLD', REVIEW: 'TS-PAY-REVIEW' });
const PACK_VERSION = 1;
const scope = () => ({ checkpoints: [PAYMENTS_ACTION_CHECKPOINT], contentTypes: [PAYMENTS_CONTENT_TYPE] });
const base = { category: 'payment_fraud', layers: ['rules'], severity: 'high', mode: 'shadow', packVersion: PACK_VERSION, owner: 'payments-risk', automaticAtBlock: true };

export const PAYMENTS_POLICIES = Object.freeze([
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.THREE_DS, name: 'Payments 3-D Secure challenge', action: 'require_3ds', scope: scope(),
    description: 'Require a 3-D Secure challenge for a checkout whose effective band is grey.',
    constitution: 'Action policy (not a content policy). Fires on a checkout whose effective payments band (deterministic score, raised only by the grey-zone agent) is grey and whose amount reaches the configured minimum. At block the simulated checkout is marked challenge_required; a passed challenge shifts fraud liability to the issuer.'
  },
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.DECLINE, name: 'Payments decline', action: 'decline', scope: scope(),
    description: 'Decline a checkout whose deterministic band is critical.',
    constitution: 'Action policy (not a content policy). Fires on a checkout whose deterministic payments band is critical (the agent never produces critical). At block the simulated checkout is marked declined.'
  },
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.VELOCITY_HOLD, name: 'Payments velocity hold', action: 'velocity_hold', scope: scope(),
    description: 'Time-boxed hold on a card fingerprint, device key or BIN after a velocity trigger; later checkouts on a held target are held.',
    constitution: 'Action policy (not a content policy). Fires when a velocity feature reaches its configured threshold (cards per device, small-amount checkouts per BIN, fraud-class declines per card) and on a checkout that touches an active hold. The hold names its target kind and expires by event time. At block the triggering hold is placed and matching later checkouts are marked held.'
  },
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.REVIEW, name: 'Payments manual review', action: 'manual_review', scope: scope(),
    description: 'Send the order to manual review before fulfilment when the effective band is high.',
    constitution: 'Action policy (not a content policy). Fires on a checkout whose effective payments band is high (deterministic, or grey raised to high by the grey-zone agent). At block the simulated checkout is marked review_required.'
  }
].map(p => Object.freeze(p)));

/** action -> policy id (one policy per action; defined once, F5). */
export const POLICY_BY_ACTION = Object.freeze(Object.fromEntries(PAYMENTS_POLICIES.map(p => [p.action, p.policyId])));

export const PAYMENTS_PACK = Object.freeze({ name: 'payments', policies: PAYMENTS_POLICIES, detectors: {} });
