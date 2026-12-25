// backend/gateway/request-log.js — the path the gateway prints for a request.
import { INGRESS_BASE } from '../services/kya/constants.js';
import { isKyaIngressPath } from './safety-cors.js';

/** The path as Express gives it, except for the signed KYA ingress: its paths carry mandate ids and key references, so only
 *  the fixed prefix is printed. Decided on `originalUrl`: inside a mounted router `path` no longer has the mount prefix. */
export function logPathOf(req) {
  const path = String(req.originalUrl ?? '').replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0];
  return isKyaIngressPath(path) ? INGRESS_BASE : req.path;
}
