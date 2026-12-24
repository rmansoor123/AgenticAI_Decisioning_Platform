// backend/agents/core/agent-identity/jwk.js
/** Ed25519 public keys as JWK (RFC 8037 shape) and their RFC 7638 thumbprints (plan K1 R3, ruling 4). Strict: exactly the
 *  members kty, crv, x; kty OKP, crv Ed25519, x the base64url of 32 bytes. A JWK carrying `d` (private material) is refused
 *  with its own code, so a private key can never be registered or stored by mistake. Weak keys are refused too: Node verifies
 *  signatures nobody made under a small-order point, and a non-canonical y would give one key two thumbprints. Node crypto only. */
import { createHash, createPublicKey } from 'crypto';

export const KEY_ID_RE = /^[A-Za-z0-9_-]{43}$/;
export class JwkError extends Error {
  constructor(code) { super(code); this.name = 'JwkError'; this.code = code; }
}

const FIELD_PRIME = 2n ** 255n - 19n;
/** The y coordinates of the eight small-order points: canonical, little-endian hex, sign bit cleared. */
const SMALL_ORDER_Y = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'
]);
/** True for a small-order point or a y >= p. The sign bit (top bit of the last byte) is ignored: both signs are weak. */
function isWeakPoint(raw) {
  const y = Buffer.from(raw);
  y[31] &= 0x7f;
  return SMALL_ORDER_Y.has(y.toString('hex')) || BigInt(`0x${y.reverse().toString('hex')}`) >= FIELD_PRIME;
}

export function normalizePublicJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) throw new JwkError('jwk_invalid');
  if (Object.hasOwn(jwk, 'd')) throw new JwkError('jwk_private_material');
  const keys = Object.keys(jwk).sort().join(',');
  if (keys !== 'crv,kty,x') throw new JwkError('jwk_invalid');
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || !KEY_ID_RE.test(jwk.x)) throw new JwkError('jwk_invalid');
  const raw = Buffer.from(jwk.x, 'base64url');
  if (raw.length !== 32 || raw.toString('base64url') !== jwk.x) throw new JwkError('jwk_invalid');
  if (isWeakPoint(raw)) throw new JwkError('jwk_invalid');
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x };
}

/** RFC 7638: sha256 over the required members in lexicographic order, no whitespace, base64url (43 chars). */
export function jwkThumbprint(jwk) {
  const j = normalizePublicJwk(jwk);
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${j.x}"}`, 'utf8').digest('base64url');
}

export const publicKeyObjectOf = (jwk) => createPublicKey({ key: normalizePublicJwk(jwk), format: 'jwk' });

/** The public JWK of a KeyObject (private or public). Only kty / crv / x ever leave this function. */
export function publicJwkOf(keyObject) {
  const j = (keyObject.type === 'public' ? keyObject : createPublicKey(keyObject)).export({ format: 'jwk' });
  return normalizePublicJwk({ kty: j.kty, crv: j.crv, x: j.x });
}
