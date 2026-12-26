// src/components/seller-risk/linkedSellersFormat.js — the words of "Linked sellers" on the seller page (seller plan S2 Task 6; pure, tested from
// backend/services/seller-risk/__tests__). A code without words here is never shown: it becomes "another detail" or is left out.
import { fmtTime } from '../ato/atoFormat'
import { statusText } from './honestAssessmentFormat'

export const LINK_IS_NO_PROOF = 'A link is no proof that the sellers belong together or did anything wrong. It has no effect on the onboarding decision; it is only recorded.'
export const NOT_ASSESSED = 'Links to other sellers have not been assessed yet for this seller. That does not mean that there are none.'
export const CIRCLE_PARTIAL = 'The wider circle could not be read completely.'
export const SIMULATED_LINKS = 'These are simulated sellers. That says nothing about real ones.'
const UNREADABLE = 'An assessment of links is stored for this seller, but it could not be read. That says nothing for or against the seller.'

/** The kinds of links/kinds.js; 'other' stands for one that this page does not know. */
export const KIND_TEXT = Object.freeze({
  taxId: 'tax id', bankAccount: 'bank account', document: 'ID document', register: 'register number', email: 'e-mail address', phone: 'phone number',
  address: 'address', website: 'website', ip: 'internet connection', businessName: 'business name', other: 'another detail'
})
/** The harmless reasons of links/rules.js. */
export const HARMLESS_TEXT = Object.freeze({
  same_owner: 'one owner with two shops', joint_account_or_same_owner: 'a joint account or one owner with two shops',
  family_accountant_or_agency: 'a family, or the same accountant or agency', shared_building: 'a shared building',
  shared_provider_or_place: 'the same provider or a shared place', common_name: 'a common name'
})
const STRENGTH_TEXT = { strong: 'Strong link', possible: 'Possible link' }
const BECAUSE = {
  contact: 'a blocked seller has the same e-mail address and phone number, as families, accountants and agencies often do',
  two_steps: 'a seller linked with this one is in turn linked with a blocked seller',
  crowd: 'a detail that many sellers share is also used by a blocked seller'
}
const NOW = {
  linked_to_blocked: 'this seller would be linked to a blocked seller', near_blocked: 'a blocked seller would be noted near this one', none: 'no link to a blocked seller would be found'
}
const NOW_UNKNOWN = 'What the result would be with the status that the sellers have now is not known, because not all of them were asked about.'
/** The stored mark does not tell the two apart. */
const THEN_BLOCKED = 'was blocked or had been blocked before'
const OFF = { hash_key_missing: 'no key for it is set up', hash_key_invalid: 'the key for it cannot be used' }

const wordsOf = (table, code) => (Object.hasOwn(table, code) ? table[code] : null)
const inARow = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0])
function kindNames(kinds) {
  const known = [...new Set(kinds)].filter(k => k !== 'other' && wordsOf(KIND_TEXT, k)).map(k => KIND_TEXT[k])
  return inARow(kinds.some(k => k === 'other' || !wordsOf(KIND_TEXT, k)) ? [...known, KIND_TEXT.other] : known)
}
const upper = (text) => `${text[0].toUpperCase()}${text.slice(1)}`
const timeOf = (at) => `${fmtTime(at)} UTC`

/** Whether the question for links was answered. Without an answer, what the older search found is still worth showing. */
export const hasAnswer = (linked) => ['linked_to_blocked', 'near_blocked', 'none'].includes(linked?.state)
/** Whether there is something found to show; also when the own details were read in part only and the answer is not known. */
export const hasSellers = (linked) => hasAnswer(linked) || (linked?.state === 'unavailable' && linked.count !== null)

function unreadText({ notCompared: { unread } }) {
  if (unread === null) return 'Whether other sellers have still to be compared is not known.'
  const { count, more } = unread
  if (count === 0) return more ? 'Some sellers may not have been compared yet.' : null
  return `${more ? 'At least ' : ''}${count} ${count === 1 ? 'seller has' : 'sellers have'} not been compared yet.`
}
/** "Not known" is a line like the others; what is known stands in the sentence of the result. */
const isSoFar = (linked) => linked.state === 'none' && linked.notCompared.unread !== null && unreadText(linked) !== null

/** What was not compared, a sentence each, without what the result says already. */
export function notComparedLines(linked) {
  const { group, own, gone, kinds } = linked.notCompared
  const unreadable = [
    kinds === null && 'Which details of this seller could not be compared is not known.',
    kinds?.length > 0 && `Stated by this seller but not compared, because it cannot be read: ${kindNames(kinds)}.`
  ]
  // without a detail of its own the others do not matter
  const others = linked.comparable === false ? [] : [
    !isSoFar(linked) && unreadText(linked),
    group && CIRCLE_PARTIAL,
    own && 'This seller has more details than were read.',
    gone === 1 && '1 seller with the same details is no longer stored, so nothing can be said about that one.',
    gone > 1 && `${gone} sellers with the same details are no longer stored, so nothing can be said about them.`
  ]
  return [...others, ...unreadable].filter(Boolean)
}

function noneText(linked) {
  const { count, crowds, now } = linked
  if (!linked.comparable) return 'Nothing to compare: this seller has stated no detail that can be compared.'
  const isAlone = count === 0 && crowds.length === 0 && now === null
  const link = isAlone ? 'No link' : 'No link to a blocked seller'
  if (isSoFar(linked)) return `${link} found so far. ${unreadText(linked)}`
  const isWhole = notComparedLines(linked).length === 0
  if (isAlone && isWhole) return 'Nothing found: no other seller has enough details in common with this one.'
  return `${link} was found${isWhole ? '' : ' in what could be compared'}${now === null ? '' : ' at the time'}.`
}
function weakerText({ weaker }) {
  if (!weaker) return null
  const { count, kinds } = weaker
  if (count > 1) return `${count} blocked sellers have weaker links with this one, over ${kindNames(kinds)}`
  return `a blocked seller has the same ${kindNames(kinds)}, which ${kinds.length === 1 ? 'alone is' : 'together are'} a weaker link`
}
/** The result as it was at the assessment, in plain words. */
export function resultText(linked) {
  const { state, because, offReason } = linked
  if (state === 'linked_to_blocked') return 'Linked to a blocked seller: they have a bank account, tax id, ID document or register number in common.'
  if (state === 'near_blocked') return `Noted only: ${because.map(b => (b === 'possible' ? weakerText(linked) : wordsOf(BECAUSE, b))).filter(Boolean).join('; ') || 'a blocked seller is somewhere near this one'}.`
  if (state === 'none') return noneText(linked)
  if (state === 'unavailable') return 'Whether other sellers are linked with this one could not be read. That does not mean that there are none.'
  if (state === 'off') { const why = wordsOf(OFF, offReason); return `The comparison with other sellers is switched off${why ? `: ${why}` : ''}. That does not mean that there are none.` }
  return UNREADABLE
}
export function changeText({ now }) {
  if (now === 'unknown') return NOW_UNKNOWN
  const text = wordsOf(NOW, now)
  return text && `With the status that the sellers have now, ${text}.`
}
export const momentText = ({ at }) => `Assessed ${timeOf(at)}; the result holds for that moment.`
export const storedStatusText = ({ at }) => `The status now could not be read. Shown is what was stored on ${timeOf(at)}.`

export const countText = ({ count, sellers }) => `${count} other ${count === 1 ? 'seller is' : 'sellers are'} linked with this one.${count > sellers.length ? ` The first ${sellers.length} are listed, blocked ones first.` : ''}`
export const strengthText = ({ strength }) => wordsOf(STRENGTH_TEXT, strength) ?? 'Link'
export const sharedText = ({ kinds }) => `Same ${kindNames(kinds)}.`
export function harmlessText({ reasons }) {
  const texts = reasons.map(r => wordsOf(HARMLESS_TEXT, r)).filter(Boolean)
  return texts.length > 0 ? `Can be harmless: ${texts.join('; ')}.` : null
}
export const currentText = ({ current }) => (current ? 'Both sellers still stated these details at the assessment.' : 'At least one of the two had changed some of these details before the assessment.')

/** The word beside the id of a seller who is or was blocked. */
export function badgeText({ status }) {
  if (status === null) return 'Blocked or blocked before'
  return status === 'BLOCKED' ? 'Blocked' : 'Blocked before'
}
export function sellerStatusText({ status, blocked, blockedThen, gone }, { live, at }) {
  if (gone) return `No longer stored. At the assessment the seller ${blockedThen ? THEN_BLOCKED : 'was not blocked'}.`
  if (!live) return `Status on ${timeOf(at)}: ${blockedThen ? 'blocked or blocked before' : 'not blocked'}.`
  const before = blocked && status !== 'BLOCKED' ? ', was blocked before' : ''
  const changed = blocked === blockedThen ? '' : ` This has changed since the assessment${blockedThen ? `, when the seller ${THEN_BLOCKED}` : ''}.`
  return `Status now: ${statusText(status)}${before}.${changed}`
}

export const crowdText = ({ kind, limit, blocked }) => `${upper(kindNames([kind]))} shared by more than ${limit} sellers${blocked ? ', a blocked one among them' : ''}. So many prove no link.`

export function groupText({ group: { count, steps, tooLarge, blockedCount, more, blocked }, live }) {
  const size = tooLarge ? 'The group is too large to judge: more than 200 sellers are connected.' : `${count} other ${count === 1 ? 'seller' : 'sellers'}, ${steps > 1 ? `up to ${steps} steps` : '1 step'} away.`
  if (blockedCount === 0) {
    if (tooLarge) return size
    if (count === 1) return `${size} Not blocked${live ? '' : ' at the assessment'}.`
    return `${size} None of ${more ? 'those that were looked at' : 'them'} ${live ? 'is blocked' : 'was blocked at the assessment'}.`
  }
  const cut = blockedCount > blocked.length ? `; the first ${blocked.length} ${blocked.length === 1 ? 'is' : 'are'} listed` : ''
  return `${size} ${more ? 'At least ' : ''}${blockedCount} of them ${blockedCount === 1 ? 'is blocked or was' : 'are blocked or were'} blocked before${cut}:`
}
export const stepText = ({ step }) => `${step} ${step === 1 ? 'step' : 'steps'} away`
