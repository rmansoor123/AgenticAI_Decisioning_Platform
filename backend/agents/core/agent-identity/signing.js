// backend/agents/core/agent-identity/signing.js
/** The signer that pairs with verify-request.js (plan K1 ruling 3). The private key is a KeyObject held by the caller (the
 *  simulator derives it in memory from its seed); it is used for one sign() call and never serialised, logged or returned. */
import { sign } from 'crypto';
import { SIGNATURE_LABEL, componentsFor, serializeSignatureParams, contentDigestOf, buildSignatureBase } from './signature-base.js';

/** Returns the four signed headers (content-digest only with a body) and the signature base (for tests and vectors). */
export function signRequest({ privateKey, method, targetUri, signatureAgent, body = null, created, expires, nonce, keyid }) {
  if (body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) throw Object.assign(new Error('body_invalid'), { code: 'body_invalid' });
  const hasBody = body !== null && body.length > 0;
  const bytes = hasBody ? Buffer.from(body) : null;
  const components = componentsFor(hasBody);
  const headers = { 'signature-agent': signatureAgent };
  if (hasBody) headers['content-digest'] = contentDigestOf(bytes);
  const paramsValue = serializeSignatureParams({ components, created, expires, nonce, keyid });
  const base = buildSignatureBase({
    components,
    values: { '@method': String(method).toUpperCase(), '@target-uri': targetUri, 'signature-agent': signatureAgent, 'content-digest': headers['content-digest'] },
    paramsValue
  });
  headers['signature-input'] = `${SIGNATURE_LABEL}=${paramsValue}`;
  headers.signature = `${SIGNATURE_LABEL}=:${sign(null, Buffer.from(base, 'utf8'), privateKey).toString('base64')}:`;
  return { headers, base };
}

/** Ed25519 signature of arbitrary bytes (principal statements: mandates, revocations), base64url. */
export const signBytes = (privateKey, bytes) => sign(null, Buffer.from(bytes), privateKey).toString('base64url');
