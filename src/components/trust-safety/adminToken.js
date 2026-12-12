// Shared actor + admin-token storage for trust & safety pages.
const read = (key) => { try { return localStorage.getItem(key) || '' } catch { return '' } }
const write = (key, value) => { try { localStorage.setItem(key, value) } catch { /* storage unavailable */ } }

export const loadActor = () => read('ts-actor')
export const saveActor = (value) => write('ts-actor', value)
export const loadAdminToken = () => read('ts-admin-token')
export const saveAdminToken = (value) => write('ts-admin-token', value)

export function adminHeaders() {
  return { 'Content-Type': 'application/json', 'X-Safety-Admin-Token': loadAdminToken() }
}

// Per-reviewer identity for appeal decisions (plan e ruling 8/22): issued by `npm run safety:reviewers`, pasted once.
// Kept in localStorage; never displayed in full, logged, or put in a URL.
export const loadReviewerToken = () => read('ts-reviewer-token')
export const saveReviewerToken = (value) => write('ts-reviewer-token', value)
export function reviewerHeaders() {
  return { 'X-Safety-Reviewer-Token': loadReviewerToken() }
}
