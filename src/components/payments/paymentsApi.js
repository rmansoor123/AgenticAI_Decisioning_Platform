// src/components/payments/paymentsApi.js — requests for the Payments pages (checkout data only with the saved admin token).
import { requestJson, hasAdminToken } from '../trust-safety/governance/govApi'

export const PAYMENTS_RISK = '/api/payments/risk'
export const paymentsRequest = (path, opts) => requestJson(PAYMENTS_RISK, path, opts)
export { hasAdminToken }
