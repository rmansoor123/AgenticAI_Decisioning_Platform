// backend/services/kya/__tests__/helpers/commerce-rows.js — what the observer of Task 4 will see of a commerce plan: one
// kya_behaviour-like row per verified checkout Payments would score, made from the payment and issuer events the simulator
// would send. For checking the simulated data only.
import { createKeyedHasher } from '../../../../agents/core/agent-identity/hashing.js';
import { createRunContext } from '../../simulator/runner.js';
import { paymentEventFor, issuerEventFor, paymentOf } from '../../simulator/payment-event.js';
import { checkoutIdFor } from '../../ids.js';
import { letterIdFor } from '../../../../agents/core/agent-identity/ids.js';

export const ANCHOR = Date.parse('2026-12-21T12:00:00.000Z');
const DAY_MS = 86400000;
const hasher = createKeyedHasher('cd'.repeat(32));

/** -> { row, label, step, event, issuer } per checkout, in time order. */
export function observedOf(plan, anchorMs = ANCHOR) {
  const ctx = createRunContext(plan);
  const labelOf = new Map(plan.labels.map(l => [l.stepId, l]));
  const enrolledAt = new Map(plan.steps.filter(s => s.kind === 'enroll').map(s => [s.principal, s.atMs]));
  return plan.steps.filter(s => s.kind === 'checkout' && s.currency === 'USD' && ['benign', 'malicious_operator'].includes(labelOf.get(s.stepId).class)).map((step) => {
    const n = Number(step.stepId.slice(2));
    const principal = plan.world.principals[step.principal];
    const nowMs = anchorMs + step.atMs;
    const checkoutId = checkoutIdFor(letterIdFor('KRQ-', `${plan.runId}:${n}`));
    const payment = paymentOf(plan, step);
    const event = paymentEventFor({ runId: plan.runId, principal, checkout: step, n, nowMs, payment });
    const issuer = issuerEventFor({ runId: plan.runId, principalId: principal.principalId, checkoutId, n, nowMs, payment });
    const row = {
      checkoutId, ts: event.ts, operatorId: ctx.operatorIdOf(plan.world.agents[step.agent].operator), agentId: ctx.agentIdOf(step.agent), amountCents: step.amountCents,
      resale: event.items.resaleClass === 'high', principalNew: step.atMs - enrolledAt.get(step.principal) < DAY_MS, declined: issuer.decision === 'declined', runId: plan.runId, simulated: true,
      principalKey: hasher.hash('principal', principal.principalId), instrumentKey: hasher.hash('instrument', event.card.fingerprint), deviceKey: hasher.hash('device', event.device.fingerprint),
      destinationKey: hasher.hash('destination', event.shipping.hash), issuerRangeKey: hasher.hash('issuer_range', event.card.bin), counterpartyKey: hasher.hash('counterparty', event.merchantId),
      promoKey: step.promoCode ? hasher.hash('promo', step.promoCode) : null
    };
    return { row, label: labelOf.get(step.stepId), step, event, issuer };
  });
}
