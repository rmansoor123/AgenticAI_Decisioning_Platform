// backend/services/ato/signals.js — external restriction signal for the scorer: messaging CONVERSATION_RESTRICTED risk events.
import { rowData } from '../../agents/core/account-security/fields.js';

export function messagingRestrictions({ getDb }) {
  return async (sellerId, sinceIso, untilIso) => {
    const rows = await getDb().query('risk_events', "data->>'sellerId' = ? AND data->>'eventType' = ? AND data->>'createdAt' >= ? AND data->>'createdAt' < ?", [sellerId, 'CONVERSATION_RESTRICTED', sinceIso, untilIso], 100);
    return rows.map(rowData).filter(e => e && e.sellerId === sellerId && e.eventType === 'CONVERSATION_RESTRICTED' && e.createdAt >= sinceIso && e.createdAt < untilIso).length;
  };
}
