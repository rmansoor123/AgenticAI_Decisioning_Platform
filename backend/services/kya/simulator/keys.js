// backend/services/kya/simulator/keys.js — simulated private keys (plan K1 R8): Ed25519 KeyObjects derived in memory from the
// run id and a label (sha256 -> 32-byte seed -> PKCS#8). Never written, logged, published or returned by any API; only the
// public JWK and its thumbprint leave this module. Node crypto only.
import { createHash, createPrivateKey } from 'crypto';
import { publicJwkOf, jwkThumbprint } from '../../../agents/core/agent-identity/jwk.js';
import { seedOf } from './ids.js';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
export function deriveKeyPair(runId, label) {
  const seed = createHash('sha256').update(seedOf('kya-sim:v1', runId, label)).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicJwk = publicJwkOf(privateKey);
  return Object.freeze({ privateKey, publicJwk, keyid: jwkThumbprint(publicJwk) });
}
