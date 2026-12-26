// src/components/kya/liabilityFormat.js — the words of the Liability page (plan K4 Task 6): pure, tested from backend/services/kya/__tests__.
// Before a person has confirmed, a party is only "suggested". What could not be read is said to be unread, never shown as 0.
import { CODE_TEXT, codeText } from './kyaCodes'
import { fmtCents, percentText, plain } from './kyaFormat'
import { fmtTime } from '../ato/atoFormat'

export const usd = (cents) => fmtCents(cents, 'USD')
/** Mirrors LIABILITY_PARTIES of agents/core/agent-identity/liability.js (pinned by the test). */
export const PARTIES = Object.freeze(['principal', 'operator', 'platform'])
const PARTY_TEXT = Object.freeze({ principal: 'the account holder', operator: 'the agent\'s operator', platform: 'the platform' })
export const partyText = (party) => PARTY_TEXT[party] ?? 'nobody'
export const NO_PARTY_TEXT = 'The evidence does not settle who is responsible. Choose a party; a second reviewer must agree.'
export const POLICY_CHOICE_TEXT = 'That the platform carries a purchase its own check had refused is a policy choice, not a finding about the cause.'
export const NOBODY_WHEN_TEXT = 'Nobody is named when records are missing, late or contradict each other.'
export const NO_COUNTS_TEXT = 'How often the rules suggest a real victim is not available here. A suggestion of the account holder is no proof that the account holder is not a victim.'
export const OTHER_RULES_TEXT = 'These counts were measured with another version of the rules than the one that made this suggestion.'
/** Shown with counts of the rules that still suggested the account holder (ruling U34). */
export const NOT_SUGGESTED_TEXT = 'Because of this result the rules do not suggest the account holder any more. The counts are those of the version before.'
export const LAST_RULES_NAMING_HOLDER = 'kya-liability-v3'
export const rulesOfCounts = (version) => `The simulated disputes were counted with rules ${version ?? 'that the report does not name'}.`
export const SUPPORTS_NOTE = 'Valid signatures and a purchase inside the mandate say nothing about manipulation: a manipulated agent signs in the same way.'
export const RACE_NOTE = 'Two purchases raced for the rest of the mandate\'s total and the records do not show which came first. That question is left open.'

export const RULE_TEXT = Object.freeze({
  evidence_missing: 'The records do not say enough.',
  evidence_inconsistent: 'The records contradict each other.',
  accepted_invalid: 'The platform\'s own check refused the request, and the purchase was accepted anyway.',
  key_compromised: 'The operator later reported the agent\'s key as compromised.',
  accepted_unverified: 'It could not be verified who sent the request.',
  key_compromise_suspected: 'The agent\'s key may have been compromised; this is not confirmed.',
  mandate_unverifiable: 'The account holder\'s signature on the mandate cannot be confirmed.',
  outside_mandate: 'The purchase was outside what the account holder had signed for.',
  hijack_suspected: 'There are signs that a page steered the agent.',
  page_limit_reached: 'The agent read more pages than the check for manipulation looks at.',
  authorised_purchase: 'Both signatures are valid and the purchase was inside the mandate: no fault found with the agent\'s operator or the platform.'
})
export const STATUS_TEXT = Object.freeze({ proposed: 'waiting for a confirmation', confirmed: 'confirmed', recovered: 'recovered', reversed: 'recovery reversed' })
export const LIABILITY_STATUS_CLASS = Object.freeze({ proposed: 'bg-amber-500/15 text-amber-300', confirmed: 'bg-sky-500/15 text-sky-300', recovered: 'bg-indigo-500/15 text-indigo-300', reversed: 'bg-gray-700/60 text-gray-300' })

// ---- facts
const FINDING = Object.freeze({
  evidence: ['Records of the request', { found: 'found', missing: 'missing or unreadable' }],
  records: ['What was signed and what was charged', { consistent: 'the same purchase', contradicting: 'contradict each other', incomplete: 'could not be compared in full' }],
  refusal: ['The check of the request', { none: 'accepted it', check_failed: 'refused it', unverified: 'could not verify who sent it', outside_mandate: 'refused it as outside the mandate' }],
  signatureVerified: ['The agent\'s signature', { true: 'valid', false: 'not verified' }],
  mandateSignature: ['The account holder\'s signature on the mandate', { valid: 'valid', invalid: 'not valid', unavailable: 'could not be checked' }],
  scope: ['The purchase and the mandate', { in_scope: 'inside the mandate', out_of_scope: 'outside the mandate', unavailable: 'could not be compared', inconsistent: 'the records contradict each other' }],
  reservation: ['The amount reserved on the mandate', { held: 'reserved, outcome of the payment not seen', settled: 'reserved and paid', released: 'given back', none: 'not reserved', missing: 'not found' }],
  keyCompromise: ['The agent\'s key', { none: 'not reported as compromised', suspected: 'suspected to be compromised', confirmed: 'reported as compromised by its operator', unknown: 'not known' }],
  manipulation: ['Trace of manipulation', { trace_found: 'found', no_trace_found: 'none found (the check can miss it)', page_limit: 'not checked in full: too many pages', incomplete: 'the check was incomplete', not_checked: 'not checked' }]
})
export function findingFact({ fact, value }) {
  const [label, values] = FINDING[fact] ?? [plain(fact), {}]
  return `${label}: ${values[String(value)] ?? plain(String(value))}`
}
const AGENT = Object.freeze({
  agent_signature: ['Agent signature', { verified: 'verified', not_verified: 'not verified' }],
  mandate_signature: ['Account holder\'s signature on the mandate', { valid: 'valid', invalid: 'not valid' }],
  mandate_scope: ['Purchase and mandate', { in_scope: 'inside the mandate', out_of_scope: 'outside the mandate' }],
  agent_key: ['Agent key', { good: 'in good standing', suspected: 'suspected to be compromised', compromised: 'reported as compromised' }],
  mandate_cap: ['Limit for one purchase'],
  mandate_expiry: ['Mandate valid until'],
  agent_requests: ['Signed requests for this purchase'],
  charged_account: ['Account that was charged', { same: 'the account of the mandate', different: 'not the account of the mandate', not_compared: 'not compared with the mandate' }]
})
export function agentFact({ kind, value }) {
  const [label, values = {}] = AGENT[kind] ?? [plain(kind)]
  if (value === null || value === undefined) return `${label}: not available`
  return `${label}: ${kind === 'mandate_cap' ? usd(Math.round(value * 100)) : values[value] ?? (kind in AGENT && !AGENT[kind][1] ? value : plain(String(value)))}`
}
export const hasOpenRace = (c) => (c.proposal?.unknown ?? []).some(n => n.code === 'total_at_refusal_not_known')

// ---- who may do what
export const CONFIRM_REASON_FITS = 'evidence_reviewed'
export const CONFIRM_REASON_OVERRIDE = 'override_documented'
export const REVERSAL_REASON_TEXT = Object.freeze({ dispute_reopened: 'the dispute was reopened', assigned_in_error: 'the wrong party was confirmed', appeal_upheld: 'an appeal was upheld', loss_basis_gone: 'the loss it rests on is gone' })
export const REOPEN_REASON_TEXT = Object.freeze({ new_evidence: 'there is new evidence', assigned_in_error: 'the wrong party was confirmed', recovery_reversed: 'the recovery was reversed' })
export const isOverride = (c, party) => party !== c.proposed.party
export const confirmReason = (c, party) => (isOverride(c, party) ? CONFIRM_REASON_OVERRIDE : CONFIRM_REASON_FITS)

/** How many different reviewers a confirmation of this party takes, and why more than one. The server decides; this repeats its rule. */
export function approvalsFor(c, party) {
  const why = [
    c.twoReviewersFor.includes(party) && `every confirmation of ${partyText(party)} needs two`,
    isOverride(c, party) && (c.proposed.party ? `it is not what the rules suggest (${partyText(c.proposed.party)})` : 'the rules suggest nobody'),
    c.reopened && 'this case was reopened'
  ].filter(Boolean)
  return { people: why.length ? 2 : 1, why }
}
/** What confirming this party takes, and what is still missing. */
export function confirmSteps(c, party) {
  const { people, why } = approvalsFor(c, party)
  const first = c.pendingApproval
  const replaces = first && first.party !== party ? ` This replaces the first approval of ${first.reviewerId} for ${partyText(first.party)}.` : ''
  const later = party === 'operator' ? ` A recovery then needs ${people === 1 ? 'a second' : 'a third'} person.` : ''
  if (people === 1) return `One reviewer is enough.${later}${replaces}`
  const needs = `Two different reviewers within 24 hours: ${why.join(', and ')}.`
  return first?.party === party ? `${needs} The first was ${first.reviewerId}; the second must be somebody else, not ${first.reviewerId}.${later}` : `${needs} Yours would be the first approval; nothing is confirmed until the second.${later}${replaces}`
}
const listed = (ids) => [...new Set(ids.filter(id => id && id !== 'system'))]
/** Those who confirmed may not recover; those who took the money may not give it back. */
export const confirmedBy = (c) => listed([c.confirmed?.firstReviewerId, c.confirmed?.reviewerId])
export const recoveredBy = (c) => listed([c.recovery?.reviewerId, c.recovery?.completedBy])
const COUNT = ['', 'one person', 'two people', 'three people', 'four people']
export const recoverSteps = (c) => `The reviewer who recovers must be somebody else: not ${confirmedBy(c).join(' or ')}. With the confirmation that makes ${COUNT[confirmedBy(c).length + 1]}.`
export const reverseSteps = (c) => `The reviewer who reverses must be somebody else: not ${recoveredBy(c).join(' or ') || 'the one who recovered'}.`

const NOT_READ = 'The evidence of this case could not be read just now, and nothing is decided on evidence that cannot be compared. Refresh to try again.'
const NO_DISPUTE = 'The dispute of this case was not found in Payments'
/** Why a confirmation would be refused now, as far as the page can know. */
export function confirmBlocks(c) {
  if (!c.dispute) return c.reopened && debitLanded(c) ? [] : [`${NO_DISPUTE}, so nobody can be confirmed for it.`]
  return c.evidence === 'not_read' ? [NOT_READ] : []
}
/** Beside the suggestion, so that nobody confirms too early. */
export const LATER_CHECK_OPEN_TEXT = 'The later page check of this purchase has not been made yet, and it can still add a warning. It comes within 24 hours of the purchase or not at all.'
/** Above the answer on evidence that has changed since, for example by a later page check. */
export const PRESENT_TEXT = 'The rules on the evidence as it is now. This changes nothing that a person decided.'
/** Changed evidence is no block: the click is what makes the suggestion again when nothing else does. */
export const CHANGED_TEXT = 'The evidence has changed since this suggestion was made. A confirmation will not be recorded: the click makes the suggestion again, and you read it before you decide.'

/** The debit of a started recovery (or of one given up too early) is in the ledger: only then the service finishes it, with the stored
 *  amount and whatever has changed since. In every other case it checks everything again. */
export const debitLanded = (c) => c.debitPosted === true && ['pending', 'abandoned'].includes(c.recovery?.status)
/** A recovery was started (or given up) and the ledger did not say whether its debit is there: then nothing is said about its money. */
export const debitUnread = (c) => ['pending', 'abandoned'].includes(c.recovery?.status) && typeof c.debitPosted !== 'boolean'
export const DEBIT_UNREAD_TEXT = 'Whether money has left could not be read. Refresh to ask again.'
/** The operator whose reserve a stored recovery was taken from. */
export const takenFrom = (c) => c.recovery?.operatorId ?? c.operatorId
/** Why a recovery would be refused now, as far as the page can know. */
export function recoverBlocks(c) {
  if (debitLanded(c)) return []
  const { status } = c.recovery ?? {}
  const unread = debitUnread(c) && DEBIT_UNREAD_TEXT
  if (c.confirmed?.party !== 'operator') return [unread, 'Only a loss confirmed for the operator can be recovered from its reserve.'].filter(Boolean)
  const d = c.dispute
  if (!d) return [unread, `${NO_DISPUTE}, so there is no loss to recover.`].filter(Boolean)
  const settled = ['lost', 'accepted'].includes(d.state) && d.settled && !d.attention && d.loss?.posted && d.loss.amountCents === d.amountCents && d.currency === 'USD'
  const balance = c.reserve?.balanceCents ?? null
  return [
    unread,
    status === 'abandoned' && (c.attentionCodes ?? []).includes('recovery_posting_unexpected') && CODE_TEXT.recovery_posting_unexpected,
    (c.attentionCodes ?? []).includes('earlier_recovery_posted') && CODE_TEXT.earlier_recovery_posted,
    !settled && CODE_TEXT.no_settled_loss.replace('There is no settled loss to recover', 'There is no settled loss to recover yet'),
    settled && d.loss.amountCents !== (status === 'pending' ? c.recovery.amountCents : c.confirmed.lossCents ?? d.loss.amountCents) && CODE_TEXT.recovery_amount_changed,
    c.evidence === 'changed' && CODE_TEXT.inputs_changed,
    c.evidence === 'not_read' && NOT_READ,
    !unread && balance === null && 'The operator\'s reserve cannot be read, so nothing can be taken from it.',
    !unread && balance !== null && settled && balance < d.loss.amountCents && `The reserve holds ${usd(balance)} and the loss is ${usd(d.loss.amountCents)}. A recovery takes the whole loss or nothing.`
  ].filter(Boolean)
}
export const canReopen = (c) => ['confirmed', 'reversed'].includes(c.status)

// ---- money and history
export function recoveryText(r) {
  if (!r) return 'No recovery was started.'
  const amount = usd(r.amountCents)
  if (r.reversal?.status === 'posted') return `${amount} was taken from the reserve and given back in full (reversed by ${r.reversal.reviewerId}, ${REVERSAL_REASON_TEXT[r.reversal.reasonCode] ?? plain(r.reversal.reasonCode)}).`
  if (r.reversal) return `A reversal of ${amount} was started by ${r.reversal.reviewerId}, but it is not finished: the ledger may hold one side of it only.`
  if (r.status === 'posted') return `${amount} was taken from the reserve (started by ${r.reviewerId}${r.completedBy && r.completedBy !== r.reviewerId ? `, finished by ${r.completedBy === 'system' ? 'the system' : r.completedBy}` : ''}).`
  if (r.status === 'abandoned') return `A recovery of ${amount} was started by ${r.reviewerId} and given up. No money of it should be in the ledger.`
  return `A recovery of ${amount} was started by ${r.reviewerId}: started, not finished. Do not count this money as taken.`
}
/** `late`: what the last sweep found of a recovery that had been given up. */
export function earlierText(e) {
  const how = e.outcome === 'reversed' ? 'taken and given back'
    : e.late === 'taken' ? `given up, but it reached the ledger later: the amount was taken from the reserve of operator ${e.operatorId} and has not been given back`
      : e.late === 'given_back' ? `given up; it reached the ledger later (reserve of operator ${e.operatorId}) and has been given back since` : 'given up, not taken'
  return `Earlier recovery ${e.seq}: ${usd(e.amountCents)}, ${how}.`
}
export function reserveText(reserve) {
  if (!reserve) return 'no operator is named in the records'
  if (!Number.isFinite(reserve.balanceCents)) return 'cannot be read (this is not 0)'
  return `${usd(reserve.balanceCents)}${reserve.balanceCents < 0 ? ', below zero' : ''}`
}
const STEP = Object.freeze({
  proposed: 'suggestion made', proposal_changed: 'evidence or rules changed, suggestion made again', first_approval: 'first approval', confirmed: 'confirmed', recovery_started: 'recovery started', recovery_resumed: 'recovery taken up again',
  recovered: 'recovery finished', reversal_started: 'reversal started', reversed: 'reversal finished', reopened: 'reopened', attention: 'flag raised', attention_cleared: 'flag cleared'
})
export function historyText(h) {
  const detail = [h.party && partyText(h.party), h.reasonCode && plain(h.reasonCode), h.code && plain(h.code)].filter(Boolean).join(', ')
  return `${fmtTime(h.at)} · ${STEP[h.action] ?? plain(h.action)}${detail ? ` (${detail})` : ''} · by ${h.by === 'system' ? 'the system' : h.by}`
}
/** Changed evidence after the money was taken: a recovered case cannot be reopened, only its recovery reversed. */
const CHANGED_AFTER_RECOVERY = 'The evidence changed after the confirmation. The money was already taken; reverse the recovery if it was wrong.'
export const flagText = (code, status) => (code === 'inputs_changed' && status === 'recovered' ? CHANGED_AFTER_RECOVERY : codeText(code))

// ---- answers of the server
export const confirmResult = (party, r) => (r?.pendingSecondReview
  ? `First approval recorded for ${partyText(party)}. Nothing is confirmed yet: a second, different reviewer must confirm the same party within 24 hours.`
  : `Confirmed: ${partyText(party)}. No money was moved.`)
export const recoverResult = (r) => (r?.status === 'exists' ? `This loss had already been recovered (${usd(r.amountCents)}). Nothing was taken now.` : `${usd(r?.amountCents)} was taken from the operator's reserve.`)
export const reverseResult = (r) => (r?.status === 'exists' ? 'This recovery had already been reversed. Nothing was moved now.' : 'The recovery was given back to the operator\'s reserve in full.')
export const reopenResult = () => 'The case is open again. The next confirmation needs two different reviewers.'
export function depositResult(r) {
  const balance = Number.isFinite(r?.balanceCents) ? `The reserve now holds ${usd(r.balanceCents)}.` : 'The balance of the reserve cannot be read.'
  return `${r?.status === 'exists' ? 'This deposit had already been booked under the same reference; nothing was added now.' : 'The deposit was booked.'} ${balance}`
}

// ---- requests
export const DEPOSIT_REFUSALS_TEXT = 'The server can still refuse a deposit for a reason that is not known here: the operator is not active yet, the reference was already used for another amount, or KYA has been stopped. Nothing is booked then.'
/** Mirrors CLIENT_REF_RE of services/kya/ids.js (pinned by the test). */
export const DEPOSIT_REF_RE = /^[A-Za-z0-9_-]{8,64}$/
const MAX_DEPOSIT_USD = 100000
export function parseDeposit(amount, reference) {
  const text = amount.trim()
  const amountUsd = Number(text)
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(text) || amountUsd <= 0 || amountUsd > MAX_DEPOSIT_USD) return { error: CODE_TEXT.amount_invalid }
  const depositRef = reference.trim()
  return DEPOSIT_REF_RE.test(depositRef) ? { body: { amountUsd, depositRef } } : { error: CODE_TEXT.deposit_ref_invalid }
}
export const LIABILITY_PAGE_SIZE = 50
export function liabilityPath({ status, attention, cursor }) {
  const q = new URLSearchParams({ limit: String(LIABILITY_PAGE_SIZE) })
  if (status !== 'all') q.set('status', status)
  if (attention) q.set('attention', 'true')
  if (cursor) q.set('cursor', cursor)
  return `/liability?${q}`
}
export const disputeHref = (disputeId) => `/payments/disputes?dispute=${encodeURIComponent(disputeId)}`

// ---- the held-out result
/** A count of the report. What the simulation fixes is a count, never a rate. */
export function countText(c) {
  if (!Number.isFinite(c?.count) || !Number.isFinite(c?.of)) return 'not available'
  if (c.builtIn) return `${c.count} of ${c.of} · fixed by the simulation, not a measured rate`
  return `${c.count} of ${c.of}${Number.isFinite(c.rate) ? ` (${percentText(c.rate)}${Array.isArray(c.ci95) ? `, 95 % interval ${percentText(c.ci95[0])} to ${percentText(c.ci95[1])}` : ''})` : ''}`
}
