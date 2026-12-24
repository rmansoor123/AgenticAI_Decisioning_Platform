// backend/agents/core/agent-identity/verify-request.js
/** Signed-request checks that need no key (plan K1 R3, rulings 3, 5): header smuggling, the one canonical Signature-Input,
 *  the exact component set, alg / nonce / keyid shapes, Content-Digest against the received bytes, then the signature base.
 *  windowCodes() applies spec §5's clock window; verifyEd25519() is the only crypto check and never throws. Order matters
 *  for the caller: structure -> window -> key lookup -> signature -> key status -> nonce (ruling 8). */
import { verify, timingSafeEqual, createHash } from 'crypto';
import { componentsFor, buildSignatureBase, SIGNATURE_ALG, WINDOW, NONCE_RE } from './signature-base.js';
import { parseSignatureInput, parseSignatureHeader, parseContentDigest } from './structured-fields.js';
import { KEY_ID_RE, publicKeyObjectOf } from './jwk.js';

export const SIGNED_HEADERS = Object.freeze(['signature-input', 'signature', 'signature-agent', 'content-digest']);
const HEADER_VALUE_RE = /^[\x20-\x7e]{1,512}$/;
const METHOD_RE = /^[A-Z-]{1,32}$/;   // case-sensitive (HTTP methods are): never folded

/** Header names that occur more than once in the raw header list (Node joins duplicates, so rawHeaders is the truth). */
export function duplicatedSignedHeaders(rawHeaders = []) {
  const seen = new Map();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i]).toLowerCase();
    if (SIGNED_HEADERS.includes(name)) seen.set(name, (seen.get(name) || 0) + 1);
  }
  return [...seen].filter(([, n]) => n > 1).map(([name]) => name);
}

/** -> { codes: [] , parsed } when structurally sound, else { codes: [<code>], parsed: null }. `rawHeaders` and `body` have no
 *  default: an omitted one is refused, and only an explicit null (or an empty Buffer) says "no body". */
export function parseSignedRequest(request) {
  const { method, targetUri, headers: given, rawHeaders, body } = request ?? {};
  const no = (code) => ({ codes: [code], parsed: null });
  const headers = given ?? {};
  if (!Array.isArray(rawHeaders)) return no('header_invalid');   // duplicates could not be seen
  if (duplicatedSignedHeaders(rawHeaders).length) return no('header_duplicated');
  const input = headers['signature-input'];
  const sigHeader = headers.signature;
  if (input === undefined && sigHeader === undefined) return no('signature_missing');
  if (typeof input !== 'string') return no('signature_input_malformed');
  if (typeof sigHeader !== 'string') return no('signature_malformed');
  const si = parseSignatureInput(input);
  if (!si.ok) return no(si.code);
  const sg = parseSignatureHeader(sigHeader, si.value.label);
  if (!sg.ok) return no(sg.code);
  if (body !== null && !Buffer.isBuffer(body)) return no('body_invalid');   // a parsed or string body must never count as "no body"
  const hasBody = body !== null && body.length > 0;
  const expected = componentsFor(hasBody);
  if (si.value.components.join(' ') !== expected.join(' ')) return no('components_invalid');
  if (typeof method !== 'string' || !METHOD_RE.test(method)) return no('components_invalid');   // the @method component has no usable value
  const { created, expires, nonce, keyid, alg } = si.value.params;
  if (alg !== SIGNATURE_ALG) return no('alg_unsupported');
  if (!NONCE_RE.test(nonce)) return no('nonce_invalid');
  if (!KEY_ID_RE.test(keyid)) return no('keyid_invalid');
  const agent = headers['signature-agent'];
  if (typeof agent !== 'string' || !HEADER_VALUE_RE.test(agent)) return no('header_invalid');
  const digestHeader = headers['content-digest'];
  if (hasBody) {
    if (digestHeader === undefined) return no('content_digest_missing');
    const d = parseContentDigest(digestHeader);
    if (!d.ok) return no(d.code);
    if (!timingSafeEqual(d.value, createHash('sha256').update(body).digest())) return no('content_digest_mismatch');
  } else if (digestHeader !== undefined) return no('content_digest_unexpected');
  if (typeof targetUri !== 'string' || !HEADER_VALUE_RE.test(targetUri)) return no('target_uri_invalid');
  const base = buildSignatureBase({
    components: expected,
    values: { '@method': method, '@target-uri': targetUri, 'signature-agent': agent, 'content-digest': digestHeader },
    paramsValue: si.value.paramsValue
  });
  return { codes: [], parsed: { created, expires, nonce, keyid, alg, signatureAgent: agent, components: [...expected], signature: sg.value, base } };
}

/** Spec §5 window against the verifier's clock (seconds). Every comparison with NaN is false, so a time that is not a
 *  number is refused first: it would otherwise read as an open window. */
export function windowCodes(times, nowSec) {
  const { created, expires } = times ?? {};
  if (![created, expires, nowSec].every(Number.isFinite)) return ['expires_invalid'];
  const codes = [];
  if (created > nowSec + WINDOW.futureSec) codes.push('created_in_future');
  if (created < nowSec - WINDOW.pastSec) codes.push('created_too_old');
  if (expires <= created) codes.push('expires_invalid');
  else if (expires > created + WINDOW.maxLifetimeSec) codes.push('expires_too_far');
  if (expires <= nowSec) codes.push('signature_expired');
  return codes;
}

/** Ed25519 only. A malformed key or signature is simply "not valid". */
export function verifyEd25519(input) {
  try {
    const { base, signature, publicJwk } = input;
    return verify(null, Buffer.from(base, 'utf8'), publicKeyObjectOf(publicJwk), signature);
  } catch { return false; }
}
