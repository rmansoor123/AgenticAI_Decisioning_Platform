// backend/services/trust-safety/api/reviewer-auth.js
/** Per-reviewer identity for appeal decisions (plan e ruling 8): X-Safety-Reviewer-Token -> req.reviewer. Runs AFTER the
 *  router's admin gate (mutations still need X-Safety-Admin-Token). 401 without a valid active token; 503 without the
 *  reviewer store or migration 021. */
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';

const unauthorized = (res) => res.status(401).json({ success: false, error: 'A valid X-Safety-Reviewer-Token header is required (per-reviewer identity for appeal decisions)', reviewerRequired: true });

export function requireReviewer({ getStore }) {
  return async (req, res, next) => {
    const store = getStore();
    if (!store) return res.status(503).json({ success: false, error: 'reviewer identities unavailable (safety runtime not initialised)' });
    const token = req.get('x-safety-reviewer-token');
    if (!token) return unauthorized(res);
    try {
      const reviewer = await store.resolve(token);
      if (!reviewer) return unauthorized(res);
      req.reviewer = reviewer;
      return next();
    } catch (err) {
      if (isMissingPhaseETable(err)) return res.status(503).json({ success: false, error: 'governance tables missing: apply migration 021' });
      console.error('[trust-safety] reviewer lookup failed:', err?.code || err?.name);
      return res.status(500).json({ success: false, error: 'Internal error' });
    }
  };
}
