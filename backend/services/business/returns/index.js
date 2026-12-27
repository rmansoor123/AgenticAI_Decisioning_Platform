import express from 'express';
import { db_ops } from '../../../shared/common/database.js';
import { getReturnsAbuseAgent } from '../../../agents/specialized/returns-abuse-agent.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { amountOf, announce, bodyOf, flagOf, goneOf, handle, idIn, isStuck, limitPerAddress, outcomeOf, pageOf, readRows, RequestError, rowData, runOf, settle, shown, textOf } from '../buyer-requests.js';
import { answerPatch, RETURN_KIND } from '../buyer-decisions.js';
import { reviewOf } from '../../buyer-risk/review/index.js';

const router = express.Router();
const TABLE = 'returns';
const ID_FIELD = 'return_id';
const STATUSES = ['REQUESTED', 'UNDER_REVIEW', 'UNDER_INVESTIGATION', 'APPROVED', 'RECEIVED', 'REFUNDED', 'REJECTED', 'DENIED'];
const CLAIMS = ['serialReturner', 'emptyBox', 'wardrobing', 'refundExceedsPurchase', 'fundsWithdrawn'];

// GET / — List with filters/pagination
router.get('/', handle(async (req, res) => {
  const { rows } = await readRows(db_ops, TABLE);
  res.json({ success: true, ...pageOf(rows, req.query, ['sellerId', 'status']) });
}));

// GET /stats — Domain statistics
router.get('/stats', handle(async (_req, res) => {
  const { rows } = await readRows(db_ops, TABLE);
  const byStatus = {};
  const byReason = {};
  let flagged = 0;
  let totalRefunds = 0;
  for (const record of rows) {
    byStatus[record.status] = (byStatus[record.status] || 0) + 1;
    const reason = record.reason || 'unknown';
    byReason[reason] = (byReason[reason] || 0) + 1;
    if (record.riskScore > 0) flagged++;
    totalRefunds += Number.isFinite(record.refundAmount) ? record.refundAmount : 0;
  }
  res.json({ success: true, data: { total: rows.length, byStatus, byReason, stuck: rows.filter(isStuck).length, caseMissing: rows.filter(r => r.caseMissing).length, flagged, totalRefunds } });
}));

// GET /:id — Get by ID, the key of the table: seeded rows carry it as returnId, others as return_id
router.get('/:id', handle(async (req, res) => {
  const record = await db_ops.getById(TABLE, ID_FIELD, req.params.id);
  if (!record) throw new RequestError('Record not found', 404);
  res.json({ success: true, data: shown(rowData(record)) });
}));

// GET /:id/review — What a person needs to decide: the row, the facts, the proposal of the agent, the decisions so far
router.get('/:id/review', requireSafetyAdminRead(), handle(async (req, res) => {
  res.json({ success: true, data: await reviewOf(db_ops, RETURN_KIND, req.params.id, { signal: goneOf(res) }) });
}));

/** Runs the agent and stores its proposal. The claims are not given to it, so they count neither for nor against the buyer. */
async function evaluate({ record, correlationId }) {
  const { return_id: id, sellerId, orderId, buyerId, reason, refundAmount, claims } = record;
  const about = { correlationId, sellerId, buyerId, entityId: id };
  const input = { type: 'returns_abuse_evaluation', returnId: id, sellerId, orderId, buyerId, reason, refundAmount, submittedAt: record.createdAt };
  const run = await runOf(() => getReturnsAbuseAgent().reason(input, { input, entityId: id, evaluationType: 'returns_abuse', _correlationId: correlationId }));
  try {
    const outcome = { ...outcomeOf({ result: { ...run?.result, overallRisk: undefined } }, { refuse: 'DENY', review: 'INVESTIGATE' }, record), agentId: 'RETURNS_ABUSE' };
    const { decision, confidence, riskScore, reasoning, agentId, missingChecks, riskFactors, pattern } = outcome;
    await settle(db_ops, {
      kind: RETURN_KIND, id, outcome, status: outcome.approved ? 'APPROVED' : 'UNDER_INVESTIGATION', review: 'INVESTIGATE',
      fields: { riskScore, riskFactors, riskAssessment: { decision, riskScore, confidence, reasoning, pattern, agentId, missingChecks, evaluatedAt: new Date().toISOString() } },
      about: { buyerId, sellerId, claims, checkpoint: 'RETURNS_REVIEW', entityId: id, entityType: 'RETURN' },
    });
    // subject: a run about a buyer has its own case, so an unsure one gives no second case on the seller
    announce('agent:decision:complete', { ...about, subject: 'buyer', decision, confidence, riskScore, reasoning });
    console.log(`[ReturnsService] Completed: ${id} → ${decision}`);
  } catch (error) {
    console.error(`[ReturnsService] ${id} could not be stored:`, error.message);
    announce('agent:decision:error', { ...about, error: error.message });
  }
}

// POST / — Create return request; the agent works after the answer
router.post('/', limitPerAddress(), handle(async (req, res) => {
  const body = bodyOf(req);
  const suffix = () => Math.random().toString(36).slice(2, 8).toUpperCase();
  const id = `RET-${Date.now().toString(36).toUpperCase()}-${suffix()}`;
  const correlationId = `RET-${Date.now().toString(36).toUpperCase()}-${suffix()}`;
  const now = new Date().toISOString();
  const record = {
    [ID_FIELD]: id,
    returnId: id,
    sellerId: idIn(body, 'sellerId'),
    orderId: idIn(body, 'orderId'),
    buyerId: idIn(body, 'buyerId'),
    reason: textOf(body, 'reason'),
    refundMethod: textOf(body, 'refundMethod'),
    returnShippingPaid: textOf(body, 'returnShippingPaid'),
    purchaseAmount: amountOf(body, 'purchaseAmount'),
    refundAmount: amountOf(body, 'refundAmount'),
    claims: Object.fromEntries(CLAIMS.map(c => [c, flagOf(body, c) ?? false])),
    status: 'EVALUATING',
    riskScore: null,
    riskFactors: [],
    riskAssessment: null,
    createdAt: now,
    updatedAt: now,
  };
  await db_ops.insert(TABLE, ID_FIELD, id, record);

  res.status(202).json({ success: true, correlationId, returnId: id, status: 'EVALUATING', message: 'Agent evaluation started. Watch the Agent Flow panel for real-time progress.' });
  void evaluate({ record, correlationId });
}));

// PATCH /:id/status — A person decides: { status, reason, reviewer, seen }, or as before the status alone
router.patch('/:id/status', requireSafetyAdmin(), handle(async (req, res) => {
  res.json({ success: true, data: await answerPatch(db_ops, RETURN_KIND, req.params.id, bodyOf(req), STATUSES) });
}));

export default router;
