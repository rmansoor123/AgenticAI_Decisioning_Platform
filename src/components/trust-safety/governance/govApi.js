// src/components/trust-safety/governance/govApi.js — one request helper for the Governance cards.
import { safeJson } from '../../../utils/api'
import { adminHeaders, loadAdminToken } from '../adminToken'

export const GOV = '/api/trust-safety/governance'
export const STATUS_CLASS = {
  covered: 'bg-emerald-500/15 text-emerald-300', partial: 'bg-amber-500/15 text-amber-300', gap: 'bg-red-500/15 text-red-300',
  verified: 'bg-gray-700/60 text-gray-300', secondary: 'bg-sky-500/15 text-sky-300', unverified: 'bg-red-500/15 text-red-300'
}

// Admin-only data is fetched only when an admin token is already saved (existing pattern; nothing new is stored).
export const hasAdminToken = () => loadAdminToken().length > 0

export class GovError extends Error {
  constructor(message, { status = 0, adminRequired = false, reviewerRequired = false, migrationRequired = false, codes = undefined } = {}) {
    super(message)
    this.status = status
    this.adminRequired = adminRequired
    this.reviewerRequired = reviewerRequired
    this.migrationRequired = migrationRequired
    this.codes = Array.isArray(codes) ? codes : undefined
  }
}

// Network/JSON failures collapse to a generic message; API errors keep their code. Shared by the Governance cards and
// the ATO pages (one helper, ATO-1 ruling 21).
export async function requestJson(base, path, { method = 'GET', body, admin = false, headers = {}, signal } = {}) {
  let resp
  let res
  try {
    resp = await fetch(`${base}${path}`, {
      method,
      ...(signal && { signal }),
      headers: { ...(admin ? adminHeaders() : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    res = await safeJson(resp)
  } catch {
    throw new GovError('Could not reach the server')
  }
  if (!resp.ok || !res?.success) {
    const reviewerRequired = res?.reviewerRequired === true
    throw new GovError(res?.error || `Request failed (${resp.status})`, { status: resp.status, reviewerRequired, migrationRequired: res?.migrationRequired === true, codes: res?.codes, adminRequired: res?.adminRequired === true || (resp.status === 401 && !reviewerRequired) })
  }
  return res.data
}

export const govRequest = (path, opts) => requestJson(GOV, path, opts)
