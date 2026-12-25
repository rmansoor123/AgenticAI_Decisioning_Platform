// backend/services/kya/__tests__/helpers/plan-pins.js — hashes of everything a K1 or K2 run is made of: the plan, every request
// body and header it would send, and the payment events of its checkouts.
import { createHash } from 'crypto';
import { planRun } from '../../simulator/plan.js';
import { planK2Run } from '../../simulator/plan-k2.js';
import { simRunIdFor } from '../../simulator/ids.js';
import { createRunContext, requestFor } from '../../simulator/runner.js';
import { paymentEventFor, issuerEventFor } from '../../simulator/payment-event.js';
import { checkoutIdFor } from '../../ids.js';

const START = Date.parse('2026-12-21T12:00:00.000Z');
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);

/** Every request the plan would send, with one mandate id for every mandate. */
export function requestsOf(plan) {
  const ctx = createRunContext(plan);
  for (const s of plan.steps) if (s.kind === 'submit_mandate') ctx.mandateIds.set(s.mandate, 'KMD-AAAAAAAAAAAAAAAA');
  const out = [];
  for (const step of plan.steps) {
    const request = requestFor(step, ctx, { origin: 'http://localhost:3001', nowMs: START + step.atMs, toTime: (at) => START + at });
    if (!request || request.skipped) continue;
    ctx.sent.set(step.stepId, request);
    out.push({ step, request });
  }
  return out;
}
function eventsOf(plan) {
  return plan.steps.filter(s => s.kind === 'checkout').flatMap((s) => {
    const n = Number(s.stepId.slice(2));
    const principal = plan.world.principals[s.principal];
    const nowMs = START + s.atMs;
    return [paymentEventFor({ runId: plan.runId, principal, checkout: s, n, nowMs }), issuerEventFor({ runId: plan.runId, principalId: principal.principalId, checkoutId: checkoutIdFor('KRQ-AAAAAAAAAAAAAAAA'), n, nowMs })];
  });
}
export function pinsOf(seed, profile) {
  const plan = (profile === 'k2' ? planK2Run : planRun)({ runId: simRunIdFor(seed, START), seed });
  return { plan: digest(plan), requests: digest(requestsOf(plan).map(({ request: r }) => [r.path, r.headers, r.body?.toString('utf8') ?? null])), events: digest(eventsOf(plan)) };
}
