// backend/services/trust-safety/appeals/appeal-targets.js
import { ACCOUNT_SECURITY_CASE_TYPE, RECOVERY_CHECKPOINT } from '../../ato/constants.js';
import { ATO_POLICY_IDS, ATO_ACTION_CHECKPOINT } from '../../ato/policies/ato-pack.js';
import { ATO_CASE_ID_RE } from '../../ato/payout-holds.js';
import { RecoveryCaseStore } from '../../ato/recovery/case-store.js';

/**
 * What a seller can appeal (plan e ruling 9): their own messages that were held or blocked, and their listings and
 * seller images (photos and documents) that carry a scanner block marker (scan-outcomes.js). Reviews (buyer-authored)
 * and agent decisions (no seller on the verdict) are not appealable here. ATO-3 adds `ato_lock`: a seller's lock
 * (recovery freeze or lock case) on their own account.
 */
export const TARGET_TYPES = Object.freeze(['message', 'listing', 'seller_image', 'ato_lock']);
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const no = (status, code) => ({ ok: false, status, code });
const yes = (target) => ({ ok: true, target });

export async function resolveTarget(getDb, { targetType, targetId, sellerId }) {
  if (!TARGET_TYPES.includes(targetType)) return no(400, 'unsupported_target');
  if (targetType === 'ato_lock') return resolveAtoLock(getDb, { targetId, sellerId });
  if (targetType === 'message') {
    const m = data(await getDb().getById('messages', 'message_id', targetId));
    if (!m) return no(404, 'target_not_found');
    const conv = data(await getDb().getById('conversations', 'conversation_id', m.conversationId));
    if (m.senderRole !== 'seller' || m.senderId !== sellerId || conv?.sellerId !== sellerId) return no(403, 'not_your_content');
    if (!['held', 'blocked'].includes(m.deliveryState)) return no(409, 'not_enforced');
    return yes({ targetType, targetId, sellerId, verdictId: m.verdictId ?? null, policyId: null, checkpoint: 'message', enforcement: m.deliveryState });
  }
  const [table, idField, enforcement] = targetType === 'listing' ? ['listings', 'listing_id', 'listing_suspended'] : ['seller_images', 'image_id', 'image_hidden'];
  const row = data(await getDb().getById(table, idField, targetId));
  if (!row) return no(404, 'target_not_found');
  if (row.sellerId !== sellerId) return no(403, 'not_your_content');
  if (row.safety?.blocked !== true) return no(409, 'not_enforced');
  return yes({ targetType, targetId, sellerId, verdictId: row.safety.verdictId ?? null, policyId: row.safety.policyId ?? null, checkpoint: targetType === 'listing' ? 'listing' : null, enforcement });
}

/** Plan ATO-3 ruling 18: an ATO lock on the seller's own account that is still enforcing: a recovery case while the
 *  identity is RECOVERING, or an unresolved lock case. The appeal is routed to the seller's open recovery case (else the
 *  target case); deciding it never unlocks anything (lock and unlock are analyst-only). Final fix Minor 5: an aborted case
 *  leaves the account RECOVERING with no live case; that freeze still enforces, so a recovery case of the seller is
 *  accepted then and the appeal routes to the seller's latest recovery case. */
async function resolveAtoLock(getDb, { targetId, sellerId }) {
  if (!ATO_CASE_ID_RE.test(String(targetId))) return no(400, 'unsupported_target');
  const c = data(await getDb().getById('cases', 'case_id', targetId));
  if (!c || c.type !== ACCOUNT_SECURITY_CASE_TYPE) return no(404, 'target_not_found');
  if (c.sellerId !== sellerId) return no(403, 'not_your_content');
  const identity = data(await getDb().getById('seller_identities', 'seller_id', sellerId));
  const isRecovery = c.checkpoint === RECOVERY_CHECKPOINT;
  const recovering = identity?.state === 'RECOVERING';
  const store = new RecoveryCaseStore({ getDb });
  const enforcing = c.status !== 'RESOLVED' && (isRecovery ? recovering : c.recommendedAction === 'LOCK');
  if (enforcing) {
    const routed = isRecovery ? c : await store.openForSeller(sellerId);
    return yes({ targetType: 'ato_lock', targetId, sellerId, verdictId: null, policyId: ATO_POLICY_IDS.LOCK, checkpoint: ATO_ACTION_CHECKPOINT, enforcement: isRecovery ? 'account_recovering' : 'lock_recommended', caseId: routed?.caseId ?? c.caseId });
  }
  if (isRecovery && recovering && !(await store.openForSeller(sellerId))) {
    const latest = (await store.listBySeller(sellerId))[0] ?? c;
    return yes({ targetType: 'ato_lock', targetId, sellerId, verdictId: null, policyId: ATO_POLICY_IDS.LOCK, checkpoint: ATO_ACTION_CHECKPOINT, enforcement: 'account_recovering', caseId: latest.caseId });
  }
  return no(409, 'not_enforced');
}
