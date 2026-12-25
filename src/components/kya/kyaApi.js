// src/components/kya/kyaApi.js — every KYA page request (plan K1 ruling 23). Admin data only with the saved admin token;
// analyst actions also send the saved per-reviewer token as a header (never in a URL or a body).
import { requestJson, hasAdminToken } from '../trust-safety/governance/govApi'
import { reviewerHeaders } from '../trust-safety/adminToken'

export const KYA = '/api/kya'
export const kyaRequest = (path, opts) => requestJson(KYA, path, opts)
export const kyaAdmin = (path) => requestJson(KYA, path, { admin: true })
/** An action with both tokens. */
export const kyaPost = (path, body) => requestJson(KYA, path, { method: 'POST', admin: true, headers: reviewerHeaders(), body })
export const kyaAnalystAction = (path, reasonCode) => kyaPost(path, { reasonCode })
/** Open safety reads (GET /policies: every policy with its mode). */
export const safetyRequest = (path) => requestJson('/api/trust-safety', path)
export { hasAdminToken }
