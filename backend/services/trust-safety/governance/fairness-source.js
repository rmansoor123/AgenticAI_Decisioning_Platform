// backend/services/trust-safety/governance/fairness-source.js
/**
 * Seller-attributed checks for fairness audits (plan e ruling 15): completed scans (listing/image/document scans -> the
 * content's seller; review scans -> the reviewed seller) and seller-sent messages with a stored verdict, in
 * [windowStart, windowEnd). Agent checkpoints are excluded (their verdicts carry no seller). Indexed queries only; each
 * source is capped at `limit` rows and a capped window is flagged truncated. Rows carry no content. The checks and the
 * exact `source` counts are in-process only: the runner buckets them before anything is stored or served.
 */
import { groupKeysFor, languageSourceOf } from '../../../agents/core/safety/governance/fairness.js';

const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const inWindow = (iso, { windowStart, windowEnd }) => typeof iso === 'string' && iso >= windowStart && iso < windowEnd;

function scanPolicy(scan) {
  if (scan.triggeredPolicyId) return scan.triggeredPolicyId;
  if (!scan.wouldBeAction || scan.wouldBeAction === 'allow') return null;
  const scores = Object.entries(scan.policyScores || {}).filter(([, v]) => typeof v === 'number');
  return scores.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}
function verdictPolicy(v) {
  if (v.triggeredPolicyId) return v.triggeredPolicyId;
  if (!v.wouldBeAction || v.wouldBeAction === 'allow') return null;
  return (v.policyResults || []).find(r => r.wouldBe === v.wouldBeAction)?.policyId ?? null;
}

export async function loadSellerChecks(getDb, { windowStart, windowEnd, limit = 20000 }) {
  const db = getDb();
  const w = { windowStart, windowEnd };
  const scanRows = await db.query('safety_scans', "data->>'status' = ? AND data->>'completedAt' >= ?", ['done', windowStart], limit);
  const scans = scanRows.map(data).filter(s => s && s.status === 'done' && s.sellerId && !String(s.checkpoint || '').startsWith('agent') && inWindow(s.completedAt, w));
  const msgRows = await db.query('messages', "data->>'senderRole' = ? AND data->>'createdAt' >= ?", ['seller', windowStart], limit);
  const messages = msgRows.map(data).filter(m => m && m.senderRole === 'seller' && m.verdictId && inWindow(m.createdAt, w));
  const verdictRows = messages.length ? await db.query('safety_verdicts', "data->>'checkpoint' = ? AND data->>'createdAt' >= ?", ['message', windowStart], limit) : [];
  const verdicts = new Map(verdictRows.map(data).filter(Boolean).map(v => [v.verdictId, v]));

  const conversations = new Map();
  const sellers = new Map();
  const sellerOf = async (id) => {
    if (!sellers.has(id)) sellers.set(id, data(await db.getById('sellers', 'seller_id', id)));
    return sellers.get(id);
  };
  const checks = [];
  for (const s of scans) checks.push({ sellerId: s.sellerId, at: s.completedAt, wouldBe: s.wouldBeAction || 'allow', effective: s.action || 'allow', policyId: scanPolicy(s), source: `scan:${s.checkpoint}` });
  for (const m of messages) {
    const v = verdicts.get(m.verdictId);
    if (!v) continue;
    if (!conversations.has(m.conversationId)) conversations.set(m.conversationId, data(await db.getById('conversations', 'conversation_id', m.conversationId)));
    const conv = conversations.get(m.conversationId);
    if (!conv || conv.sellerId !== m.senderId) continue;
    checks.push({ sellerId: m.senderId, at: m.createdAt, wouldBe: v.wouldBeAction || 'allow', effective: v.action || 'allow', policyId: verdictPolicy(v), source: 'message' });
  }
  let sellersMissing = 0;
  for (const id of new Set(checks.map(c => c.sellerId))) if (!(await sellerOf(id))) sellersMissing++;
  const out = checks.map(c => ({ ...c, groups: groupKeysFor(sellers.get(c.sellerId), c.at), languageSource: languageSourceOf(sellers.get(c.sellerId)) }));
  const scanCount = out.filter(c => c.source !== 'message').length;
  return {
    checks: out,
    source: { scans: scanCount, messages: out.length - scanCount, sellersMissing, truncated: scanRows.length >= limit || msgRows.length >= limit || verdictRows.length >= limit, windowStart, windowEnd }
  };
}
