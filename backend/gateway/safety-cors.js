// backend/gateway/safety-cors.js
// CORS policy: trust & safety API is limited to configured UI origins; all
// other routes keep the open cors() defaults. Path match mirrors Express
// routing (case-insensitive, segment-bounded).
export const isTrustSafetyPath = (path) => /^\/api\/trust-safety(\/|$)/i.test(path || '');

export function safetyCorsDelegate(origins) {
  return (req, callback) => callback(null, isTrustSafetyPath(req.path)
    ? { origin: origins, allowedHeaders: ['Content-Type', 'X-Safety-Admin-Token'], methods: ['GET', 'POST', 'PATCH', 'DELETE'] }
    : {});
}
