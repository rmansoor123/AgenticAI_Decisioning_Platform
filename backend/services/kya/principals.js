// backend/services/kya/principals.js — principal credentials (simulated passkeys; plan K1 R7, ruling 13). Enrolment is the
// platform's own account system, not an agent call: in K1 only the simulator CLI and tests call enroll() in process (no
// route exists). The raw principal id is hashed (KYA_HASH_KEY) and masked at enrolment and never stored, logged or published.
import { jwkThumbprint, normalizePublicJwk } from '../../agents/core/agent-identity/jwk.js';
import { credentialIdFor } from './ids.js';
import { registryEvent } from './events.js';
import { createKeyedLock } from './keyed-lock.js';
import { KyaError } from './registry.js';
import { CREDENTIAL_ID_RE } from './constants.js';

/** At least 12 characters: the mask shows 8, so a shorter id would be stored (nearly) in full. */
export const PRINCIPAL_ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
/** The one mask (admin views): first 4 and last 4 characters, e.g. BYR-…GHIJ. */
export const maskPrincipal = (id) => `${String(id).slice(0, 4)}…${String(id).slice(-4)}`;

export class PrincipalService {
  constructor({ stores, hasher, publisher = null, clock = Date.now }) {
    Object.assign(this, { stores, hasher, publisher, clock });
    this.withLock = createKeyedLock();   // per credential: one key never gets two principals, a revocation is never overwritten
  }

  /** Idempotent per key and principal. An existing credential is left as it is: enrolling again never reactivates a revoked one. */
  async enroll({ principalId, publicJwk, runId = null, simulated = false }) {
    if (typeof principalId !== 'string' || !PRINCIPAL_ID_RE.test(principalId)) throw new KyaError('principal_invalid', 400);
    let jwk;
    try { jwk = normalizePublicJwk(publicJwk); } catch (err) { throw new KyaError(err.code || 'jwk_invalid', 400); }
    const thumbprint = jwkThumbprint(jwk);
    const credentialId = credentialIdFor(thumbprint);
    const principalHash = this.hasher.hash('principal', principalId);
    return this.withLock(credentialId, async () => {
      const existing = await this.stores.credentials.get(credentialId);
      if (existing) {
        if (existing.principalHash !== principalHash) throw new KyaError('credential_in_use', 409);
        return { credentialId, created: false };
      }
      const at = new Date(this.clock()).toISOString();
      const row = await this.stores.credentials.put({ credentialId, thumbprint, principalHash, principalMask: maskPrincipal(principalId), publicJwk: jwk, status: 'active', enrolledAt: at, updatedAt: at, runId, simulated });
      this.publisher?.publishRegistry(registryEvent({ type: 'credential.enrolled', ts: at, credentialId, status: 'active', codes: [], runId: row.runId ?? null, simulated: row.simulated === true }));
      return { credentialId, created: true };
    });
  }

  /** Its mandates stop at once: every reservation reads the credential's status. */
  async revoke({ credentialId }) {
    if (typeof credentialId !== 'string' || !CREDENTIAL_ID_RE.test(credentialId)) throw new KyaError('credential_not_found', 404);
    return this.withLock(credentialId, async () => {
      const c = await this.stores.credentials.get(credentialId);
      if (!c) throw new KyaError('credential_not_found', 404);
      if (c.status === 'revoked') return { status: 'revoked' };
      const at = new Date(this.clock()).toISOString();
      await this.stores.credentials.update({ ...c, status: 'revoked', revokedAt: at, updatedAt: at });
      return { status: 'revoked' };
    });
  }
}
