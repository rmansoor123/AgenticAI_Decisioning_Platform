// backend/services/trust-safety/appeals/appeal-targets.js
/**
 * What a seller can appeal (plan e ruling 9): their own messages that were held or blocked, and their listings and
 * seller images (photos and documents) that carry a scanner block marker (scan-outcomes.js). Reviews (buyer-authored)
 * and agent decisions (no seller on the verdict) are not appealable here.
 */
export const TARGET_TYPES = Object.freeze(['message', 'listing', 'seller_image']);
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const no = (status, code) => ({ ok: false, status, code });
const yes = (target) => ({ ok: true, target });

export async function resolveTarget(getDb, { targetType, targetId, sellerId }) {
  if (!TARGET_TYPES.includes(targetType)) return no(400, 'unsupported_target');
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
