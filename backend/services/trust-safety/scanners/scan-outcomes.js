// backend/services/trust-safety/scanners/scan-outcomes.js
/**
 * Block outcomes for scan checkpoints (spec §9.2). Called by the ScanWorker ONLY when the
 * verdict's effective action is `block` (shadow policies give `allow`, so day one applies
 * nothing). Each outcome reads the target row, merges, then writes it back; every write
 * records `safety: { blocked, scanId, verdictId, policyId, at }` on the target row.
 * A missing row returns `{ applied: false, kind: 'target_missing' }` and writes nothing.
 */
import { TARGETS } from './scan-store.js';

const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const DOCUMENT_FLAG = 'SAFETY_DOCUMENT_FAILED';
const NOT_APPLIED = Object.freeze({ applied: false, kind: 'target_missing' });

export function createScanOutcomes({ getDb, clock = Date.now }) {
  const now = () => new Date(clock()).toISOString();
  const marker = (scan, verdict, at) => ({ blocked: true, scanId: scan.scanId, verdictId: verdict?.verdictId ?? null, policyId: verdict?.triggeredPolicyId ?? null, at });

  /** Read the target row, apply `change(row, at)`, write it back. Returns the written row or null. */
  async function apply(checkpoint, scan, verdict, change) {
    const { table, idField } = TARGETS[checkpoint];
    const row = data(await getDb().getById(table, idField, scan.targetId));
    if (!row) return null;
    const at = now();
    const next = { ...row, ...change(row, at), safety: marker(scan, verdict, at) };
    await getDb().update(table, idField, scan.targetId, next);
    return next;
  }

  async function listing(scan, _prepared, verdict) {
    const written = await apply('listing', scan, verdict, (row, at) => ({
      status: 'SUSPENDED',
      statusHistory: [...(Array.isArray(row.statusHistory) ? row.statusHistory : []),
        { status: 'SUSPENDED', reason: `trust_safety:${verdict?.triggeredPolicyId ?? 'unknown'}`, changedBy: 'safety-scanner', at }]
    }));
    return written ? { applied: true, kind: 'listing_suspended' } : NOT_APPLIED;
  }

  async function image(scan, _prepared, verdict) {
    const written = await apply('image', scan, verdict, () => ({ hidden: true }));
    return written ? { applied: true, kind: 'image_hidden' } : NOT_APPLIED;
  }

  async function document(scan, prepared, verdict) {
    const written = await apply('document', scan, verdict, () => ({ hidden: true }));
    if (!written) return NOT_APPLIED;
    const sellerId = written.sellerId ?? prepared?.sellerId ?? scan.sellerId ?? null;
    if (sellerId) {
      const seller = data(await getDb().getById('sellers', 'seller_id', sellerId));
      if (seller) {
        const idv = seller.idVerification && typeof seller.idVerification === 'object' ? seller.idVerification : {};
        const flags = Array.isArray(idv.flags) ? idv.flags : [];
        await getDb().update('sellers', 'seller_id', sellerId, {
          ...seller,
          kycVerified: false,
          idVerification: { ...idv, isValid: false, flags: flags.includes(DOCUMENT_FLAG) ? flags : [...flags, DOCUMENT_FLAG] }
        });
      }
    }
    return { applied: true, kind: 'document_failed' };
  }

  async function review(scan, _prepared, verdict) {
    const written = await apply('review', scan, verdict, () => ({ status: 'REMOVE' }));
    return written ? { applied: true, kind: 'review_suppressed' } : NOT_APPLIED;
  }

  return { listing, image, document, review };
}
