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

export function safetyCorsDelegate(origins) {
  return (req, callback) => callback(null, (isTrustSafetyPath(req.path) || isMessagingPath(req.path) || isAtoSecurityPath(req.path) || isPaymentsRiskPath(req.path))
    ? { origin: origins, allowedHeaders: ['Content-Type', 'X-Safety-Admin-Token', 'X-Safety-Reviewer-Token'], methods: ['GET', 'POST', 'PATCH', 'DELETE'] }
    : {});
}
