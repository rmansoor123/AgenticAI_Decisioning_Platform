// backend/services/trust-safety/scanners/scan-hooks.js
/**
 * Write-path scan hooks (spec §9.2). Business routers call these after their own writes; the
 * scanner never blocks or fails the originating request: requestScanSafely is fire-and-forget,
 * returns undefined synchronously and swallows (logs) every error.
 *
 * preserveSafetyState keeps a safety outcome from being silently reverted by a later
 * read-merge-write (an agent decision written from a stale copy, a status change). The stored
 * `safety` record always wins over whatever `next` carries; with `forceFields` (the default, for
 * agent/system writes) the safety-imposed field wins too. A human status change passes
 * `{ forceFields: false }`: it is an override and stands, but the `safety` record is kept.
 */

const DOCUMENT_FLAG = 'SAFETY_DOCUMENT_FAILED'; // written by scan-outcomes.js document()
const KINDS = new Set(['listing', 'review', 'image', 'seller']);

let requester = null;

export function setScanRequester(next) {
  requester = next ?? null;
}

const warn = (err) => console.warn('[scan-hooks] scan request failed (write unaffected):', String(err?.message || err).slice(0, 200));

export function requestScanSafely({ checkpoint, targetId, sellerId = null, reason } = {}) {
  if (!requester || process.env.SAFETY_SCANNERS_ENABLED === 'false') return undefined;
  try {
    Promise.resolve(requester.requestScan({ checkpoint, targetId, sellerId: sellerId ?? null, reason })).catch(warn);
  } catch (err) {
    warn(err);
  }
  return undefined;
}

export function afterListingCreate({ listingId, sellerId }) {
  requestScanSafely({ checkpoint: 'listing', targetId: listingId, sellerId, reason: 'create' });
}

export function afterIdVerification({ sellerId, selfieImageId, idImageId }) {
  if (selfieImageId) requestScanSafely({ checkpoint: 'image', targetId: selfieImageId, sellerId, reason: 'id_verification' });
  if (idImageId) requestScanSafely({ checkpoint: 'document', targetId: idImageId, sellerId, reason: 'id_verification' });
}

export function afterReviewSubmit({ checkId, sellerId }) {
  requestScanSafely({ checkpoint: 'review', targetId: checkId, sellerId, reason: 'submit' });
}

/**
 * A seller's ID document failed the document scan. The document outcome marks the seller row with
 * the SAFETY_DOCUMENT_FAILED idVerification flag (it writes no `safety` record on the seller);
 * `safety.documentFailed` is honoured as well.
 */
function sellerDocumentFailed(current) {
  if (current.safety?.documentFailed === true) return true;
  const flags = current.idVerification?.flags;
  return Array.isArray(flags) && flags.includes(DOCUMENT_FLAG);
}

export function preserveSafetyState(kind, current, next, { forceFields = true } = {}) {
  if (!KINDS.has(kind)) throw new Error(`preserveSafetyState: unknown kind ${kind}`);
  if (!current || typeof current !== 'object' || !next || typeof next !== 'object') return next;
  const documentFailed = kind === 'seller' && sellerDocumentFailed(current);
  if (!current.safety && !documentFailed) return next;

  const out = { ...next };
  if (current.safety) out.safety = current.safety;
  if (!forceFields) return out;

  if (current.safety?.blocked === true) {
    if (kind === 'listing') {
      out.status = 'SUSPENDED';
      if (Array.isArray(current.statusHistory) && !Array.isArray(next.statusHistory)) out.statusHistory = current.statusHistory;
    } else if (kind === 'review') {
      out.status = 'REMOVE';
    } else if (kind === 'image') {
      out.hidden = true;
    }
  }
  return documentFailed ? applyDocumentFailure(out) : out;
}

/** The seller fields the document outcome imposes: KYC off, ID invalid, SAFETY_DOCUMENT_FAILED flag. */
export function applyDocumentFailure(seller) {
  const idv = seller.idVerification && typeof seller.idVerification === 'object' ? seller.idVerification : {};
  const flags = Array.isArray(idv.flags) ? idv.flags : [];
  return { ...seller, kycVerified: false, idVerification: { ...idv, isValid: false, flags: flags.includes(DOCUMENT_FLAG) ? flags : [...flags, DOCUMENT_FLAG] } };
}

/** True when a seller_images ID document row was blocked by the document scan. */
export function isBlockedIdDocument(imageRow) {
  return imageRow?.imageType === 'ID_DOCUMENT' && imageRow?.safety?.blocked === true;
}
