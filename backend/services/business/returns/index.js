import express from 'express';
import { db_ops } from '../../../shared/common/database.js';
import { emitRiskEvent } from '../../risk-profile/emit-event.js';
import { getReturnsAbuseAgent } from '../../../agents/specialized/returns-abuse-agent.js';
import { requireSafetyAdmin } from '../../trust-safety/api/admin-auth.js';
import { amountOf, announce, bodyOf, changeRow, flagOf, handle, idIn, limitPerAddress, openCase, outcomeOf, pageOf, readRows, RequestError, rowData, storeOutcome, textOf } from '../buyer-requests.js';

const router = express.Router();
const TABLE = 'returns';
const ID_FIELD = 'return_id';
const STATUSES = ['REQUESTED', 'EVALUATING', 'UNDER_REVIEW', 'UNDER_INVESTIGATION', 'APPROVED', 'RECEIVED', 'REFUNDED', 'REJECTED', 'DENIED'];
const CLAIMS = ['serialReturner', 'emptyBox', 'wardrobing', 'refundExceedsPurchase', 'fundsWithdrawn'];
/** Points for the seller when three or more returns, this one among them, came within 48 hours after a payout. */
const PAYOUT_TIMING_SCORE = 40;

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
  res.json({ success: true, data: { total: rows.length, byStatus, byReason, flagged, totalRefunds } });
}));

/** By the key of the table: seeded rows carry it as returnId, others as return_id. */
async function rowOf(id) {
  const record = await db_ops.getById(TABLE, ID_FIELD, id);
  if (!record) throw new RequestError('Record not found', 404);
  return rowData(record);
}

// GET /:id — Get by ID
router.get('/:id', handle(async (req, res) => {
  res.json({ success: true, data: await rowOf(req.params.id) });
}));

/** Runs the agent and stores its proposal. The claims are not given to it, so they count neither for nor against the buyer. */
async function evaluate({ record, correlationId }) {
  const { return_id: id, sellerId, orderId, buyerId, reason, refundAmount, claims } = record;
  const about = { correlationId, sellerId, buyerId, entityId: id };
  let run;
  try {
    const input = { type: 'returns_abuse_evaluation', returnId: id, sellerId, orderId, buyerId, reason, refundAmount, submittedAt: record.createdAt };
    run = await getReturnsAbuseAgent().reason(input, { input, entityId: id, evaluationType: 'returns_abuse', _correlationId: correlationId });
  } catch (error) {
    run = { result: { success: false, error: error.message } };
  }
  try {
    const outcome = { ...outcomeOf({ result: { ...run?.result, overallRisk: undefined } }, { refuse: 'DENY', review: 'INVESTIGATE' }), agentId: 'RETURNS_ABUSE' };
    const { decision, confidence, riskScore, reasoning, agentId, missingChecks, riskFactors } = outcome;
    const { decidedByPerson } = await storeOutcome(db_ops, {
      table: TABLE, idField: ID_FIELD, id, status: outcome.approved ? 'APPROVED' : 'UNDER_INVESTIGATION',
      fields: { riskScore, riskFactors, riskAssessment: { decision, riskScore, confidence, reasoning, agentId, missingChecks, evaluatedAt: new Date().toISOString() } },
    });
    if (!outcome.approved && !decidedByPerson) await openCase(db_ops, { outcome, buyerId, sellerId, claims, checkpoint: 'RETURNS_REVIEW', entityId: id, entityType: 'RETURN' });
    announce('agent:decision:complete', { ...about, decision, confidence, riskScore, reasoning });
    const timing = run?.result?.sellerFinding;
    if (timing && sellerId) void emitRiskEvent({ sellerId, domain: 'returns', eventType: 'RETURNS_AFTER_PAYOUT', riskScore: PAYOUT_TIMING_SCORE, metadata: { returnId: id, returnsNearPayouts: timing.returnsNearPayouts } });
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

// PATCH /:id/status — A person decides
router.patch('/:id/status', requireSafetyAdmin(), handle(async (req, res) => {
  const { status } = bodyOf(req);
  if (!STATUSES.includes(status)) throw new RequestError(`Invalid status. Must be one of: ${STATUSES.join(', ')}`);
  const data = { ...await rowOf(req.params.id), status, updatedAt: new Date().toISOString() };
  await changeRow(db_ops, TABLE, ID_FIELD, req.params.id, data);
  res.json({ success: true, data });
}));

export default router;
