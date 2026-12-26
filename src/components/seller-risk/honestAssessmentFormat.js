// src/components/seller-risk/honestAssessmentFormat.js — the words of the honest assessment on the seller page (seller plan S1 Task 6; pure,
// tested from backend/services/seller-risk/__tests__). A code without words here is shown as it is.
const plain = (code) => (typeof code === 'string' && code ? code.replaceAll('_', ' ') : '—')

export const EFFECT_NOTE = 'The honest assessment is only recorded and has changed nothing. The onboarding decision set the status then; the status may have changed since.'
export const NO_ASSESSMENT = 'No honest assessment is recorded. Either the seller was assessed before honest checks existed, or recording failed.'
export const NO_DECISION = 'No onboarding decision is recorded for this seller, and no honest assessment either.'
export const NOT_STORED = 'This seller is not stored, so there is no onboarding decision to show.'
export const UNREADABLE = 'An honest assessment is stored for this seller, but it could not be read. That says nothing for or against the seller.'
export const ALL_CONFIRMED = 'Every needed check could confirm the seller.'
export const SIMULATED_NOTE = 'This assessment rests on simulated results. It says nothing about a real seller.'
export const OUTCOMES_NOTE = 'Confirmed: a source outside the application agrees. Contradicted: something does not fit and a person should look at it; that is not proof of fraud. Unknown: nobody could say, which counts neither for nor against the seller.'
export const CLAIMS_NOTE = 'These statements came with the application. None of them counts as a confirmation.'
export const NO_PROOF = 'This is no proof that the sellers belong together or did anything wrong: families, accountants and shared offices use the same details.'

const PRESENT = { APPROVE: 'Approved', REVIEW: 'Sent to a person', REJECT: 'Rejected' }
const HONEST = { APPROVE: 'Would be approved', REVIEW: 'Would go to a person' }
export const presentText = (decision) => PRESENT[decision] ?? 'No decision recorded'
export const honestText = (action) => HONEST[action] ?? plain(action)

/** The statuses of the view; anything else is unknown there already. */
export const STATUS_TEXT = Object.freeze({
  PENDING: 'Pending', EVALUATING: 'Being evaluated', EVALUATION_FAILED: 'Evaluation failed', ACTIVE: 'Active', UNDER_REVIEW: 'Under review', SUSPENDED: 'Suspended', BLOCKED: 'Blocked', unknown: 'Unknown'
})
export const statusText = (status) => STATUS_TEXT[status] ?? STATUS_TEXT.unknown

export const CHECK_TEXT = Object.freeze({
  identity: 'Identity', business: 'Business register', address: 'Address', sanctions: 'Sanctions lists', fraud_lists: 'Fraud lists', bank: 'Bank account',
  credit: 'Credit history', email: 'E-mail address', ip: 'Internet connection'
})
export const checkText = (check) => CHECK_TEXT[check] ?? plain(check)

export const OUTCOME_TEXT = Object.freeze({ confirmed: 'Confirmed', contradicted: 'Contradicted', unknown: 'Unknown' })
/** The word carries the meaning; no outcome has the red of a verdict. */
export const OUTCOME_CLASS = Object.freeze({ confirmed: 'bg-emerald-500/15 text-emerald-300', contradicted: 'bg-amber-500/15 text-amber-300', unknown: 'bg-gray-700/60 text-gray-300' })

export const BASIS_TEXT = Object.freeze({
  provider: 'an outside provider', public_list: 'a public list', format: 'how the details are written', platform_record: "the platform's own records", claim: 'only what the seller stated', none: 'nothing'
})
/** The outside services by name; every other source is a tool of the platform and shown as it calls itself. */
const SOURCE_TEXT = { 'stripe-identity': 'Stripe', plaid: 'Plaid' }
export const sourceText = (source) => SOURCE_TEXT[source] ?? source
export const basisText = ({ basis }) => BASIS_TEXT[basis] ?? plain(basis)

/** Mirrors REASON_TEXTS of backend/services/seller-risk/decision.js (pinned equal by ui-honest-format.test.js). */
export const REASON_TEXT = Object.freeze({
  verified: 'could verify the details',
  registered: 'found the business in a register',
  address_exists: 'found that the address exists',
  not_listed: 'found no match on the list',
  deliverable: 'found that e-mail can be delivered',
  no_anonymous_network: 'found no sign that the connection hides its origin',
  malformed: 'found details that are not written correctly',
  mismatch: 'found details that do not match',
  not_verified: 'could not verify the details',
  register_inactive: 'found that the business is no longer active',
  list_match: 'found a possible match on a list',
  disposable: 'found a throwaway e-mail address',
  undeliverable: 'found that e-mail cannot be delivered',
  suspicious: 'found something that looks unusual',
  anonymous_network: 'found that the connection goes through a service that hides its origin',
  hosting_network: 'found a connection from a data centre',
  abuse_reports: 'found that the internet address has been reported for misuse',
  not_run: 'has not been run',
  not_configured: 'is not set up',
  unavailable: 'could not be completed',
  format_only: 'only looked at how the number is written',
  claim_only: 'rests only on what was stated by the seller',
  not_provided: 'lacks information from the seller',
  not_supported: 'cannot handle this case',
  simulated_source: 'gave only made-up test data',
  weak_match: 'found only a faint similarity, which is common for ordinary names',
  not_answered: 'got no answer to the question that matters',
  status_unknown: 'found an entry but not whether it is still active',
  invalid_result: 'gave an answer that cannot be read'
})
export function whyText({ reason }) {
  const text = REASON_TEXT[reason]
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : plain(reason)
}

const CLAIM_TEXT = {
  kycVerified: 'Stated: the identity was already verified.', bankVerified: 'Stated: the bank account was already verified.', preQualified: 'Stated: the seller was already qualified.', idVerification: 'Stated: the ID document passed a check.'
}
export const claimLines = (claims) => Object.keys(CLAIM_TEXT).filter(k => claims?.[k] === true).map(k => CLAIM_TEXT[k])
export const companyText = (claims) => (claims?.isCompany === false
  ? 'The seller is treated as a sole trader, as stated: the check of the business register is not needed.'
  : 'The seller is treated as a company: the check of the business register is needed.')

const KIND_TEXT = { email: 'e-mail address', phone: 'phone number', taxId: 'tax id', businessName: 'business name' }
const SAME = 'with the same e-mail address, phone number, tax id or business name'
export function duplicatesText({ status, count, more, sellers }) {
  if (status !== 'done') return 'The search for other sellers with the same details could not be completed. That does not mean that there are none.'
  if (count === 0) return `No other sellers ${SAME} were found.`
  const listed = more || count > sellers.length ? ` The first ${sellers.length} are listed.` : ''
  return `${more ? `More than ${count}` : count} other ${count === 1 && !more ? 'seller' : 'sellers'} ${SAME}.${listed}`
}
export function sharedText({ kinds, weak }) {
  if (weak) return 'same business name only, which many firms share'
  const names = kinds.map(k => KIND_TEXT[k] ?? plain(k))
  return `same ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}`
}
export const sellerHref = (sellerId) => `/risk-profiles?seller=${encodeURIComponent(sellerId)}`
