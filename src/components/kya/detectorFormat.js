// src/components/kya/detectorFormat.js — pure helpers for what the pages say about the page classifier and the later assessments (plan K5
// Task 6; tested by ui-kya-detector.test.js). What was not fully checked never reads as clean.
import { HIJACK_CLASS } from './kyaFormat'

/** What the safety lab said last (services/kya/steer-scan.js). */
export const STATE_TEXT = Object.freeze({
  ready: 'answers', never_seen: 'has not answered since the start', failing: 'answers, but the last batch failed', unreachable: 'cannot be reached',
  no_model: 'has no trained model', model_mismatch: 'has another model than the configured one', off: 'is switched off'
})
/** Later assessments are made within this time of the checkout (LATER_WINDOW_MS in services/kya/later-assessment.js). */
const LATER_WINDOW_MS = 24 * 3600 * 1000
const NOT_CLEAN = 'text-amber-300'

/** Made with the page classifier switched on. A row from before, or with it off, says that it did not take part. */
export const hasPageChecks = (h) => h?.pagesUnscored !== undefined
/** Something was not looked at. A page without a classifier result counts, also when nothing is awaited and nothing is `degraded`. */
export const isIncomplete = (h) => h.degraded || h.pagesUnscored > 0
export const fullyChecked = (h) => hasPageChecks(h) && !isIncomplete(h)
const unseenText = (n) => `${n} ${n === 1 ? 'page' : 'pages'} not checked by the page classifier`
/** The colour of a level; an unfinished check without a signal does not get that of a clean one. */
export const levelClass = (h) => (hasPageChecks(h) && isIncomplete(h) && h.level === 0 ? NOT_CLEAN : HIJACK_CLASS[h?.level] ?? '')
/** 'done', 'open' (may still come), 'never' (its time is over), or null: there was nothing to wait for. */
export function laterState(v, now = Date.now()) {
  if (v.hijackLater) return 'done'
  if (!(v.hijack?.pagesPending > 0)) return null
  return now - Date.parse(v.ts) <= LATER_WINDOW_MS ? 'open' : 'never'
}
/** The mark beside a verification: { text, className }, or null. */
export function checkMark(v, now = Date.now()) {
  if (v.result !== 'verified' || !v.hijack) return null
  const { hijack: first, hijackLater: later } = v
  if (later) {
    const missed = later.pagesUnscored > 0 ? `, ${unseenText(later.pagesUnscored)}` : later.degraded ? ', still not fully checked' : ''
    return { text: `checked again: level ${later.level}${missed}`, className: levelClass(later) }
  }
  if (!hasPageChecks(first)) return { text: 'the page classifier did not take part', className: 'text-gray-500' }
  if (!(first.pagesUnscored > 0)) return null
  return { text: `${unseenText(first.pagesUnscored)}${laterState(v, now) === 'open' ? ' yet, second check open' : ''}`, className: NOT_CLEAN }
}
/** A page that both flagged counts for the classifier: how many the fast layers flagged as well is not stored. */
export function flaggedByText({ steerFlagged, otherFlagged }) {
  return steerFlagged + otherFlagged === 0 ? 'none' : `page classifier ${steerFlagged} · only rules or similarity ${otherFlagged}`
}
export const flaggedBy = (h) => ({ steerFlagged: h?.steerFlagged ?? 0, otherFlagged: Math.max(0, (h?.pagesFlagged ?? 0) - (h?.steerFlagged ?? 0)) })
export const FIRST_REASON = 'right after the checkout'
/** Why the later assessment was made. `scored`: nothing was awaited any more, which is not the same as a result for every page. */
export function laterReason({ reason, pagesUnscored }) {
  if (reason === 'waited') return 'waited long enough, made with what was known'
  if (reason === 'scored') return pagesUnscored === 0 ? 'every page has a result now' : 'nothing is awaited any more, but pages are without a result'
  return reason
}
/** Why there is no later assessment. */
export function noLaterText(v, now = Date.now()) {
  const state = laterState(v, now)
  if (state === 'open') return 'not made yet: it waits for the pages without a result'
  if (state === 'never') return 'never made: not fully checked'
  if (v.hijack.pagesUnscored > 0) return 'none: no result was awaited, not checked by the page classifier'
  return fullyChecked(v.hijack) ? 'not needed: every page had a result' : 'none: no result was awaited, not fully checked'
}

/** One line per agent over these verifications, each by its latest assessment, the level by the higher one (`highestLevel` of the server).
 *  Only a verified checkout is checked. `without`: nothing was missed, but the page classifier took no part. */
export function checksByAgent(rows, agentIds, now = Date.now()) {
  return agentIds.map((agentId) => {
    const own = rows.filter(v => v.agentId === agentId)
    const checked = own.filter(v => v.result === 'verified' && v.hijack)
    const latest = checked.map(v => v.hijackLater ?? v.hijack)
    const sum = (key) => latest.reduce((n, h) => n + flaggedBy(h)[key], 0)
    const complete = latest.filter(fullyChecked).length
    const incomplete = latest.filter(isIncomplete).length
    return {
      agentId, checkouts: own.length, checked: checked.length, complete, incomplete, without: checked.length - complete - incomplete, high: checked.filter(v => v.highestLevel >= 2).length,
      later: checked.filter(v => v.hijackLater).length, open: checked.filter(v => laterState(v, now) === 'open').length, steerFlagged: sum('steerFlagged'), otherFlagged: sum('otherFlagged')
    }
  })
}
