// backend/services/trust-safety/api/admin-auth.js
/**
 * Admin token for trust & safety mutations (kill switch, quarantine, policy
 * changes, exemplars, dry-runs that spend judge budget). Reads stay open,
 * except those exposing private messages (requireSafetyAdminRead).
 * Fails closed: without SAFETY_ADMIN_TOKEN configured, mutations return 503.
 */
import { createHash, timingSafeEqual } from 'crypto';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const digest = (value) => createHash('sha256').update(String(value)).digest();

export function requireSafetyAdmin({ getToken = () => process.env.SAFETY_ADMIN_TOKEN } = {}) {
  return (req, res, next) => {
    if (READ_METHODS.has(req.method)) return next();
    const expected = getToken();
    if (!expected) {
      return res.status(503).json({ success: false, error: 'SAFETY_ADMIN_TOKEN is not configured; trust & safety changes are disabled' });
    }
    const given = req.get('x-safety-admin-token');
    if (!given || !timingSafeEqual(digest(given), digest(expected))) {
      return res.status(401).json({ success: false, error: 'A valid X-Safety-Admin-Token header is required' });
    }
    return next();
  };
}

/**
 * Admin gate for READ routes that expose private content (message bodies, review
 * cases, labels). Same failure modes as requireSafetyAdmin, for every method.
 */
export function requireSafetyAdminRead({ getToken = () => process.env.SAFETY_ADMIN_TOKEN } = {}) {
  return (req, res, next) => {
    const expected = getToken();
    if (!expected) return res.status(503).json({ success: false, error: 'SAFETY_ADMIN_TOKEN is not configured; this view needs the admin token', adminRequired: true });
    const given = req.get('x-safety-admin-token');
    if (!given || !timingSafeEqual(digest(given), digest(expected))) {
      return res.status(401).json({ success: false, error: 'admin token required: this view exposes private messages', adminRequired: true });
    }
    return next();
  };
}

/** True when the request carries a valid admin token (no response side effects). */
export function isSafetyAdmin(req, { getToken = () => process.env.SAFETY_ADMIN_TOKEN } = {}) {
  const expected = getToken();
  const given = req.get('x-safety-admin-token');
  return Boolean(expected && given && timingSafeEqual(digest(given), digest(expected)));
}
