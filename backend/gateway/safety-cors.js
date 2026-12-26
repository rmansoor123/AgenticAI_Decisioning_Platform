// backend/gateway/safety-cors.js
// CORS policy: the trust & safety API, the (unauthenticated) marketplace
// messaging API, the ATO security API (admin-gated identity data) and the Payments
// risk API (admin-gated checkout data) are
// limited to configured UI origins (SAFETY_CORS_ORIGINS); all other routes keep
// the open cors() defaults. Path match mirrors Express routing
// (case-insensitive, segment-bounded).
export const isTrustSafetyPath = (path) => /^\/api\/trust-safety(\/|$)/i.test(path || '');
export const isMessagingPath = (path) => /^\/api\/messaging(\/|$)/i.test(path || '');
export const isAtoSecurityPath = (path) => /^\/api\/ato\/security(\/|$)/i.test(path || '');

export const isPaymentsRiskPath = (path) => /^\/api\/payments\/risk(\/|$)/i.test(path || '');

// KYA K1 (plan K1 ruling 18): the signed agent ingress serves servers, never browsers — no CORS headers at all; the rest of
// /api/kya (status, overview, admin, analyst) is limited to the configured UI origins like the payments risk API.
export const isKyaIngressPath = (path) => /^\/api\/kya\/agent(\/|$)/i.test(path || '');
export const isKyaPath = (path) => /^\/api\/kya(\/|$)/i.test(path || '');

// The webhooks of seller verification are called by servers too, with a signature: no CORS headers at all.
export const isVerificationWebhookPath = (path) => /^\/api\/seller-verification\/webhook(\/|$)/i.test(path || '');
const isForServersOnly = (path) => isKyaIngressPath(path) || isVerificationWebhookPath(path);

export function safetyCorsDelegate(origins) {
  return (req, callback) => callback(null, isForServersOnly(req.path) ? { origin: false } : (isTrustSafetyPath(req.path) || isMessagingPath(req.path) || isAtoSecurityPath(req.path) || isPaymentsRiskPath(req.path) || isKyaPath(req.path))
    ? { origin: origins, allowedHeaders: ['Content-Type', 'X-Safety-Admin-Token', 'X-Safety-Reviewer-Token'], methods: ['GET', 'POST', 'PATCH', 'DELETE'] }
    : {});
}
