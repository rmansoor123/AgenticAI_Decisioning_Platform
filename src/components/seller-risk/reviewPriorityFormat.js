// src/components/seller-risk/reviewPriorityFormat.js — the words of the review priority on the seller page and in the list of waiting sellers (seller plan S3
// Task 4; pure, tested from backend/services/seller-risk/__tests__). Says for whom to look first, never how likely fraud is.
import { fmtTime } from '../ato/atoFormat'

export const SUGGESTION = 'A suggestion for the order of review. It changes nothing: no status, no decision and no limit depends on it. It does not say how likely fraud is.'
export const ORIGIN = 'The points come from simulated sellers, some were set by hand. They are not measured on real ones.'
export const NOT_MADE = 'No review priority has been worked out for this seller. That says nothing for or against the seller, and it does not mean that the review can wait.'
export const UNREADABLE = 'A review priority is stored for this seller, but it could not be read. That says nothing for or against the seller.'
export const UNAVAILABLE = 'The review priority cannot be shown: the points that it is made of could not be read or are not the measured ones.'
export const SIMULATED_SELLER = 'This is a simulated seller. Its priority says nothing about a real one.'
export const NOT_WAITING = 'This seller is not waiting for a review now.'
export const NO_REASONS = 'Nothing was found that speaks for an earlier look.'
export const STRONGEST_ONLY = 'Of several findings about the same thing only the strongest is counted and listed.'

const wordsOf = (table, code) => (Object.hasOwn(table, code ?? '') ? table[code] : null)
const inARow = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0])
const timeOf = (at) => `${fmtTime(at)} UTC`

export const PRIORITY_TEXT = Object.freeze({ high: 'High: look at this seller first', normal: 'Normal: in the usual order', low: 'Low: can wait longer than others' })
export const priorityText = (priority) => wordsOf(PRIORITY_TEXT, priority) ?? 'Not known'

/** One sentence for each finding of detection/findings.js, with the harmless cause beside it. */
export const REASON_TEXT = Object.freeze({
  identity_malformed: 'The number of the ID document cannot be right as it is written. That can be a slip.',
  identity_mismatch: 'The ID document belongs to another name. That can also be a changed name or a slip.',
  identity_not_verified: 'The ID document is not known to those who were asked. Their data can have gaps.',
  identity_confirmed: 'The identity was confirmed.',
  business_mismatch: 'The business register has other details under this number. That can be a slip.',
  business_not_verified: 'The business register does not know the business. It can be very new.',
  business_register_inactive: 'The business is closed according to the register. Some owners only forgot a filing.',
  business_confirmed: 'The business is in the register and active.',
  address_mismatch: 'The address belongs to another place. Maps have errors too.',
  address_not_verified: 'Nobody who was asked knows the address. New buildings and the country are often missing.',
  address_confirmed: 'The address exists.',
  sanctions_list_match: 'The name is like one on a sanctions list. Most such matches are other people with the same name.',
  sanctions_confirmed: 'No match was found on the sanctions list.',
  fraud_lists_list_match: 'The e-mail address was reported for fraud or spam before. Somebody else may have misused it.',
  fraud_lists_confirmed: 'The e-mail address was not reported on a fraud list.',
  bank_malformed: 'The bank code cannot be right as it is written. That is mostly a slip.',
  bank_mismatch: 'The bank account belongs to another name. That can also be a spouse or an earlier name.',
  bank_not_verified: 'The bank account could not be found. That can be a slip.',
  bank_confirmed: 'The bank account is in the name of the seller.',
  credit_mismatch: 'The credit file belongs to somebody else. Files can also be mixed up.',
  credit_not_verified: 'The credit check could not confirm the history, or found debts. Most people with debts are honest.',
  credit_confirmed: 'The credit history was confirmed.',
  email_malformed: 'The e-mail address cannot be right as it is written. That can be a slip.',
  email_disposable: 'The e-mail address is a throwaway one. Some people use one against advertising.',
  email_undeliverable: 'E-mail to this address cannot be delivered. That can be a slip.',
  email_suspicious: 'The mailbox is used in an unusual way.',
  email_confirmed: 'The e-mail address works.',
  ip_anonymous_network: 'The connection hides where it comes from. Many people do that for privacy.',
  ip_hosting_network: 'The connection comes from a data centre. Some firms go out through one.',
  ip_abuse_reports: 'The internet address was reported for misuse. It can have a new owner by now.',
  ip_confirmed: 'The connection is an ordinary one.',
  linked_to_blocked: 'The seller has the bank account, tax id, ID document or register number of a blocked seller. That can also be a spouse or partner.',
  near_blocked: 'A blocked seller is near, over contact details, another seller or a detail that many share. Families, accountants and offices have that too.',
  strong_links_several: 'The seller shares a bank account, tax id, ID document or register number with several others. That can be a family business or one owner with several shops.',
  shared_contact: 'Another seller has the same e-mail address or phone number. Couples, accountants and agencies often do.',
  crowd: 'More than ten sellers have the same number or contact detail. That can be the clients of one accountant.'
})
export const reasonText = (code) => wordsOf(REASON_TEXT, code) ?? 'A finding that this page does not know.'
/** For the list, where a line has little room. */
export const SHORT_REASON = Object.freeze({
  identity_malformed: 'ID number not possible', identity_mismatch: 'ID document of another name', identity_not_verified: 'ID document not known',
  business_mismatch: 'other details in the register', business_not_verified: 'business not in the register', business_register_inactive: 'business closed',
  address_mismatch: 'address in another place', address_not_verified: 'address not known', sanctions_list_match: 'possible match on a sanctions list', fraud_lists_list_match: 'e-mail address reported',
  bank_malformed: 'bank code not possible', bank_mismatch: 'bank account of another name', bank_not_verified: 'bank account not found', credit_mismatch: 'credit file of somebody else', credit_not_verified: 'credit history not confirmed',
  email_malformed: 'e-mail address not possible', email_disposable: 'throwaway e-mail address', email_undeliverable: 'e-mail cannot be delivered', email_suspicious: 'unusual mailbox',
  ip_anonymous_network: 'connection hides its origin', ip_hosting_network: 'connection from a data centre', ip_abuse_reports: 'internet address reported',
  linked_to_blocked: 'linked to a blocked seller', near_blocked: 'a blocked seller is near', strong_links_several: 'strong links to several sellers', shared_contact: 'shared contact details', crowd: 'detail that many share'
})

const amount = (n) => `${Math.abs(n)} ${Math.abs(n) === 1 ? 'point' : 'points'}`
export const pointsText = ({ points }) => (points > 0 ? `${amount(points)} towards an earlier look` : points < 0 ? `${amount(points)} towards a later look` : 'no points')

/** The reasons in the three groups of the page. A finding without points changes nothing, whichever side it is on. */
export function reasonGroups(reasons) {
  return [
    { title: 'Speaks for an earlier look', list: reasons.filter(r => r.points > 0) },
    { title: 'Speaks for the seller', list: reasons.filter(r => r.points < 0) },
    { title: 'Found, but without weight for the order', list: reasons.filter(r => r.points === 0) }
  ].filter(g => g.list.length > 0)
}

const FIRST = 'A possible match on a sanctions list is always looked at first, whatever the points are.'
const LITTLE = 'Too little is known to say that this seller is urgent or can wait: fewer than two checks gave an answer.'
export const NOTE_TEXT = Object.freeze({ sanctions_match_first: FIRST, too_little_known: LITTLE })
/** The parts that detection/view.js can name. */
export const PART_TEXT = Object.freeze({
  checks: 'some of the checks', links: 'links to other sellers', duplicates: 'the search for other sellers with the same details', identity: 'the identity check', business: 'the check of the business register', address: 'the address check',
  sanctions: 'the sanctions list check', fraud_lists: 'the fraud list check', bank: 'the bank account check', credit: 'the credit check', email: 'the e-mail check', ip: 'the check of the internet connection'
})
const UNREAD = 'unread_'
/** A sentence for each note; the parts that were not read in one. */
export function noteLines(notes) {
  const parts = notes.filter(n => n.startsWith(UNREAD)).map(n => wordsOf(PART_TEXT, n.slice(UNREAD.length)) ?? 'another part')
  return [...notes.map(n => wordsOf(NOTE_TEXT, n)).filter(Boolean), ...(parts.length > 0 ? [`Not counted, because it is missing or could not be read: ${inARow([...new Set(parts)])}.`] : [])]
}

export const answeredText = ({ answered, of }) => `${answered} of ${of} checks gave an answer. A check without an answer counts neither for nor against the seller.`
export function madeText({ at, version, checksAt, checksRenewedAt, linksAt }) {
  const checks = `the checks of ${timeOf(checksAt)}${checksRenewedAt ? `, made again ${timeOf(checksRenewedAt)}` : ''}`
  return `Worked out ${timeOf(at)} from ${checks}${linksAt ? `, and the links of ${timeOf(linksAt)}` : '; links were not known'}. Rules ${version}.`
}
const RENEWED = { checks: 'checks', links: 'links to other sellers' }
export function outdatedText({ renewed }) {
  const parts = renewed.map(r => wordsOf(RENEWED, r)).filter(Boolean)
  return `From older data: the ${inARow(parts.length > 0 ? parts : ['data'])} of this seller have changed since. With the newer ones the priority can be another one.`
}

/** Why a priority can rest on details that the seller has changed since (OLDER in detection/view.js). */
export const OLDER_TEXT = Object.freeze({
  answer_dropped: 'From older details: this priority counts an answer of an outside check that is not known to be about the details stated now. Without it the priority can be another one.',
  answer_set_aside: 'An answer of an outside check is not counted in this priority, because it was about other details, was stored with another key or cannot be read. A person should know of it.',
  checks_before_change: 'Perhaps from older details: this seller has stated different details over time, and the links were read again after the checks. The checks can be about the earlier details.'
})
export const OLDER_SHORT = Object.freeze({
  answer_dropped: 'an outside answer may be about older details', answer_set_aside: 'an outside answer is not counted', checks_before_change: 'the checks may be about older details'
})
/** All that has to be said about a priority that is not current. */
export function outdatedLines(priority) {
  const older = priority.older.map(code => wordsOf(OLDER_TEXT, code)).filter(Boolean)
  return priority.renewed.length > 0 || older.length === 0 ? [outdatedText(priority), ...older] : older
}

// ── the list of waiting sellers ──
export const ORDERS = Object.freeze([['signup', 'Earliest sign-up first'], ['priority', 'Review priority first']])
export const GROUP_TITLE = Object.freeze({ high: 'High', normal: 'Normal', none: 'Not assessed', low: 'Low' })
export const GROUP_NOTE = Object.freeze({ none: 'For these sellers there is no priority. That does not mean that they can wait.' })
const NO_PRIORITY = { unreadable: 'Priority not readable', unavailable: 'Priority not available' }
export const badgeText = ({ group, state }) => (group === 'none' || !wordsOf(GROUP_TITLE, group) ? wordsOf(NO_PRIORITY, state) ?? 'Not assessed' : `${GROUP_TITLE[group]} priority`)
/** The words beside a seller of the list; null when there is nothing to say. */
export function whyLine({ reasons, notes, state, renewed = [], older = [] }) {
  const olderWords = older.map(code => wordsOf(OLDER_SHORT, code)).filter(Boolean)
  const why = [
    ...(notes.includes('sanctions_match_first') ? [SHORT_REASON.sanctions_list_match] : []),
    ...reasons.filter(r => !(r === 'sanctions_list_match' && notes.includes('sanctions_match_first'))).map(r => wordsOf(SHORT_REASON, r)).filter(Boolean),
    ...(notes.includes('too_little_known') ? ['too little known'] : []), ...(state === 'outdated' && (renewed.length > 0 || olderWords.length === 0) ? ['from older data'] : []), ...olderWords
  ]
  return why.length > 0 ? `${why[0][0].toUpperCase()}${why.join('; ').slice(1)}` : null
}
export const signedUpText = ({ signedUpAt }) => (signedUpAt ? `Signed up ${timeOf(signedUpAt)}` : 'Time of the sign-up not known')
const numberText = (n) => n.toLocaleString('en-US')
export const countText = ({ sellers, more }) => (more
  ? `More than ${numberText(sellers.length)} sellers wait for a review. Only the ${numberText(sellers.length)} that signed up first are listed and compared.`
  : `${numberText(sellers.length)} ${sellers.length === 1 ? 'seller waits' : 'sellers wait'} for a review.`)
/** Sellers whose evaluation failed are not under review; null when there are none. */
export const failedText = ({ evaluationFailed: n }) => (n > 0
  ? `${numberText(n)} ${n === 1 ? 'seller is' : 'sellers are'} not in this list because the evaluation failed. A person has to look at ${n === 1 ? 'that seller' : 'them'} too.`
  : null)
export const orderText = (order) => (order === 'priority'
  ? 'Sorted by review priority: a possible match on a sanctions list before all others, then by priority and points. Where these are equal, the earliest sign-up is first.'
  : 'Sorted by time of sign-up.')

/** The first `shown` sellers in groups: one without a title in the order of sign-up, else one for each priority, with the number of all in it. */
export function groupsOf(sellers, order, shown) {
  if (order !== 'priority') return sellers.length > 0 ? [{ key: 'all', title: null, count: sellers.length, list: sellers.slice(0, shown) }] : []
  const placed = [...sellers].sort((a, b) => a.place - b.place)
  const keyOf = (s) => (Object.hasOwn(GROUP_TITLE, s.group) ? s.group : 'none')
  const visible = placed.slice(0, shown)
  return [...new Set(visible.map(keyOf))].map(key => ({ key, title: GROUP_TITLE[key], count: sellers.filter(s => keyOf(s) === key).length, list: visible.filter(s => keyOf(s) === key) }))
}
