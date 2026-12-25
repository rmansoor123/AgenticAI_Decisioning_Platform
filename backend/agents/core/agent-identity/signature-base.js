// backend/agents/core/agent-identity/signature-base.js
/** The RFC 9421-shaped subset (spec §5, plan K1 R3, ruling 3): one signature labelled `sig1`, alg `ed25519`, covered
 *  components in a fixed order — `@method`, `@target-uri`, `signature-agent`, plus `content-digest` (RFC 9530 sha-256)
 *  exactly when the request has a body — and the parameters created, expires, nonce, keyid, alg in that order. Stricter
 *  than RFC 9421 on purpose (canonical form only): the signer and the verifier share these definitions, so the signature
 *  base can never be ambiguous. Not a conformance claim (`unverified` against the RFC text). */
import { createHash } from 'crypto';

export const SIGNATURE_LABEL = 'sig1';
export const SIGNATURE_ALG = 'ed25519';
export const COMPONENTS_WITH_BODY = Object.freeze(['@method', '@target-uri', 'signature-agent', 'content-digest']);
export const COMPONENTS_WITHOUT_BODY = Object.freeze(['@method', '@target-uri', 'signature-agent']);
export const PARAM_ORDER = Object.freeze(['created', 'expires', 'nonce', 'keyid', 'alg']);
/** Spec §5: 60 s past, 5 s future, expires at most 300 s after created. */
export const WINDOW = Object.freeze({ pastSec: 60, futureSec: 5, maxLifetimeSec: 300 });
/** A nonce must be remembered for longer than a request carrying it can be accepted (plan K1 ruling 8): the window, one
 *  second because it is judged in whole seconds, and a margin for the store's latency and clock. */
export const NONCE_TTL_MS = (WINDOW.pastSec + WINDOW.futureSec + 1) * 1000 + 4000;
export const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

export const componentsFor = (hasBody) => (hasBody ? COMPONENTS_WITH_BODY : COMPONENTS_WITHOUT_BODY);

export function serializeSignatureParams({ components, created, expires, nonce, keyid, alg = SIGNATURE_ALG }) {
  return `(${components.map(c => `"${c}"`).join(' ')});created=${created};expires=${expires};nonce="${nonce}";keyid="${keyid}";alg="${alg}"`;
}

/** RFC 9530 Content-Digest with sha-256 only. */
export const contentDigestOf = (body) => `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;

/** RFC 9421 §2.5 signature base: one `"<component>": <value>` line per covered component, then the
 *  `"@signature-params"` line; lines joined by LF, no trailing LF. */
export function buildSignatureBase({ components, values, paramsValue }) {
  const lines = components.map((c) => {
    const v = values[c];
    if (typeof v !== 'string' || v.length === 0 || /[\r\n]/.test(v)) throw Object.assign(new Error('component_value_invalid'), { code: 'component_value_invalid' });
    return `"${c}": ${v}`;
  });
  lines.push(`"@signature-params": ${paramsValue}`);
  return lines.join('\n');
}
