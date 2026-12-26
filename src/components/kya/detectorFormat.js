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

/** Made with the page classifier; a row from before is shown as it always was. */
export const hasPageChecks = (h) => h?.pagesPending !== undefined
/** The colour of a level; an unfinished check without a signal does not get that of a clean one. */
export const levelClass = (h) => (hasPageChecks(h) && h.degraded && h.level === 0 ? NOT_CLEAN : HIJACK_CLASS[h?.level] ?? '')
/** 'done', 'open' (may still come), 'never' (its time is over), or null: there was nothing to wait for. */
export function laterState(v, now = Date.now()) {
  if (v.hijackLater) return 'done'
  if (!(v.hijack?.pagesPending > 0)) return null
  return now - Date.parse(v.ts) <= LATER_WINDOW_MS ? 'open' : 'never'
}
/** The mark beside a verification: { text, className }, or null. */
export function laterMark(v, now = Date.now()) {
  const state = laterState(v, now)
  if (state === null) return null
  if (state === 'done') return { text: `checked again: level ${v.hijackLater.level}${v.hijackLater.degraded ? ', still not fully checked' : ''}`, className: levelClass(v.hijackLater) }
  const n = v.hijack.pagesPending
  const pages = `${n} ${n === 1 ? 'page' : 'pages'}`
  return { text: state === 'open' ? `${pages} not scored yet, second check open` : `${pages} never scored, not fully checked`, className: NOT_CLEAN }
}
/** A page that both flagged counts for the classifier: how many the fast layers flagged as well is not stored. */
export function flaggedByText({ steerFlagged, otherFlagged }) {
  return steerFlagged + otherFlagged === 0 ? 'none' : `page classifier ${steerFlagged} · only rules or similarity ${otherFlagged}`
}
export const flaggedBy = (h) => ({ steerFlagged: h?.steerFlagged ?? 0, otherFlagged: Math.max(0, (h?.pagesFlagged ?? 0) - (h?.steerFlagged ?? 0)) })
export const FIRST_REASON = 'right after the checkout'
export const LATER_REASON = Object.freeze({ scored: 'every page has a result now', waited: 'waited long enough, made with what was known' })
/** Why there is no later assessment. */
export function noLaterText(v, now = Date.now()) {
  const state = laterState(v, now)
  if (state === 'open') return 'not made yet: it waits for the pages without a result'
  if (state === 'never') return 'never made: not fully checked'
  return v.hijack.degraded ? 'none: no result was on its way, not fully checked' : 'not needed: every page had a result'
}

/** One line per agent over these verifications, each by its latest assessment. Only a verified checkout is checked. */
export function checksByAgent(rows, agentIds, now = Date.now()) {
  return agentIds.map((agentId) => {
    const own = rows.filter(v => v.agentId === agentId)
    const checked = own.filter(v => v.result === 'verified' && v.hijack)
    const latest = checked.map(v => v.hijackLater ?? v.hijack)
    const sum = (key) => latest.reduce((n, h) => n + flaggedBy(h)[key], 0)
    const complete = latest.filter(h => !h.degraded).length
    return {
      agentId, checkouts: own.length, checked: checked.length, complete, incomplete: checked.length - complete, high: latest.filter(h => h.level >= 2).length,
      later: checked.filter(v => v.hijackLater).length, open: checked.filter(v => laterState(v, now) === 'open').length, steerFlagged: sum('steerFlagged'), otherFlagged: sum('otherFlagged')
    }
  })
}
