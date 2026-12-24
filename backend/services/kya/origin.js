// backend/services/kya/origin.js — the one ingress origin rule (plan K1 ruling 17): boot and every client that signs for this
// gateway (the simulator CLIs) take the origin from here, so both sign and verify the same @target-uri.
const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;

/** The origin agents sign, in the form a URL parser gives it (lower case, no default port), or null when the setting is not
 *  an origin. KYA_INGRESS_ORIGIN, else http://localhost:${PORT}. */
export function resolveIngressOrigin(env = process.env) {
  const origin = String(env.KYA_INGRESS_ORIGIN ?? '').trim() || `http://localhost:${env.PORT || 3001}`;
  try { return ORIGIN_RE.test(origin) ? new URL(origin).origin : null; } catch { return null; }
}
