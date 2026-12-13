// src/components/ato/atoApi.js — requests for the ATO pages (identity data only with the saved admin token).
import { requestJson, hasAdminToken } from '../trust-safety/governance/govApi'

export const ATO_SECURITY = '/api/ato/security'
export const atoRequest = (path, opts) => requestJson(ATO_SECURITY, path, opts)
export const legacyAtoRequest = (path) => requestJson('/api/ato', path)
export { hasAdminToken }
export const BAND_CLASS = {
  low: 'bg-emerald-500/15 text-emerald-300',
  grey: 'bg-amber-500/15 text-amber-300',
  high: 'bg-red-500/15 text-red-300'
}
export const recoveryRequest = (path, opts) => requestJson(`${ATO_SECURITY}/recovery`, path, opts)
