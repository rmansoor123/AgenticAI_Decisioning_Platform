// backend/agents/core/agent-identity/__tests__/helpers.js — test keys derived from a fixed label (never a real key).
import { createHash, createPrivateKey } from 'crypto';
import { publicJwkOf, jwkThumbprint } from '../jwk.js';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
/** seed = sha256("kya-test-vector:v1:" + label); the same rule as fixtures/signature-vectors.json states. */
export function testKey(label) {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, createHash('sha256').update(`kya-test-vector:v1:${label}`).digest()]), format: 'der', type: 'pkcs8' });
  const publicJwk = publicJwkOf(privateKey);
  return { privateKey, publicJwk, keyid: jwkThumbprint(publicJwk) };
}
/** Node-style raw header list from a header object (a value array becomes repeated lines, like node:http sends it). */
export const rawOf = (headers) => Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v.flatMap(x => [k, x]) : [k, v]));
/** Node's req.headers for the same list: duplicates joined with ", ". */
export const joinedOf = (headers) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));
