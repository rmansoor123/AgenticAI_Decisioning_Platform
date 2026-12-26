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
const ACCOUNT_HOLDER_LIMIT = Object.freeze({ code: 'account_holder_needs_two_reviewers', text: 'The rules do not suggest the account holder: they cannot tell a real victim from somebody who denies their own purchase, and the system cannot tell a manipulated agent from an honest one. A person can still choose the account holder; that needs two different reviewers within 24 hours.' });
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
/** Until kya-liability-v3 the rules named the account holder; none does now (U34). An open case stored by them is not suggested against
 *  the account holder any more, also when no sweep reaches it (U8). A decided case keeps what its reviewers saw. */
const suggestedParty = (c) => (c.status === 'proposed' && c.proposal.party === 'principal' ? null : c.proposal.party);
/** One row of the list: what was suggested, what was decided and what needs a look. */
export const caseView = (c) => ({
  liabilityId: c.liabilityId, disputeId: c.disputeId, checkoutId: c.checkoutId, operatorId: c.operatorId ?? null, agentId: c.agentId ?? null, status: c.status, version: c.version,
  proposed: { party: suggestedParty(c), rule: c.proposal.rule }, confirmedParty: c.confirmed?.party ?? null, recoveryStatus: c.recovery?.status ?? null, reopened: c.reopened === true,
  attention: c.attention ?? null, createdAt: c.createdAt, updatedAt: c.updatedAt ?? null, simulated: c.simulated === true
});
const recoveryView = (r) => ({
  seq: r.seq, status: r.status, operatorId: r.operatorId, amountCents: r.amountCents, reviewerId: r.reviewerId, completedBy: r.completedBy ?? null, at: r.at, entryIds: [...r.entryIds],
  reversal: r.reversal ? { status: r.reversal.status, reviewerId: r.reversal.reviewerId, completedBy: r.reversal.completedBy ?? null, reasonCode: r.reversal.reasonCode, at: r.reversal.at, entryIds: [...r.reversal.entryIds] } : null,
  // `late`: given up, and its posting is in the ledger all the same: 'taken', or 'given_back' since
  earlier: (r.earlier ?? []).map(({ seq, operatorId, amountCents, outcome, late }) => ({ seq, operatorId: operatorId ?? null, amountCents, outcome, late: late ?? null }))
});
function pendingView(c, nowMs) {
  const p = c.pendingApproval;
  const age = p ? nowMs - Date.parse(p.at) : NaN;
  return p && p.version === c.version && age >= 0 && age < SECOND_REVIEW_TTL_MS ? { party: p.party, reviewerId: p.reviewerId, reasonCode: p.reasonCode, at: p.at } : null;
}
/** A first approval that a clock dated later than now. The service does not count it, so it is shown apart, or the next reviewer would
 *  see nobody and take their own approval for the only one. */
function futureView(c, nowMs) {
  const p = c.pendingApproval;
  return p && p.version === c.version && Date.parse(p.at) > nowMs ? { party: p.party, reviewerId: p.reviewerId, reasonCode: p.reasonCode, at: p.at } : null;
}
/** The agent facts as Payments gets them, for the page: these kinds only. */
export const AGENT_FACTS = Object.freeze(['agent_signature', 'mandate_signature', 'mandate_scope', 'agent_key', 'mandate_cap', 'mandate_expiry', 'agent_requests', 'charged_account']);
/** null: they could not be read. A fact whose value is null was read and is not known. */
async function agentFactsOf(service, dispute) {
  try {
    const facts = await service.evidence.forRepresentment(dispute);
    return AGENT_FACTS.map(kind => ({ kind, value: ['string', 'number'].includes(typeof facts[kind]) ? facts[kind] : null }));
  } catch { return null; }
}
/** Whether a later page check can still change what is known; null: it could not be read. */
async function laterCheckOpen(service, dispute, nowMs) {
  try { return await service.evidence.laterCheckOpen(dispute, nowMs); } catch { return null; }
}
/** Whether the reserve is debited already for the recovery of this case: the service then finishes it whatever has changed since, and
 *  otherwise checks everything again. null: the ledger could not be read. */
async function debitPosted(service, c) {
  if (!c.recovery) return false;
  try { return Boolean((await service.ledger.legs(service._posting(c, 'recovery'))).debit); } catch { return null; }
}
const disputeView = (d) => ({
  state: d.state, reasonCategory: d.reasonCategory ?? null, settled: d.settled === true, attention: d.attention ?? null, amountCents: d.amountCents, currency: d.currency,
  loss: d.loss ? { amountCents: d.loss.amountCents, posted: d.loss.posted === true } : null
});

/** Every case, by the index on its status. */
const casesOf = async (service, statuses = LIABILITY_STATUSES) => (await Promise.all(statuses.map(s => service.store.listWhere('status', s)))).flat();
const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || a.liabilityId.localeCompare(b.liabilityId);

const DISPUTES_AT_ONCE = 8;
/** The disputes of these cases, by id: a page reads its own, however many there are. One that cannot be read fails the whole read. */
async function disputesOf(service, cases) {
  const found = [];
  for (let i = 0; i < cases.length; i += DISPUTES_AT_ONCE) found.push(...await Promise.all(cases.slice(i, i + DISPUTES_AT_ONCE).map(c => service.disputes.get(c.disputeId))));
  return new Map(found.filter(Boolean).map(d => [d.disputeId, d]));
}

/** `after`: { createdAt, liabilityId } of the last case of the page before; `attention`: only those with, or without, a flag. */
export async function listCases({ service, status = null, attention = null, after = null, limit = CASES_PER_PAGE }) {
  const rows = (await casesOf(service, status ? [status] : LIABILITY_STATUSES)).filter(c => attention === null || Boolean(c.attention) === attention).sort(newestFirst);
  const rest = after ? rows.filter(c => newestFirst(after, c) < 0) : rows;
  const page = rest.slice(0, limit);
  const disputes = await disputesOf(service, page).catch(() => null);
  const disputeOf = (c) => { const d = disputes?.get(c.disputeId); return d ? { state: d.state, settled: d.settled === true, amountCents: d.amountCents, currency: d.currency } : null; };
  return { status, attention, total: rows.length, disputesRead: disputes !== null, cases: page.map(c => ({ ...caseView(c), dispute: disputeOf(c) })), nextCursor: rest.length > limit ? `${page.at(-1).createdAt}_${page.at(-1).liabilityId}` : null };
}

/** `evidence`: whether what is stored still says what this case rests on: 'same', 'changed', or 'not_read'. While it is the same, the
 *  notes are those of now (a payment that settled since is not called open any more); nothing is written. `present`: what the rules say on
 *  changed evidence, for example after a later page check, beside what the case rests on; else null. It changes no decision. */
export async function readCase({ service, liabilityId, nowMs }) {
  const c = await service.store.get(liabilityId);
  if (!c) throw new ApiError('liability_not_found', 404);
  const dispute = await service.disputes.get(c.disputeId);
  const live = dispute ? await service.evaluate(dispute).then(r => r.proposal, () => null) : null;
  const evidence = live === null ? 'not_read' : live.factsDigest === c.proposal.factsDigest ? 'same' : 'changed';
  // the same evidence under newer rules: an open case shows what they say, which is also what a confirmation is checked against
  const current = live?.digest === c.proposal.digest || (c.status === 'proposed' && evidence === 'same');
  const shown = current ? live : { ...c.proposal, party: suggestedParty(c) };
  return {
    ...caseView(c), proposed: { party: shown.party, rule: shown.rule }, requestId: c.requestId ?? null, mandateId: c.mandateId ?? null, keyRef: c.keyRef ?? null, attentionCodes: [...(c.attentionCodes ?? [])],
    proposal: { ...findingView(shown), at: c.proposal.at }, evidence, present: evidence === 'changed' ? findingView(live) : null, laterCheckOpen: dispute ? await laterCheckOpen(service, dispute, nowMs) : null,
    pendingApproval: pendingView(c, nowMs), futureApproval: futureView(c, nowMs),
    confirmed: c.confirmed ? { party: c.confirmed.party, override: c.confirmed.override === true, reviewerId: c.confirmed.reviewerId, firstReviewerId: c.confirmed.firstReviewerId ?? null, reasonCode: c.confirmed.reasonCode, at: c.confirmed.at, lossCents: c.confirmed.lossCents ?? null } : null,
    recovery: c.recovery ? recoveryView(c.recovery) : null, debitPosted: await debitPosted(service, c), dispute: dispute ? disputeView(dispute) : null,
    reserve: c.operatorId ? { balanceCents: await service.reserveOf(c.operatorId).catch(() => null) } : null,
    history: (c.history ?? []).map(({ action, by, at, party, reasonCode, code }) => ({ action, by, at, ...(party ? { party } : {}), ...(reasonCode ? { reasonCode } : {}), ...(code ? { code } : {}) })),
    agentFacts: dispute ? await agentFactsOf(service, dispute) : null, twoReviewersFor: [...service.reviewRule.twoReviewersFor], limits: limitsOf(service)
  };
}

/** Money in cents. `gross`: the posted losses of lost and accepted disputes on agent purchases, as Payments books them; `net`: what is
 *  left of them after what was taken from reserves (late postings of given-up recoveries included) and not given back. By party: the confirmed cases; by rule: every case. */
export async function summarise({ service, nowMs }) {
  const [cases, disputes] = await Promise.all([casesOf(service), service.disputes.listAgentDisputes()]);
  const lossOf = new Map(disputes.filter(d => ['lost', 'accepted'].includes(d.state) && d.loss?.posted === true).map(d => [d.disputeId, d.loss.amountCents]));
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  const given = (list) => sum(list.map(r => r.amountCents));
  const taken = cases.flatMap(({ recovery: r }) => (r ? [...(r.earlier ?? []).filter(e => e.outcome === 'reversed' || e.late), ...(r.status === 'posted' ? [r] : [])] : []));
  const back = cases.flatMap(({ recovery: r }) => (r ? [...(r.earlier ?? []).filter(e => e.outcome === 'reversed' || e.late === 'given_back'), ...(r.reversal?.status === 'posted' ? [r] : [])] : []));
  const grossCents = sum([...lossOf.values()]); const recoveredCents = given(taken); const reversedCents = given(back);
  const overdrawn = cases.filter(c => (c.attentionCodes ?? []).includes('reserve_negative'));   // as the last sweep found them
  const group = (list, keyOf) => {
    const out = {};
    for (const c of list) { const g = (out[keyOf(c)] ??= { cases: 0, lossCents: 0 }); g.cases++; g.lossCents += lossOf.get(c.disputeId) ?? 0; }
    return out;
  };
  return {
    disputes: disputes.length, cases: { total: cases.length, simulated: cases.filter(c => c.simulated === true).length, ...Object.fromEntries(LIABILITY_STATUSES.map(s => [s, cases.filter(c => c.status === s).length])) },
    attention: cases.filter(c => c.attention).length, waitingForSecondReviewer: cases.filter(c => c.status === 'proposed' && pendingView(c, nowMs)).length,
    reservesBelowZero: { operators: new Set(overdrawn.map(c => c.recovery.operatorId)).size, cases: overdrawn.length },
    grossCents, recoveredCents, reversedCents, netCents: grossCents - recoveredCents + reversedCents,
    byParty: group(cases.filter(c => c.confirmed), c => c.confirmed.party), byProposedParty: group(cases, c => suggestedParty(c) ?? 'nobody'), byRule: group(cases, c => c.proposal.rule),
    limits: limitsOf(service)
  };
}
