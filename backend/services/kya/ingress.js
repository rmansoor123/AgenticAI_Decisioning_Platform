// backend/services/kya/ingress.js — the signed agent ingress /api/kya/agent/* (spec §5, plan K1 R4, ruling 18). OFF unless
// KYA_INGRESS_ENABLED is exactly 'true' (404 ingress_disabled); KYA OFF (hash key / migration) -> 503 with the code. The
// signature is the only authentication; responses carry { verdict, codes, requestId?, ref? } only. The raw body (needed for
// Content-Digest) comes from kyaRawBodyParsers(), mounted by the gateway BEFORE the global JSON parser (body-limits.js) and
// by the offline replay: route-scoped 16 KiB, codes-only errors, compressed bodies refused (content-encoding is not signed).
// A body the parser refuses (too large, compressed, cut off) is answered before the verifier runs, so it is not charged to the
// IP limit and not logged: ingressStatus().bodyRefused counts these (per process, whether or not the ingress is enabled).
// The router hands req.body to the verifier as it is: only the verifier decides what counts as "no body". No CORS headers on
// these paths (safety-cors.js).
import express from 'express';
import { errorCode } from './constants.js';
import { publicReason } from './public-codes.js';

export const KYA_INGRESS_LIMIT = '16kb';
/** Codes that appear only in a response (never in kya_requests): the request never reached the verifier, or was refused by
 *  a rate limit or the cap on pending operators. */
export const RESPONSE_ONLY_CODES = Object.freeze(['ingress_disabled', 'kya_unavailable', 'route_unknown', 'body_too_large', 'body_unreadable', 'rate_limited', 'application_rate_limited', 'applications_full']);
export const ingressEnabled = (env = process.env) => env.KYA_INGRESS_ENABLED === 'true';
/** Whether the unsigned run header (SIM_RUN_HEADER) counts. Anyone can send it, so only a gateway that serves the simulator
 *  turns it on; otherwise every row is real. */
export const runTagsEnabled = (env = process.env) => env.KYA_SIM_RUN_TAGS === 'true';

const transport = { bodyRefused: 0 };
export const ingressStatus = () => ({ ...transport });

export function kyaRawBodyParsers() {
  return [
    express.raw({ type: () => true, limit: KYA_INGRESS_LIMIT, inflate: false }),
    (err, _req, res, _next) => {
      transport.bodyRefused++;
      const tooLarge = err?.status === 413;
      res.status(tooLarge ? 413 : 400).json({ verdict: 'invalid', codes: [tooLarge ? 'body_too_large' : 'body_unreadable'] });
    }
  ];
}

export function createKyaIngressRouter({ getRuntime, enabled = () => ingressEnabled(), onError = () => {} }) {
  const router = express.Router();
  const report = (err) => { try { onError(errorCode(err)); } catch { /* reporting never changes an answer */ } };
  router.use((_req, res, next) => {
    if (!enabled()) return res.status(404).json({ verdict: 'unverified', codes: ['ingress_disabled'] });
    let rt = null;
    try { rt = getRuntime?.() ?? null; } catch (err) { report(err); }
    if (!rt?.verifier) return res.status(503).json({ verdict: 'unverified', codes: [publicReason(rt?.coreStatus?.reason || 'kya_unavailable')] });
    return next();
  });
  const handle = (route) => async (req, res) => {
    try {
      const r = await getRuntime().verifier.handle({
        route, params: req.params,
        request: { method: req.method, originalUrl: req.originalUrl, headers: req.headers, rawHeaders: req.rawHeaders, body: req.body, remoteAddress: req.socket?.remoteAddress ?? null }
      });
      res.status(r.http).json({ verdict: r.verdict, codes: r.codes, ...(r.requestId ? { requestId: r.requestId } : {}), ...(r.ref ? { ref: r.ref } : {}) });
    } catch (err) {
      res.status(500).json({ verdict: 'unverified', codes: ['dependency_unavailable'] });
      report(err);
    }
  };
  router.post('/operators/apply', handle('apply'));
  router.post('/operators/:operatorId/agents', handle('register_agent'));
  router.post('/operators/:operatorId/agents/:agentId/keys', handle('register_key'));
  router.post('/operators/:operatorId/keys/:keyRef/rotate', handle('rotate_key'));
  router.post('/operators/:operatorId/keys/:keyRef/revoke', handle('revoke_key'));
  router.post('/mandates', handle('submit_mandate'));
  router.post('/mandates/:mandateId/revoke', handle('revoke_mandate'));
  router.post('/checkout', handle('checkout'));
  router.post('/browse', handle('browse'));
  router.get('/whoami', handle('whoami'));
  router.use((_req, res) => res.status(404).json({ verdict: 'unverified', codes: ['route_unknown'] }));
  // a path that cannot be decoded: Express's own error page would show the path and a stack
  router.use((_err, _req, res, _next) => res.status(400).json({ verdict: 'invalid', codes: ['target_uri_invalid'] }));
  return router;
}
