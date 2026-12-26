// src/components/seller-risk/outsideChecksFormat.js — the words of "Checks by an outside service" on the seller page (seller verification Task 4;
// pure, tested from backend/services/seller-risk/__tests__). A code without words here is never shown.
import { fmtTime } from '../ato/atoFormat'

export const SWITCHED_OFF = 'Outside checks are switched off. Earlier requests stay to be seen.'
export const NOT_READ = 'The requests to outside services could not be read now. That says nothing for or against the seller.'
const TEST_ANSWER = 'This is a test answer. It proves nothing.'
const TEST_WAITING = 'It was asked with test keys, so it will be a test answer that proves nothing.'
const NO_PROOF_OF_FRAUD = 'This is no proof of fraud; a person should look at it.'
const NOT_YET = 'This answer is not in the assessment yet.'
const STILL_NOT_RUN = 'Only an answer that counts for or against the seller enters the assessment. So it still says that this check has not been run.'

const SERVICE = { stripe: 'Stripe', plaid: 'Plaid' }
export const serviceText = (provider) => SERVICE[provider] ?? 'an outside service'

const STATE = {
  not_set_up: 'Not set up', never_asked: 'Never asked', starting: 'Being started', waiting: 'Waiting for the seller', answered: 'Answered', ended: 'Ended without a usable answer'
}
export const stateText = (state) => STATE[state] ?? 'Not known'

const CONFIRMED = { identity: 'the document passed, and the name on it is the one that was stated', bank: 'the account belongs to the name that was stated' }
const AGAINST = {
  identity: { mismatch: 'the name on the document is not the one that was stated', not_verified: 'the document or the picture of the person did not pass', malformed: 'the number is not written as such numbers are' },
  bank: { mismatch: 'the account does not fit the one that was stated, or it belongs to another name', not_verified: 'the account did not pass', malformed: 'the number is not written as such numbers are' }
}
const NEITHER = 'That counts neither for nor against the seller.'
/** The service answered; the comparison with what was stated is open. */
const DOUBT = {
  names_not_compared: 'the document passed, but the names could not be compared', owner_unclear: 'the account was found, but it is not clear that it belongs to the stated name',
  account_unclear: 'the bank gave its accounts, but it is not clear that the stated one is among them'
}
/** One code can have several causes that cannot be told apart, so each sentence is true for all of them. */
const UNKNOWN = {
  not_answered: 'No answer: the check ended without one that can be used.', unavailable: 'No answer: none could be read that can be used.',
  not_run: 'No answer that can be used: what is stored of the seller changed while the check was running.',
  not_provided: 'No result: a detail that is needed for the comparison was not stated, or not in a form that can be compared.', simulated_source: 'It says nothing about the seller.'
}
const NOT_SUPPORTED = { identity: 'No result: the service does not support this document, this country or the age of the person.', bank: 'No result: the account or its bank cannot be checked by this service.' }
/** The answer in plain words. */
export function answerText(check, { outcome, reason, doubt = null }) {
  if (outcome === 'confirmed') return `Confirmed: ${CONFIRMED[check] ?? 'the details fit'}.`
  if (outcome === 'contradicted') return `Against the seller: ${AGAINST[check]?.[reason] ?? 'something does not fit'}. ${NO_PROOF_OF_FRAUD}`
  if (reason === 'simulated_source') return UNKNOWN.simulated_source
  if (doubt) return `In doubt: ${DOUBT[doubt] ?? 'the answer could not be compared with what was stated'}. ${NEITHER}`
  return `${(reason === 'not_supported' ? NOT_SUPPORTED[check] : UNKNOWN[reason]) ?? 'No result.'} ${NEITHER}`
}

const NOT_COUNTED = {
  other_details: 'the details of the seller have changed since it was asked, if only in how they are written', other_key: 'it was stored with another key, so it cannot be compared with the details stated now',
  no_key: 'the key for comparing details is not set up', unreadable: 'the stored answer cannot be read', simulated_seller: 'the seller is marked as simulated'
}
export const notCountedText = (why) => `Not counted: ${NOT_COUNTED[why] ?? 'it cannot be compared with the details stated now'}.`
const SAID = { confirmed: ' confirmed the seller', contradicted: ' spoke against the seller' }
const setAsideText = ({ reason, finding }) => (SAID[finding] ? `An earlier answer${SAID[finding]}. ${notCountedText(reason)}` : `There is an earlier answer. ${notCountedText(reason)}`)

function timeText({ state, asked, until, isOver, answered }) {
  if (state === 'not_set_up') return 'This check is not set up, so nobody can be asked.'
  if (state === 'never_asked') return 'No request was made for this seller.'
  if (state === 'starting') return `Asked ${fmtTime(asked)} UTC. The request is not with the seller yet.`
  if (state !== 'waiting') return `Asked ${fmtTime(asked)} UTC, ended ${fmtTime(answered)} UTC.`
  return `Asked ${fmtTime(asked)} UTC. ${isOver ? `The time for the seller ended ${fmtTime(until)} UTC. The last answer has not been read yet.` : `The seller has time until ${fmtTime(until)} UTC.`}`
}

/** Whether the assessment has this finding; one without an assessment lacks nothing. */
const isInAssessment = (honest, check, { outcome, at }) => !honest || honest.checks.some(c => c.check === check && c.outcome === outcome && c.checkedAt === at)
const saysNotRun = (honest, check) => Boolean(honest?.checks.some(c => c.check === check && c.reason === 'not_run'))
/** The states of a newest request that is finished. */
const FINISHED = ['answered', 'ended']
const isFinding = (answer) => answer !== null && answer.outcome !== 'unknown'

/** Everything that is said about one check: { text, isWarning } in order. honest: of the assessment on the page, or null */
export function checkLines(c, honest) {
  const line = (text, isWarning = false) => ({ text, isWarning })
  const against = (answer) => answer.outcome === 'contradicted'
  const counting = c.counted ?? (isFinding(c.answer) && c.notCounted === null ? c.answer : null)
  return [
    line(`${c.provider ? `Service: ${serviceText(c.provider)}. ` : ''}${timeText(c)}`),
    ...(c.answer ? [line(answerText(c.check, c.answer), against(c.answer))] : []),
    ...(c.isTest ? [line(c.answer ? TEST_ANSWER : TEST_WAITING, true)] : []),
    ...(c.notCounted ? [line(notCountedText(c.notCounted), true)] : []),
    ...(c.counted ? [line(`An earlier answer of ${fmtTime(c.counted.at)} UTC counts. ${answerText(c.check, c.counted)}`, against(c.counted))] : []),
    ...c.setAside.map(a => line(setAsideText(a), true)),
    ...(counting && !isInAssessment(honest, c.check, counting) ? [line(NOT_YET, true)] : []),
    ...(!counting && FINISHED.includes(c.state) && saysNotRun(honest, c.check) ? [line(STILL_NOT_RUN)] : [])
  ]
}

/** While everything is off only what was asked before is worth a word. */
export const shownChecks = ({ state, checks }) => (state === 'off' ? checks.filter(c => c.asked !== null) : checks)
