// backend/gateway/request-log.js — the path the gateway prints for a request.
import { INGRESS_BASE } from '../services/kya/constants.js';
import { WEBHOOK_BASE } from '../services/seller-risk/verification/ingress.js';
import { isKyaIngressPath, isVerificationWebhookPath } from './safety-cors.js';

/** The path as Express gives it, except for the signed KYA ingress: its paths carry mandate ids and key references, so only
 *  the fixed prefix is printed; the same for the webhooks of seller verification, where a caller can put anything.
 *  Decided on `originalUrl`: inside a mounted router `path` no longer has the mount prefix. */
export function logPathOf(req) {
  const path = String(req.originalUrl ?? '').replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0];
  if (isVerificationWebhookPath(path)) return WEBHOOK_BASE;
  return isKyaIngressPath(path) ? INGRESS_BASE : req.path;
}
