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
