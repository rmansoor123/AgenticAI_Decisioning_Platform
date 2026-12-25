// backend/services/kya/behaviour/facts.js — what the observer needs to know of an operator besides the counts (plan K3 Task 4): how
// many of its last checkouts the issuer answered and declined, and its reputation as a risk. The answers are read from
// pay_checkouts (read only) for the operator's kya_behaviour rows of 24 h, at most the newest 500, and kept for 60 s. Never throws:
// `failed` says that something could not be read, and then the numbers are null.
import { queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { safeErrorCode } from '../constants.js';
import { checkoutIdFor } from '../ids.js';
import { STORE_TIMEOUT_MS, withTimeout } from '../timeouts.js';

export const FACTS_TTL_MS = 60000;
export const FACTS_ROWS = 500;
const MAX_KEPT = 1000;
const DAY_MS = 24 * 3600e3;

/** A reference can also stand on a checkout it was not made for: that one's answer is not the operator's. */
export const isOwnCheckout = (c) => Boolean(c.agentRequestRef) && c.checkoutId === checkoutIdFor(c.agentRequestRef);
/** 0 (good, or not rated yet) to 1. */
export const reputationRisk = (reputation) => (reputation?.state === 'rated' && Number.isFinite(reputation.score) ? Number((1 - reputation.score / 100).toFixed(4)) : 0);

export function createK3Facts({ getDb, stores, behaviour, clock = Date.now, ttlMs = FACTS_TTL_MS, maxRows = FACTS_ROWS }) {
  const kept = new Map();      // operator -> { at, answers }
  const loading = new Map();   // operator -> the read in progress: concurrent checkouts share it, and one that came too late still fills `kept`

  async function readAnswers(operatorId, runId, watch) {
    const since = new Date(clock() - DAY_MS).toISOString();   // not the event's time: what is kept answers the others too
    const { rows } = await behaviour.listByOperatorSince(operatorId, since, maxRows, { watch });
    const refs = rows.filter(r => (r.runId ?? null) === runId).map(r => r.requestId);
    if (!refs.length) return { answered: 0, declined: 0 };
    const read = queryAllWhere(getDb(), 'pay_checkouts', `data->>'agentRequestRef' IN (${refs.map(() => '?').join(', ')})`, refs, isOwnCheckout);
    watch?.(read);
    const checkouts = await withTimeout(read, STORE_TIMEOUT_MS, 'kya_store_timeout');
    const decisions = checkouts.map(c => c.issuer?.decision).filter(d => typeof d === 'string');
    return { answered: decisions.length, declined: decisions.filter(d => d === 'declined').length };
  }
  function answersOf(operatorId, runId, watch) {
    const hit = kept.get(operatorId);
    if (hit && clock() - hit.at < ttlMs && clock() >= hit.at) return hit.answers;
    if (!loading.has(operatorId)) {
      loading.set(operatorId, readAnswers(operatorId, runId, watch).then((answers) => {
        kept.delete(operatorId);
        if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value);
        kept.set(operatorId, { at: clock(), answers });
        return answers;
      }).finally(() => loading.delete(operatorId)));
    }
    return loading.get(operatorId);
  }
  return {
    /** An operator belongs to one run, so its id is enough to keep its answers apart from another run's. `watch` gets every read this
     *  call starts: a read runs on when the wait for it is over. */
    async of({ operatorId, runId }, { watch = undefined } = {}) {
      try {
        const answersRead = answersOf(operatorId, runId, watch);
        watch?.(answersRead);   // a read after its first one can start when this call has failed already
        const [answers, operator] = await Promise.all([answersRead, stores.operators.get(operatorId, { watch })]);
        return { ...answers, operatorReputation: reputationRisk(operator?.reputation), failed: null };
      } catch (err) { return { answered: null, declined: null, operatorReputation: null, failed: safeErrorCode(err) }; }
    }
  };
}
