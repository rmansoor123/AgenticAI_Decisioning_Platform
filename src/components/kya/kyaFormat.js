// src/components/kya/kyaFormat.js — pure helpers for the KYA pages (tested from backend/services/kya/__tests__).
export const STATUS_CLASS = Object.freeze({
  pending: 'bg-amber-500/15 text-amber-300', active: 'bg-emerald-500/15 text-emerald-300', restricted: 'bg-orange-500/15 text-orange-300',
  suspended: 'bg-red-500/15 text-red-300', rotated: 'bg-sky-500/15 text-sky-300', revoked: 'bg-red-500/15 text-red-300', retired: 'bg-gray-700/60 text-gray-300',
  expired: 'bg-gray-700/60 text-gray-300'
})
export const VERDICT_CLASS = Object.freeze({ verified: 'text-emerald-300', unverified: 'text-amber-300', invalid: 'text-red-300' })
/** Mirrors services/kya/constants.js ANALYST_REASONS (pinned equal by ui-kya-format.test.js). */
export const ANALYST_REASONS = Object.freeze(['kyb_verified', 'kyb_override_documented', 'abuse_reports', 'verification_failures', 'key_compromise_suspected', 'sanctions_review', 'business_closed', 'appeal_upheld', 'other_documented'])
/** The analyst transitions of plan K1 ruling 11, by current status. */
export const ACTIONS_FOR = Object.freeze({ pending: ['activate', 'suspend'], active: ['restrict', 'suspend'], restricted: ['reinstate', 'suspend'], suspended: ['reinstate'] })
export const ACTION_LABELS = Object.freeze({ activate: 'Activate', restrict: 'Restrict', suspend: 'Suspend', reinstate: 'Reinstate', revoke: 'Revoke key' })
/** A key's badge: the server's status, never in the colour of a usable key once the server says it has expired. */
export const keyBadge = (k) => (k.expired ? { className: STATUS_CLASS.expired, note: 'expired' } : { className: STATUS_CLASS[k.status] ?? '', note: '' })

export const PAGE_SIZE = 50
const MAX_OFFSET = 10000   // the API refuses a larger one
/** The pager of a list read with `offset`: its position text and the offsets of the pages beside it (null: none). Without
 *  `shown` the page is still loading, or it failed. */
export function pageInfo({ offset, shown, total }) {
  const next = offset + PAGE_SIZE
  return {
    text: shown === undefined ? `page ${Math.floor(offset / PAGE_SIZE) + 1} of ${Math.max(1, Math.ceil(total / PAGE_SIZE))}` : shown > 0 ? `${offset + 1}–${offset + shown} of ${total}` : `none of ${total} on this page`,
    prev: offset > 0 ? Math.max(0, offset - PAGE_SIZE) : null,
    next: next < total && next <= MAX_OFFSET ? next : null
  }
}
/** `pending` is the KYB queue: longest wait first (at most 200, no offset). The other lists are newest first, by page. */
export const operatorsPath = (filter, offset) => (filter === 'pending' ? '/kyb-queue' : `/operators?limit=${PAGE_SIZE}&offset=${offset}${filter === 'all' ? '' : `&status=${filter}`}`)
export const emptyRequestsText = (verdict) => `No ${verdict === 'all' ? '' : `${verdict} `}signed requests in this window.`
/** Destructive actions ask for an in-page confirmation first. */
export const needsConfirm = (action) => action === 'suspend' || action === 'revoke'
export const CONFIRM_TEXT = Object.freeze({
  suspend: 'Its signed requests will no longer be accepted.',
  revoke: 'The key stops working at once and cannot be restored.',
  revokeRoot: 'The operator can then no longer manage its keys, and a pending operator can no longer be activated. The key stops at once and cannot be restored. The operator\'s agent keys keep working, including any registered with a stolen root key: suspend the operator to stop them.'
})
export const CODE_TEXT = Object.freeze({
  second_reviewer_required: 'This step needs a different reviewer: save the second reviewer\'s token and try again.',
  transition_not_allowed: 'Not allowed from the operator\'s current status.',
  root_key_revoked: 'The operator\'s root key has been revoked, so it could never sign a request: it cannot be activated.',
  reason_invalid: 'Pick a reason.',
  key_already_revoked: 'The key is already revoked.',
  operator_not_found: 'Operator not found.',
  key_not_found: 'Key not found.',
  overview_unavailable: 'temporarily unavailable, try again in 15 seconds',
  hash_key_missing: 'KYA is off: KYA_HASH_KEY is not set.',
  hash_key_invalid: 'KYA is off: KYA_HASH_KEY is not valid.',
  migration_030_missing: 'KYA is off: apply migration 030.',
  migration_031_missing: 'Verification is off: apply migration 031. The other KYA pages keep working.',
  migration_032_missing: 'Behaviour, farms and reputation are off: apply migration 032. The other KYA pages keep working.',
  intelligence_off: 'Behaviour, farms and reputation are off.',
  farm_not_found: 'Agent farm not found.',
  verification_not_found: 'Verification not found.',
  core_off: 'KYA is off: its core did not start.',
  disabled_by_env: 'KYA is off: disabled by configuration.',
  not_started: 'KYA is off: it has not started yet.',
  stopped: 'KYA is off: it has been stopped.',
  kya_unavailable: 'KYA is off: it is not available on this server.',
  db_probe_failed: 'KYA is off: the database check at start failed.',
  start_failed: 'KYA is off: it failed to start.',
  config_invalid: 'KYA is off: its configuration is not valid.',
  application_rate_limited: 'Too many applications from this address: try again in an hour.',
  applications_full: 'New applications are paused: too many operators wait for a review.',
  kya_store_timeout: 'The database did not answer in time.',
  kya_error: 'The server could not complete the request.',
  dependency_error: 'A service that KYA depends on failed.',
  invalid_request: 'The server refused the request as not valid.',
  invalid_id: 'The server refused the id as not valid.',
  invalid_path: 'The server refused the address as not valid.'
})
export function fmtCents(cents, currency) {
  if (!Number.isFinite(cents)) return '—'
  return `${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency ?? ''}`.trim()
}
export const spentRatio = (spent, cap) => (cap > 0 && Number.isFinite(spent) ? Math.min(1, Math.max(0, spent / cap)) : 0)
export const codesText = (codes) => (Array.isArray(codes) && codes.length ? codes.join(', ') : '—')

// ---- verifications (plan K2)
/** The result of the one held-out evaluation, unsoftened. Change it only with a new evaluation. */
export const HIJACK_NOTE = 'Hijack detection found 0 of 24 simulated hijacks in its evaluation. A clear result here is not proof of safety.'
export const SHADOW_NOTE = 'All four KYA policies only record what they would have done (shadow): no checkout is refused, held or sent to review by them, and no operator is restricted.'
/** Mirrors services/kya/policies/kya-pack.js KYA_POLICY_IDS (pinned equal by ui-kya-format.test.js). */
export const KYA_POLICIES = Object.freeze(['TS-KYA-REFUSE', 'TS-KYA-STEPUP', 'TS-KYA-REVIEW', 'TS-KYA-RESTRICT'])
/** The modes in which a policy does nothing to a checkout, and those in which it can. */
const QUIET_MODES = ['draft', 'retired', 'shadow', 'flag']
const ACTING_MODES = ['escalate', 'block']
/** What the four policies are set to do, from the server's policy list (null: not read). Without all four known modes nothing is claimed;
 *  the list does not carry the kill switch, so a mode is only what a policy is set to. */
export function policyModeNote(policies) {
  const modes = KYA_POLICIES.map(id => (Array.isArray(policies) ? policies.find(p => p?.policyId === id)?.mode : null))
  if (!modes.every(m => QUIET_MODES.includes(m) || ACTING_MODES.includes(m))) return 'The modes of the four KYA policies are not known: this page cannot say whether they only record or also act.'
  if (modes.every(m => m === 'shadow')) return SHADOW_NOTE
  const setTo = `${KYA_POLICIES.map((id, i) => `${id} is set to ${modes[i]}`).join(', ')}.`
  return `${modes.some(m => ACTING_MODES.includes(m)) ? 'Not all of the KYA policies only record' : 'None of the KYA policies is set to act on a checkout'}: ${setTo}`
}
export const DECISION_TEXT = Object.freeze({ submit: 'submit', refuse: 'refuse', confirm: 'principal confirms', duplicate: 'duplicate' })
export const OUTCOME_TEXT = Object.freeze({ would_have: 'would have', flagged: 'flagged', review_queued: 'review queued', executed: 'executed' })
/** No colour of approval at any level. */
export const HIJACK_CLASS = Object.freeze({ 0: 'text-gray-400', 1: 'text-amber-300', 2: 'text-orange-300', 3: 'text-red-300' })
export const plain = (code) => (typeof code === 'string' && code ? code.replaceAll('_', ' ') : '—')
export const headroomText = (h) => (Number.isFinite(h) ? `${Math.round(h * 100)} %` : '—')
/** Only a verified checkout is checked for hijacking. */
export function hijackText({ result, hijack }) {
  if (result !== 'verified' || !hijack) return 'not checked'
  return `${hijack.level} (${hijack.signals.length ? hijack.signals.join(', ') : 'no signal found'})${hijack.degraded ? ' · check incomplete' : ''}`
}
/** `open`: the purchase holds a reservation and the issuer has not decided, or its decision never arrived. */
export const outcomeText = (v) => v.outcome ?? (v.reservationId ? 'open' : '—')
export function verificationsPath({ hours, result, minLevel, cursor }) {
  const q = new URLSearchParams({ hours: String(hours), limit: String(PAGE_SIZE) })
  if (result !== 'all') q.set('result', result)
  if (minLevel > 0) q.set('minLevel', String(minLevel))
  if (cursor) q.set('cursor', cursor)
  return `/verifications?${q}`
}
/** A mandate's lists as the server summarises them: every list it has must match; an empty one does not limit. */
export function scopeText(scope) {
  const n = scope?.counterpartyCount
  const parts = []
  if (scope?.categories?.length) parts.push(`categories: ${scope.categories.join(', ')}`)
  if (n > 0) parts.push(`${n} ${n === 1 ? 'counterparty' : 'counterparties'}`)
  return parts.length ? parts.join(' · ') : 'not limited by a list'
}
/** What the server answered to an analyst action. */
export function actionResultText(action, result) {
  if (result?.pendingSecondReview) return `First approval recorded (${ACTION_LABELS[action] ?? action}): a second, different reviewer must confirm before anything changes. A second reviewer is needed to activate an operator without a KYB approve or related to a suspended one, and to reinstate from suspended.`
  return `Done: status is now ${result?.status}.`
}
/** A refusal has an HTTP status; without one the request may still have been applied. */
export const actionErrorNote = (label, e) => `${label} ${e?.status ? 'failed.' : 'was not confirmed: check the current status.'} ${errorText(e)}`
/** One sentence for a failed request; a code without a sentence here is shown as it is. */
export function errorText(e) {
  if (e?.reviewerRequired) return 'A valid reviewer token is required for this action (npm run safety:reviewers).'
  // 503 with adminRequired: no admin token is configured on the server, and its own message says so
  if (e?.adminRequired && e.status !== 503) return 'The admin token is missing or was rejected: save it on the Review Queue page, then retry.'
  if (e?.status === 403) return 'The server refused this request: it is not allowed from here (403).'
  if (e?.migrationRequired) return CODE_TEXT[['migration_031_missing', 'migration_032_missing'].includes(e.message) ? e.message : 'migration_030_missing']
  const code = e?.message
  if (!code) return 'Request failed.'
  if (Object.hasOwn(CODE_TEXT, code)) return CODE_TEXT[code]
  const at = code.indexOf(':')   // an off reason with its cause, `<reason>:<cause>`
  const head = at > 0 ? code.slice(0, at) : ''
  return Object.hasOwn(CODE_TEXT, head) ? `${CODE_TEXT[head]} (${code})` : code
}

// ---- agent farms and reputation (plan K3)
export const FARM_SHADOW = 'Shadow: nothing was blocked.'
/** What a farm does and does not do; shown with every farm list and reputation score. */
export const FARM_EFFECT = 'A farm is a finding to check, not a verdict. Finding one blocks no checkout and restricts nobody. It is recorded and it lowers the operator\'s reputation, which can only recommend a restriction to an analyst. The behaviour and reputation numbers can add a few points to a Payments risk score.'
export const FARM_LOOKALIKES = 'Honest businesses can look like this: offices, IT procurement and charities that deliver to two sites, schools with one card, student halls with a shared PC, travel desks with a corporate code, public kiosks, a dropshipper with repeat customers, and agents that share one cloud browser. Rule these out before you conclude anything about the operator.'
export const FAMILY_TEXT = Object.freeze({ testing: 'Card testing', scalping: 'Scalping', promo_abuse: 'Promo code abuse', reselling: 'Reselling' })
export const percentText = (v, digits = 0) => (Number.isFinite(v) ? `${Number((v * 100).toFixed(digits))} %` : '—')
/** Every condition of the farm rule: its name, whether its value is a share, and the value as a part of a sentence. A share is of
 *  the linked group's own purchases, not of everything the operator does. */
export const CONDITIONS = Object.freeze({
  instruments_per_device: { label: 'Cards tried on one device (24 h)', say: (v) => `${v} cards tried on one device` },
  declined_share: { label: 'Share of payments declined (24 h)', share: true, say: (v) => `${v} of its payments declined` },
  principals_per_device: { label: 'Principals on one device (7 days)', say: (v) => `${v} principals on one device` },
  resale_share: { label: 'Share of purchases easy to resell (24 h)', share: true, say: (v) => `${v} of the linked group's purchases are easy to resell` },
  counterparty_focus: { label: 'Share of purchases at one counterparty (3 h)', share: true, say: (v) => `${v} of its purchases at one counterparty` },
  shared_destinations: { label: 'Addresses used by two or more principals (7 days)', say: (v) => `${v} delivery addresses used by more than one of them` },
  principals_per_instrument: { label: 'Principals on one card (7 days)', say: (v) => `${v} principals on one card` },
  operator_principals: { label: 'Principals in the linked group (24 h)', say: (v) => `${v} principals in the group` },
  promo_principals: { label: 'Principals on one promo code (24 h)', say: (v) => `${v} principals on one promo code` },
  principals_per_destination: { label: 'Principals at one address (7 days)', say: (v) => `${v} principals at one address` }
})
export const conditionLabel = (id) => CONDITIONS[id]?.label ?? plain(id)
export const conditionValue = (id, v) => (!Number.isFinite(v) ? '—' : CONDITIONS[id]?.share ? percentText(v) : String(Number(v.toFixed(2))))
const sayCondition = (id, v) => (CONDITIONS[id] ? CONDITIONS[id].say(conditionValue(id, v)) : `${plain(id)} ${conditionValue(id, v)}`)
const some = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
export const NODE_KINDS = Object.freeze([['operator', 'operator'], ['agents', 'agent'], ['principals', 'principal'], ['instrument', 'card'], ['device', 'device'], ['destination', 'delivery address', 'delivery addresses']])
export const nodeText = (nodes) => NODE_KINDS.map(([key, one, many]) => some(nodes?.[key] ?? (key === 'operator' ? 1 : 0), one, many)).join(', ')
/** Why this is a farm, in words: what its principals share, and what each abuse family saw when it was met. */
export function farmReason(farm) {
  const shared = NODE_KINDS.slice(3).filter(([key]) => farm.shared?.[key] > 0).map(([key, one, many]) => some(farm.shared[key], one, many))
  const listed = shared.length > 1 ? `${shared.slice(0, -1).join(', ')} and ${shared.at(-1)}` : shared[0]
  const who = `${farm.memberCount} principals ${listed ? `share ${listed}` : 'are linked to each other'}.`
  const seen = Object.entries(farm.evidence ?? {}).map(([family, values]) => `${FAMILY_TEXT[family] ?? plain(family)}: ${Object.entries(values).map(([id, v]) => sayCondition(id, v)).join('; ')}.`)
  return [who, ...seen].join(' ')
}
export const CLOSED_TEXT = Object.freeze({ stale: 'no new evidence for 24 h', evidence_gone: 'a later check no longer finds it', superseded: 'merged into another farm' })
/** Where it comes from, when it was first seen too late, and why it is closed. */
export function farmNotes(f) {
  return [
    f.originId && `continues an earlier group (${f.originId})`,
    f.foundLate && 'found late: its evidence was already more than 24 h old when first seen, so it is not counted against the operator',
    f.status === 'CLOSED' && f.closedReason && `closed: ${CLOSED_TEXT[f.closedReason] ?? plain(f.closedReason)}${f.closedReason === 'superseded' && f.supersededBy ? ` (${f.supersededBy})` : ''}`
  ].filter(Boolean)
}

export const REPUTATION_TEXT = Object.freeze({
  rep_dead_key_used: 'A dead key was used', rep_mandate_violation: 'Purchase against the mandate', rep_dispute_lost: 'Lost dispute on a verified checkout',
  rep_hijack_incident: 'Hijacked agent purchase', rep_farm_active: 'Active agent farm', operator_failures: 'operator failures'
})
export const reasonName = (code) => REPUTATION_TEXT[code] ?? plain(code)
