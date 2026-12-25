// backend/services/kya/simulator/aftermath.js — what happens beside and after the steps of a K4 plan (plan K4 Task 5) and what the frozen
// runner has no step for: an account holder's credential is revoked during the run, and operators revoke keys in the days after it, for
// the reason the plan gives. The live run (live-k4.js) and the offline episode (evaluation/kya/friendly-fraud) both use it.
import { signedRequest } from './agent-client.js';
import { nonceFor } from './ids.js';
import { createRunContext } from './runner.js';

const fault = (code) => Object.assign(new Error(code), { code });

/** The run's clock that also does `events` ([{ atMs, run }], on the same clock) when their time comes: before the first step after it. */
export function clockWithEvents(clock, events) {
  const waiting = [...events].sort((a, b) => a.atMs - b.atMs);
  return {
    now: clock.now,
    until: async (ms) => {
      while (waiting.length && waiting[0].atMs <= ms) { const { atMs, run } = waiting.shift(); await clock.until(atMs); await run(); }
      await clock.until(ms);
    }
  };
}

/** The credential revocations of a plan as events; `principals`: the account system (PrincipalService). */
export function credentialEventsOf(plan, { principals, toTime }) {
  const ctx = createRunContext(plan);
  return plan.credentialEvents.map(({ principal, atMs }) => ({ atMs: toTime(atMs), run: () => principals.revoke({ credentialId: ctx.credentialIdOf(principal) }) }));
}

/** Revokes keys through the ingress, each signed by its operator's root key. Anything but a done revocation is an error. */
export function createKeyRevoker(plan, { origin, send, now }) {
  const ctx = createRunContext(plan);
  return async function revoke({ key, agent, reasonCode }) {
    const operator = plan.world.agents[agent].operator;
    const operatorId = ctx.operatorIdOf(operator);
    const answer = await send(signedRequest({
      origin, runId: plan.runId, nowMs: now(), nonce: nonceFor(plan.runId, plan.keyEvents.findIndex(e => e.key === key), 'after-run'), method: 'POST',
      path: `/api/kya/agent/operators/${operatorId}/keys/${ctx.keyRefOf(key)}/revoke`, body: { reasonCode }, operatorId, signer: ctx.key(plan.world.operators[operator].rootKeyLabel)
    }));
    if (answer.status !== 200 || !answer.json?.codes?.includes('key_revoked_now')) throw fault('key_revocation_failed');
  };
}
