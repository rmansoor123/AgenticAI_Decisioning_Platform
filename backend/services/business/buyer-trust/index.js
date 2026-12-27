import express from 'express';
import { db_ops } from '../../../shared/common/database.js';
import { getBuyerTrustAgent } from '../../../agents/specialized/buyer-trust-agent.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { amountOf, announce, bodyOf, byNewest, flagOf, goneOf, handle, idIn, isStuck, limitPerAddress, outcomeOf, pageOf, readRows, RequestError, rowData, runOf, settle, shown, textOf } from '../buyer-requests.js';
import { answerPatch, BUYER_KIND } from '../buyer-decisions.js';
import { reviewOf } from '../../buyer-risk/review/index.js';

const router = express.Router();
const TABLE = 'buyer_checks';
const ID_FIELD = 'check_id';
const STATUSES = ['APPROVE', 'FLAG', 'RESTRICT'];

// GET / — List buyer trust checks
router.get('/', handle(async (req, res) => {
  const { rows } = await readRows(db_ops, TABLE);
  res.json({ success: true, ...pageOf(rows, req.query, ['sellerId', 'status']) });
}));

// GET /stats — Aggregate statistics
router.get('/stats', handle(async (_req, res) => {
  const { rows } = await readRows(db_ops, TABLE);
  const byStatus = {};
  for (const r of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  res.json({ success: true, stats: { total: rows.length, byStatus, stuck: rows.filter(isStuck).length, caseMissing: rows.filter(r => r.caseMissing).length, recent: [...rows].sort(byNewest).slice(0, 5).map(shown) } });
}));

// GET /:id — One buyer trust check
router.get('/:id', handle(async (req, res) => {
  const record = await db_ops.getById(TABLE, ID_FIELD, req.params.id);
  if (!record) throw new RequestError('Buyer check not found', 404);
  res.json({ success: true, data: shown(rowData(record)) });
}));

// GET /:id/review — What a person needs to decide: the row, the facts, the proposal of the agent, the decisions so far
router.get('/:id/review', requireSafetyAdminRead(), handle(async (req, res) => {
  res.json({ success: true, data: await reviewOf(db_ops, BUYER_KIND, req.params.id, { signal: goneOf(res) }) });
}));

/** Runs the agent and stores its proposal. The seller gets no risk event: the check is about the buyer. */
async function evaluate({ record, seller, correlationId }) {
  const { check_id: checkId, sellerId, buyerId } = record;
  const about = { correlationId, sellerId, buyerId, entityId: checkId };
  const input = { type: 'buyer_trust', sellerId, buyerData: { buyerId, amount: record.purchaseAmount, deviceFingerprint: record.deviceFingerprint, stated: record.stated }, sellerData: rowData(seller), submittedAt: record.createdAt };
  const run = await runOf(() => getBuyerTrustAgent().reason(input, { input, entityId: checkId, evaluationType: 'buyer_trust', _correlationId: correlationId }));
  try {
    const outcome = { ...outcomeOf(run, { refuse: 'RESTRICT', review: 'FLAG' }, record), agentId: 'BUYER_TRUST' };
    const { decision, confidence, riskScore, reasoning, agentId, missingChecks, riskFactors } = outcome;
    const { deviceFingerprint: _device, ...stated } = record.stated;   // the cases can be read without a login
    await settle(db_ops, {
      kind: BUYER_KIND, id: checkId, outcome, status: outcome.approved ? 'APPROVE' : 'FLAG', review: 'FLAG',
      fields: { riskScore, riskAssessment: { riskScore, decision, confidence, reasoning, agentId, missingChecks, riskFactors, evaluatedAt: new Date().toISOString() } },
      about: { buyerId, sellerId, stated, checkpoint: 'BUYER_TRUST', entityId: checkId, entityType: 'buyer_check' },
    });
    // subject: a run about a buyer has its own case, so an unsure one gives no second case on the seller
    announce('agent:decision:complete', { ...about, subject: 'buyer', decision, confidence, riskScore, reasoning });
    console.log(`[BuyerTrust] Completed: ${checkId} → ${decision}`);
  } catch (error) {
    console.error(`[BuyerTrust] ${checkId} could not be stored:`, error.message);
    announce('agent:decision:error', { ...about, error: error.message });
  }
}

// POST / — Create a buyer trust check; the agent works after the answer
router.post('/', limitPerAddress(), handle(async (req, res) => {
  const body = bodyOf(req);
  const sellerId = idIn(body, 'sellerId');
  const buyerId = idIn(body, 'buyerId');
  const stated = {
    purchaseAmount: amountOf(body, 'purchaseAmount'),
    isFirstPurchase: flagOf(body, 'isFirstPurchase'),
    chargebackHistory: amountOf(body, 'chargebackHistory', { whole: true }),
    disputeCount: amountOf(body, 'disputeCount', { whole: true }),
    deviceFingerprint: textOf(body, 'deviceFingerprint'),
  };
  const seller = sellerId && await db_ops.getById('sellers', 'seller_id', sellerId);
  if (!seller) throw new RequestError('Seller not found', 404);

  const suffix = () => Math.random().toString(36).slice(2, 8).toUpperCase();
  const checkId = `BTR-${Date.now()}-${suffix()}`;
  const correlationId = `BTR-${Date.now().toString(36).toUpperCase()}-${suffix()}`;
  const record = { check_id: checkId, sellerId, buyerId, ...stated, stated, status: 'EVALUATING', riskScore: null, createdAt: new Date().toISOString() };
  await db_ops.insert(TABLE, ID_FIELD, checkId, record);

  res.status(202).json({ success: true, correlationId, checkId, status: 'EVALUATING', message: 'Agent evaluation started. Watch the Agent Flow panel for real-time progress.' });
  void evaluate({ record, seller, correlationId });
}));

// PATCH /:id/status — A person decides: { status, reason, reviewer, seen }, or as before the status alone
router.patch('/:id/status', requireSafetyAdmin(), handle(async (req, res) => {
  res.json({ success: true, data: await answerPatch(db_ops, BUYER_KIND, req.params.id, bodyOf(req), STATUSES) });
}));

export default router;
