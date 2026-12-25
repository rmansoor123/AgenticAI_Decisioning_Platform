// backend/services/kya/simulator/agent-client.js — the simulator's HTTP side (plan K1 ruling 19): builds each step's request
// (normal or with the step's crypto defect) and sends it with node:http, which can send a header twice (fetch cannot), so
// header smuggling is real on the wire. The private keys come from keys.js and are used only to sign. An attack whose defect
// would not take effect throws: sent as it is, it would be a benign request under an attack label.
import http from 'http';
import https from 'https';
import { createHash, createHmac } from 'crypto';
import { signRequest, signBytes } from '../../../agents/core/agent-identity/signing.js';
import { serializeSignatureParams, buildSignatureBase, SIGNATURE_LABEL, COMPONENTS_WITHOUT_BODY } from '../../../agents/core/agent-identity/signature-base.js';
import { canonicalMandateBytes, canonicalRevocationBytes } from '../../../agents/core/agent-identity/mandate.js';
import { SIM_RUN_HEADER, safeErrorCode } from '../constants.js';
import { signatureAgentFor } from '../ids.js';

const fault = (code) => Object.assign(new Error(code), { code });

/** send() always resolves, within `timeoutMs` in all: { status, json, ms } or, without a complete answer, status 0 and an
 *  error code. One connection per request: a reused one that the server just closed would look like a failed request, and a
 *  signed request cannot be sent again (its nonce is used). */
export function httpTransport(origin, { timeoutMs = 10000 } = {}) {
  const client = origin.startsWith('https:') ? https : http;
  return function send({ method, path, headers, body }) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      let timer = null;
      const done = (answer) => { clearTimeout(timer); resolve({ ...answer, ms: Date.now() - t0 }); };
      const failed = (err) => done({ status: 0, json: null, error: safeErrorCode(err) });
      const req = client.request(origin + path, { method, agent: false, headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}) } }, (res) => {
        const chunks = [];
        res.on('data', (c) => { chunks.push(c); });
        res.on('error', failed);   // the connection broke inside the answer
        res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON: the caller sees null */ } done({ status: res.statusCode, json }); });
      });
      timer = setTimeout(() => req.destroy(fault('timeout')), timeoutMs);
      req.on('error', failed);
      if (body) req.write(body);
      req.end();
    });
  };
}

/** Bytes for one request only. Its nonce is unique in the run, so two forged requests never share a signature: a repeated one
 *  could be refused, or recognised, for the repetition. */
const perRequest = (purpose, { runId, path, nonce }) => createHash('sha512').update([purpose, runId, path, nonce].join('\n')).digest();
const signatureOf = (bytes) => `${SIGNATURE_LABEL}=:${bytes.toString('base64')}:`;
/** `text` with `from` replaced once. */
function swapped(text, from, to) {
  const out = text.replace(from, () => to);
  if (out === text) throw fault('attack_without_effect');
  return out;
}

/** One signed request. `signer` is the key that signs; `claimed` is the key whose id goes into keyid (they differ only for
 *  wrong_key / impersonation). Variants never add a header or a field that names them. */
export function signedRequest({ origin, method, path, body = null, operatorId, signer, claimed = signer, nowMs, skewSec = 0, nonce, variant = null, swapTo = null, runId }) {
  if ((variant === 'wrong_key' || variant === 'impersonation') !== (signer.keyid !== claimed.keyid)) throw fault('attack_without_effect');
  const bytes = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const created = Math.floor(nowMs / 1000) + skewSec;
  const expires = created + 60;
  const signatureAgent = signatureAgentFor(origin, operatorId);
  const targetUri = origin + path;
  let headers;
  if (variant === 'component_mismatch') {
    if (!bytes) throw fault('attack_without_effect');   // without a body these are the right components
    const paramsValue = serializeSignatureParams({ components: COMPONENTS_WITHOUT_BODY, created, expires, nonce, keyid: claimed.keyid });
    const base = buildSignatureBase({ components: COMPONENTS_WITHOUT_BODY, values: { '@method': method, '@target-uri': targetUri, 'signature-agent': signatureAgent }, paramsValue });
    headers = { 'signature-agent': signatureAgent, 'signature-input': `${SIGNATURE_LABEL}=${paramsValue}`, signature: signatureOf(Buffer.from(signBytes(signer.privateKey, base), 'base64url')) };
  } else {
    const signed = signRequest({ privateKey: signer.privateKey, method, targetUri, signatureAgent, body: bytes, created, expires, nonce, keyid: claimed.keyid });
    headers = signed.headers;
    const input = headers['signature-input'];
    if (variant === 'forged_signature') headers.signature = signatureOf(perRequest('signature', { runId, path, nonce }));
    if (variant === 'keyid_swap') headers['signature-input'] = swapped(input, `keyid="${claimed.keyid}"`, `keyid="${swapTo?.keyid ?? claimed.keyid}"`);
    if (variant === 'alg_confusion') {
      // the classic confusion: an HMAC over the signature base keyed with the public key, announced as an HMAC algorithm
      const hmacAlg = (text) => swapped(text, 'alg="ed25519"', 'alg="hmac-sha512"');
      headers['signature-input'] = hmacAlg(input);
      headers.signature = signatureOf(createHmac('sha512', Buffer.from(claimed.publicJwk.x, 'base64url')).update(hmacAlg(signed.base)).digest());
    }
    if (variant === 'header_smuggling') headers['signature-input'] = [input, swapped(input, `nonce="${nonce}"`, `nonce="${perRequest('nonce', { runId, path, nonce }).subarray(0, 18).toString('base64url')}"`)];
  }
  return { method, path, headers: { ...headers, [SIM_RUN_HEADER]: runId }, body: bytes };
}

export function principalStatementRequest({ path, statement, principalKey, runId }) {
  const body = Buffer.from(JSON.stringify({ revocation: statement, principalSignature: signBytes(principalKey.privateKey, canonicalRevocationBytes(statement)) }));
  return { method: 'POST', path, headers: { [SIM_RUN_HEADER]: runId }, body };
}
export const signMandate = (doc, principalKey) => signBytes(principalKey.privateKey, canonicalMandateBytes(doc));
