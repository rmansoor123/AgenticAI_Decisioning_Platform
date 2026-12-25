// backend/services/kya/liability/views.js
/** What the liability routes read (plan K4 Task 4). Admin only; nothing here changes a case. Built field by field: no counterparty or
 *  account of the purchase, no hash, no subject of a ledger row, no key. The reader's `purchase` never gets here. This module loads no
 *  rules file (the routes must work without them): the service that is running brings the rules with it. */
import { ApiError } from '../api-answers.js';
import { LIABILITY_STATUSES } from '../k4-tables.js';
import { SECOND_REVIEW_TTL_MS } from '../constants.js';
import { publicReason } from '../public-codes.js';

export const CASES_PER_PAGE = 100;
/** Said beside every case and every sum. */
export const LIABILITY_LIMITS = Object.freeze([
  { code: 'proposal_is_not_a_decision', text: 'A rule only suggests who carries the loss. A person decides, and a person moves the money.' },
  { code: 'reputation_counts_every_lost_dispute', text: 'A lost dispute on a verified agent purchase lowers the reputation of its operator whoever caused it, friendly fraud included. What is confirmed here adds nothing to that and takes nothing back.' },
  { code: 'reviewer_ids_are_not_people', text: 'Two or three different reviewers means different reviewer ids. If one person holds two of them, this cannot be seen here: give each person one token.' }
].map(Object.freeze));
const ACCOUNT_HOLDER_LIMIT = Object.freeze({ code: 'account_holder_needs_two_reviewers', text: 'A proposal that names the account holder needs two different reviewers within 24 hours. The system cannot tell a manipulated agent from an honest one, so an account holder whose agent was deceived can be named here.' });
/** With the reason for the second reviewer while that rule is on (ruling U32). */
const limitsOf = (service) => [...LIABILITY_LIMITS, ...(service.reviewRule.twoReviewersFor.includes('principal') ? [ACCOUNT_HOLDER_LIMIT] : [])];

/** The running liability part, or why there is none (503). */
export function liabilityOf(getRuntime) {
  const rt = getRuntime?.() ?? null;
  if (rt?.liability?.service) return rt.liability;
  const reason = publicReason(rt?.liabilityStatus?.reason ?? rt?.coreStatus?.reason ?? 'kya_unavailable');
  throw new ApiError(reason === 'migration_033_missing' ? reason : `liability_off:${reason}`, 503);
}

const notes = (list) => (list ?? []).map(({ code, text }) => ({ code, text }));
const findingView = (p) => ({ party: p.party, rule: p.rule, version: p.version, codes: [...p.codes], text: p.text, facts: p.facts.map(({ fact, value }) => ({ fact, value })), unknown: notes(p.unknown), limits: notes(p.limits) });
/** One row of the list: what was suggested, what was decided and what needs a look. */
export const caseView = (c) => ({
  liabilityId: c.liabilityId, disputeId: c.disputeId, checkoutId: c.checkoutId, operatorId: c.operatorId ?? null, agentId: c.agentId ?? null, status: c.status, version: c.version,
  proposed: { party: c.proposal.party, rule: c.proposal.rule }, confirmedParty: c.confirmed?.party ?? null, recoveryStatus: c.recovery?.status ?? null, reopened: c.reopened === true,
  attention: c.attention ?? null, createdAt: c.createdAt, updatedAt: c.updatedAt ?? null, simulated: c.simulated === true
});
const recoveryView = (r) => ({
  seq: r.seq, status: r.status, amountCents: r.amountCents, reviewerId: r.reviewerId, completedBy: r.completedBy ?? null, at: r.at, entryIds: [...r.entryIds],
  reversal: r.reversal ? { status: r.reversal.status, reviewerId: r.reversal.reviewerId, completedBy: r.reversal.completedBy ?? null, reasonCode: r.reversal.reasonCode, at: r.reversal.at, entryIds: [...r.reversal.entryIds] } : null,
  earlier: (r.earlier ?? []).map(({ seq, amountCents, outcome }) => ({ seq, amountCents, outcome }))
});
function pendingView(c, nowMs) {
  const p = c.pendingApproval;
  const age = p ? nowMs - Date.parse(p.at) : NaN;
  return p && p.version === c.version && age >= 0 && age < SECOND_REVIEW_TTL_MS ? { party: p.party, reviewerId: p.reviewerId, reasonCode: p.reasonCode, at: p.at } : null;
}
const disputeView = (d) => ({
  state: d.state, reasonCategory: d.reasonCategory ?? null, settled: d.settled === true, attention: d.attention ?? null, amountCents: d.amountCents, currency: d.currency,
  loss: d.loss ? { amountCents: d.loss.amountCents, posted: d.loss.posted === true } : null
});

/** Every case, by the index on its status. */
const casesOf = async (service, statuses = LIABILITY_STATUSES) => (await Promise.all(statuses.map(s => service.store.listWhere('status', s)))).flat();
const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || a.liabilityId.localeCompare(b.liabilityId);

/** `after`: { createdAt, liabilityId } of the last case of the page before; `attention`: only those with, or without, a flag. */
export async function listCases({ service, status = null, attention = null, after = null, limit = CASES_PER_PAGE }) {
  const rows = (await casesOf(service, status ? [status] : LIABILITY_STATUSES)).filter(c => attention === null || Boolean(c.attention) === attention).sort(newestFirst);
  const rest = after ? rows.filter(c => newestFirst(after, c) < 0) : rows;
  const page = rest.slice(0, limit);
  return { status, attention, total: rows.length, cases: page.map(caseView), nextCursor: rest.length > limit ? `${page.at(-1).createdAt}_${page.at(-1).liabilityId}` : null };
}

/** `evidence`: whether what is stored still says what this case rests on: 'same', 'changed', or 'not_read'. While it is the same, the
 *  notes are those of now (a payment that settled since is not called open any more); nothing is written. */
export async function readCase({ service, liabilityId, nowMs }) {
  const c = await service.store.get(liabilityId);
  if (!c) throw new ApiError('liability_not_found', 404);
  const dispute = await service.disputes.get(c.disputeId);
  const live = dispute ? await service.evaluate(dispute).then(r => r.proposal, () => null) : null;
  const evidence = live === null ? 'not_read' : live.factsDigest === c.proposal.factsDigest ? 'same' : 'changed';
  return {
    ...caseView(c), requestId: c.requestId ?? null, mandateId: c.mandateId ?? null, keyRef: c.keyRef ?? null, attentionCodes: [...(c.attentionCodes ?? [])],
    proposal: { ...findingView(live?.digest === c.proposal.digest ? live : c.proposal), at: c.proposal.at }, evidence,
    pendingApproval: pendingView(c, nowMs),
    confirmed: c.confirmed ? { party: c.confirmed.party, override: c.confirmed.override === true, reviewerId: c.confirmed.reviewerId, firstReviewerId: c.confirmed.firstReviewerId ?? null, reasonCode: c.confirmed.reasonCode, at: c.confirmed.at } : null,
    recovery: c.recovery ? recoveryView(c.recovery) : null, dispute: dispute ? disputeView(dispute) : null,
    reserve: c.operatorId ? { balanceCents: await service.reserveOf(c.operatorId) } : null,
    history: (c.history ?? []).map(({ action, by, at, party, reasonCode, code }) => ({ action, by, at, ...(party ? { party } : {}), ...(reasonCode ? { reasonCode } : {}), ...(code ? { code } : {}) })),
    limits: limitsOf(service)
  };
}

/** Money in cents. `gross`: the posted losses of lost and accepted disputes on agent purchases, as Payments books them; `net`: what is
 *  left of them after what was taken from reserves and not given back. By party: the confirmed cases; by rule: every case. */
export async function summarise({ service }) {
  const [cases, disputes] = await Promise.all([casesOf(service), service.disputes.listAgentDisputes()]);
  const lossOf = new Map(disputes.filter(d => ['lost', 'accepted'].includes(d.state) && d.loss?.posted === true).map(d => [d.disputeId, d.loss.amountCents]));
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  const given = (list) => sum(list.map(r => r.amountCents));
  const taken = cases.flatMap(({ recovery: r }) => (r ? [...(r.earlier ?? []).filter(e => e.outcome === 'reversed'), ...(r.status === 'posted' ? [r] : [])] : []));
  const back = cases.flatMap(({ recovery: r }) => (r ? [...(r.earlier ?? []).filter(e => e.outcome === 'reversed'), ...(r.reversal?.status === 'posted' ? [r] : [])] : []));
  const grossCents = sum([...lossOf.values()]); const recoveredCents = given(taken); const reversedCents = given(back);
  const overdrawn = cases.filter(c => (c.attentionCodes ?? []).includes('reserve_negative'));   // as the last sweep found them
  const group = (list, keyOf) => {
    const out = {};
    for (const c of list) { const g = (out[keyOf(c)] ??= { cases: 0, lossCents: 0 }); g.cases++; g.lossCents += lossOf.get(c.disputeId) ?? 0; }
    return out;
  };
  return {
    disputes: disputes.length, cases: { total: cases.length, simulated: cases.filter(c => c.simulated === true).length, ...Object.fromEntries(LIABILITY_STATUSES.map(s => [s, cases.filter(c => c.status === s).length])) },
    attention: cases.filter(c => c.attention).length, reservesBelowZero: { operators: new Set(overdrawn.map(c => c.recovery.operatorId)).size, cases: overdrawn.length },
    grossCents, recoveredCents, reversedCents, netCents: grossCents - recoveredCents + reversedCents,
    byParty: group(cases.filter(c => c.confirmed), c => c.confirmed.party), byProposedParty: group(cases, c => c.proposal.party ?? 'nobody'), byRule: group(cases, c => c.proposal.rule),
    limits: limitsOf(service)
  };
}
