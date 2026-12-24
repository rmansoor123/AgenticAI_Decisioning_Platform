// backend/services/kya/simulator/runner.js — plays a plan through the REAL ingress over HTTP (plan K1 R10, ruling 19). The
// same code runs live (real clock, the gateway at KYA_INGRESS_ORIGIN, Postgres, Redis) and offline (evaluation/kya/replay.js:
// a virtual clock shared with an in-process verifier). Enrolment runs in process (the platform's account system has no route);
// the analyst decisions go through the analyst API (admin token + reviewer tokens). Every request step yields one outcome
// { stepId, status, verdict, codes, requestId, ref, ms, lagMs, lagLimitMs } — or { skipped: <code> } when a precondition from an
// earlier step is missing. outcomeProblem() says which outcomes cannot be scored (the evaluation then refuses to report:
// incomplete). Private keys never leave this process.
import { lagLimitMs } from './plan.js';
import { deriveKeyPair } from './keys.js';
import { nonceFor } from './ids.js';
import { signedRequest, principalStatementRequest, signMandate } from './agent-client.js';
import { operatorIdFor, agentIdFor, keyRefFor, credentialIdFor } from '../ids.js';

const iso = (ms) => new Date(ms).toISOString();

export function createRunContext(plan) {
  const keys = new Map();
  const key = (label) => { if (!keys.has(label)) keys.set(label, deriveKeyPair(plan.runId, label)); return keys.get(label); };
  const operatorIdOf = (opOrdinal) => operatorIdFor(key(plan.world.operators[opOrdinal].rootKeyLabel).keyid);
  const agentIdOf = (agentOrdinal) => { const a = plan.world.agents[agentOrdinal]; return agentIdFor(operatorIdOf(a.operator), a.agentRef); };
  const credentialIdOf = (p) => credentialIdFor(key(plan.world.principals[p].credentialLabel).keyid);
  return { plan, key, operatorIdOf, agentIdOf, keyRefOf: (label) => keyRefFor(key(label).keyid), credentialIdOf, mandateIds: new Map(), sent: new Map(), outcomes: [] };
}

const HTTP_VERDICT = { 200: 'verified', 403: 'unverified', 401: 'invalid' };
/** How an outcome was answered: a verdict that fits its HTTP status, `refused` (the body parser's 413), or null for anything
 *  else (a rate limit, a gateway error, a page of another server): such an answer is no evidence either way. */
export function answerClass(o) {
  if (o.status === 413) return o.codes?.includes('body_too_large') ? 'refused' : null;
  return Object.hasOwn(HTTP_VERDICT, o.status) && HTTP_VERDICT[o.status] === o.verdict ? o.verdict : null;
}
/** Why an outcome cannot be scored (a code), or null. A late step is one of these: its answer may come from the lag. */
export function outcomeProblem(o) {
  if (!o) return 'missing';
  if (o.skipped) return o.skipped;
  if (o.error || o.status === 0) return o.error || 'transport_error';
  if (answerClass(o) === null) return `answer_unexpected_${o.status}`;
  if (!Number.isFinite(o.lagMs) || !Number.isFinite(o.lagLimitMs)) return 'lag_unrecorded';
  return o.lagMs >= o.lagLimitMs ? 'lag_exceeded' : null;
}

function mandateSpec(plan, principal, mandateKey) {
  return plan.world.principals[principal].mandates.find(m => m.key === mandateKey);
}

/** The request of one step at nowMs (or null for in-process / analyst steps). `toTime` maps plan offsets to clock ms. */
export function requestFor(step, ctx, { origin, nowMs, toTime }) {
  const { plan } = ctx;
  const n = Number(step.stepId.slice(2));
  const nonce = nonceFor(plan.runId, n);
  const agentOp = (a) => ctx.operatorIdOf(plan.world.agents[a].operator);
  const signed = (fields) => signedRequest({ origin, runId: plan.runId, nowMs, nonce, ...fields });
  const op = (o) => ({ operatorId: ctx.operatorIdOf(o), signer: ctx.key(plan.world.operators[o].rootKeyLabel) });
  switch (step.kind) {
    case 'apply': {
      const o = plan.world.operators[step.operator];
      return signed({ method: 'POST', path: '/api/kya/agent/operators/apply', body: { ...o.application, rootKey: ctx.key(o.rootKeyLabel).publicJwk }, ...op(step.operator) });
    }
    case 'register_agent': {
      const a = plan.world.agents[step.agent];
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/agents`, body: { agentRef: a.agentRef, purpose: a.purpose, categories: a.categories }, ...op(a.operator) });
    }
    case 'register_key': {
      const a = plan.world.agents[step.agent];
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/agents/${ctx.agentIdOf(step.agent)}/keys`, body: { publicKey: ctx.key(step.key).publicJwk, validTo: iso(toTime(step.atMs + step.validForMs)) }, ...op(a.operator) });
    }
    case 'rotate_key': {
      const a = plan.world.agents[step.agent];
      const overlapSec = Math.max(1, Math.ceil((toTime(step.atMs + step.overlapMs) - toTime(step.atMs)) / 1000));
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/keys/${ctx.keyRefOf(step.from)}/rotate`, body: { newPublicKey: ctx.key(step.to).publicJwk, validTo: iso(toTime(step.atMs + step.validForMs)), overlapSec }, ...op(a.operator) });
    }
    case 'revoke_key': {
      const a = plan.world.agents[step.agent];
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/keys/${ctx.keyRefOf(step.key)}/revoke`, body: { reasonCode: 'key_retired' }, ...op(a.operator) });
    }
    case 'submit_mandate': {
      const m = mandateSpec(plan, step.principal, step.mandate);
      const doc = { v: 1, credentialId: ctx.credentialIdOf(step.principal), agentId: ctx.agentIdOf(step.agent), currency: m.currency, perPurchaseCapCents: m.perPurchaseCapCents, cumulativeCapCents: m.cumulativeCapCents,
        ...(m.categories ? { categories: m.categories } : {}), ...(m.counterparties ? { counterparties: m.counterparties } : {}), issuedAt: iso(nowMs), expiresAt: iso(nowMs + m.lifetimeDays * 86400000), nonce: nonceFor(plan.runId, n, 'mandate') };
      const principalKey = ctx.key(plan.world.principals[step.principal].credentialLabel);
      return signed({ method: 'POST', path: '/api/kya/agent/mandates', body: { mandate: doc, principalSignature: signMandate(doc, principalKey) }, operatorId: agentOp(step.agent), signer: ctx.key(step.key) });
    }
    case 'revoke_mandate': {
      const mandateId = ctx.mandateIds.get(step.mandate);
      if (!mandateId) return { skipped: 'mandate_missing' };
      const statement = { v: 1, mandateId, credentialId: ctx.credentialIdOf(step.principal), revokedAt: iso(nowMs), nonce: nonceFor(plan.runId, n, 'revoke') };
      return principalStatementRequest({ path: `/api/kya/agent/mandates/${mandateId}/revoke`, statement, principalKey: ctx.key(plan.world.principals[step.principal].credentialLabel), runId: plan.runId });
    }
    case 'whoami':
    case 'checkout':
    case 'checkout_raw': {
      const signer = ctx.key(step.signWith ?? step.key);
      const claimed = ctx.key(step.key);
      const swapTo = step.swapTo ? ctx.key(step.swapTo) : null;
      if (step.kind === 'whoami') return signed({ method: 'GET', path: '/api/kya/agent/whoami', operatorId: agentOp(step.agent), signer, claimed, skewSec: step.skewSec ?? 0, variant: step.variant ?? null, swapTo });
      const mandateId = ctx.mandateIds.get(step.mandate);
      if (!mandateId) return { skipped: 'mandate_missing' };
      const body = { mandateId, checkoutRef: step.checkoutRef, amountCents: step.amountCents, currency: step.currency, counterparty: step.counterparty, category: step.category,
        ...(step.variant === 'oversize_body' ? { pad: 'x'.repeat(20000) } : {}) };
      return signed({ method: 'POST', path: '/api/kya/agent/checkout', body, operatorId: agentOp(step.agent), signer, claimed, skewSec: step.skewSec ?? 0, variant: step.variant ?? null, swapTo });
    }
    case 'replay': {
      const prev = ctx.sent.get(step.of);
      return prev ?? { skipped: 'replay_source_missing' };
    }
    default: return null;
  }
}

/**
 * clock: { now() -> ms, until(ms) -> Promise } (live: real time + sleep; offline: a virtual clock that jumps).
 * analyst: { review(operatorId) -> { activated: boolean } }; principals: { enroll({ principalId, publicJwk, runId, simulated }) }.
 * A step's lag runs from its planned time to its answer, so it also covers a request that waited on its way.
 */
export async function runPlan({ plan, origin, send, clock, toTime, analyst, principals, onOutcome = () => {} }) {
  const ctx = createRunContext(plan);
  for (const step of plan.steps) {
    await clock.until(toTime(step.atMs));
    const nowMs = clock.now();
    if (step.kind === 'analyst_review') { await analyst.review(ctx.operatorIdOf(step.operator)); continue; }
    if (step.kind === 'enroll') {
      const p = plan.world.principals[step.principal];
      await principals.enroll({ principalId: p.principalId, publicJwk: ctx.key(p.credentialLabel).publicJwk, runId: plan.runId, simulated: true });
      continue;
    }
    const req = requestFor(step, ctx, { origin, nowMs, toTime });
    if (!req) continue;
    if (req.skipped) { const o = { stepId: step.stepId, skipped: req.skipped }; ctx.outcomes.push(o); onOutcome(o); continue; }
    const r = await send(req);
    ctx.sent.set(step.stepId, req);
    const o = { stepId: step.stepId, status: r.status, verdict: r.json?.verdict ?? null, codes: Array.isArray(r.json?.codes) ? r.json.codes : [], requestId: r.json?.requestId ?? null, ref: r.json?.ref ?? null, ms: r.ms,
      lagMs: Math.max(0, Math.round(clock.now() - toTime(step.atMs))), lagLimitMs: lagLimitMs(step, plan.speed), ...(r.error ? { error: r.error } : {}) };
    if (step.kind === 'submit_mandate' && o.verdict === 'verified' && o.ref) ctx.mandateIds.set(step.mandate, o.ref);
    ctx.outcomes.push(o);
    onOutcome(o);
  }
  return ctx.outcomes;
}
