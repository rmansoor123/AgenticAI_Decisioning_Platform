// backend/services/buyer-risk/review/index.js — what a person sees before the decision about a return or a buyer check (B3b-1). Read only.
// Statements, facts and the proposal of the agent stand apart; the device of the buyer is in none of them.
// Later parts get a key of their own beside `facts`: the links between buyers and the review priority (B3), appeals (B4).
import { dbLimit, isStuck, openCases, RequestError, rowData, within } from '../../business/buyer-requests.js';
import { decisionsOf, mayDecide, proposalOf, stateOf } from '../../business/buyer-decisions.js';
import { BUYER_FACT_CODES, buyerFacts, RETURN_FACT_CODES, returnFacts } from '../facts/index.js';
import { SPELLING, unanswered } from '../facts/fact.js';
import { missing } from '../facts/sources.js';
import { createQueue } from './queue.js';

const queue = createQueue();

const isGiven = (v) => v !== undefined && v !== null && v !== '';
/** The claims of a return: false also stands for "not said", so only true is a statement. */
const CLAIMS = ['serialReturner', 'emptyBox', 'wardrobing', 'refundExceedsPurchase', 'fundsWithdrawn'];
const STATED = {
  return: (row) => [
    ...['reason', 'purchaseAmount', 'refundAmount', 'refundMethod', 'returnShippingPaid'].map(code => [code, row[code]]),
    ...CLAIMS.map(code => [code, row.claims?.[code] === true ? true : null]),
  ],
  buyer: (row) => ['purchaseAmount', 'isFirstPurchase', 'chargebackHistory', 'disputeCount'].map(code => [code, (row.stated ?? row)[code]]),
};
const statedOf = (kind, row) => STATED[kind](row).filter(([, value]) => isGiven(value)).map(([code, value]) => ({ code, value }));

const unread = (codes, reason) => ({ readAt: null, facts: codes.map(code => unanswered(code, missing('unavailable', reason, null))) });
/** One source after the other. When the turn does not come, every fact is there and says that it was not checked. */
async function factsOf(kind, stored, row, { take, signal, deps }) {
  const parts = [
    ...(kind === 'return' ? [['return', RETURN_FACT_CODES, () => returnFacts(stored, deps)]] : []),
    ['buyer', BUYER_FACT_CODES, () => buyerFacts({ buyerId: row.buyerId, sellerId: row.sellerId }, deps)],
  ];
  const all = (reason) => Object.fromEntries(parts.map(([name, codes]) => [name, unread(codes, reason)]));
  const read = await take(async () => {
    const found = all('source_failed');
    for (const [name, , ask] of parts) {
      try { const { readAt, facts } = await ask(); found[name] = { readAt, facts }; } catch (error) { console.error(`[BuyerReview] The facts (${name}) could not be read:`, error.name); }
    }
    return found;
  }, { signal });
  return read ?? all('busy');
}

/** Every "no" ends with the same note about spellings; the page says it once and in plain words. */
const withoutSpelling = (facts) => Object.fromEntries(Object.entries(facts).map(([name, part]) => [name, { ...part, facts: part.facts.map(f => ({ ...f, text: f.text.replace(` ${SPELLING}`, '') })) }]));
const hasSpelling = (facts) => Object.values(facts).some(part => part.facts.some(f => f.text.includes(SPELLING)));

/** True when somebody set the status and left no name and no reason. Rows of before B3b-1 have no statusAt: there a status that ends the review
 *  tells it, unless it is the approval of the agent. */
function isWithoutDecision(row, { approve, waiting }) {
  const last = decisionsOf(row).at(-1);
  if (row.statusAt && row.statusAt !== last?.at) return true;
  if (last) return last.status !== row.status;
  const byAgent = row.status === approve && row.riskAssessment?.decision === 'APPROVE';
  return !byAgent && !waiting.includes(row.status);
}

/** about: RETURN_KIND or BUYER_KIND. signal: aborted when the browser closed the request. take, deps: for the tests. */
export async function reviewOf(db, about, id, { signal, take = queue, deps = {} } = {}) {
  const { kind, table, idField, notFound } = about;
  const stored = await within(dbLimit(), () => 'The database did not answer in time', () => db.getById(table, idField, id));
  if (!stored) throw new RequestError(notFound, 404);
  const row = rowData(stored);
  const [cases, facts] = await Promise.all([
    openCases(db, about, id).catch(() => null),
    factsOf(kind, { [idField]: id, data: row }, row, { take, signal, deps: { db, signal, ...deps } }),
  ]);
  const { buyerId = null, sellerId = null, orderId = null, transactionId = null, createdAt = null } = row;
  return {
    kind, id, buyerId, sellerId, orderId, transactionId, createdAt,
    seen: stateOf(row), mayDecide: mayDecide(row, about), stuck: isStuck(row), caseMissing: row.caseMissing === true, openCases: cases,
    stated: statedOf(kind, row), proposal: proposalOf(row), facts: withoutSpelling(facts), otherSpellingsUnread: hasSpelling(facts), decisions: decisionsOf(row), withoutDecision: isWithoutDecision(row, about),
  };
}
