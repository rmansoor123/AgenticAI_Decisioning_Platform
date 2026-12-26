/**
 * Returns Abuse Agent
 *
 * Autonomous agent that monitors return requests and refund patterns to detect
 * buyer-side fraud: serial returners, empty box schemes, wardrobing, and refund
 * abuse. Returns are the primary vector for buyer-initiated fraud on the platform.
 *
 * Extends AutonomousAgent with a 20-minute scan interval and 5 registered tools.
 */

import { AutonomousAgent } from '../core/autonomous-agent.js';
import { db_ops } from '../../shared/common/database.js';
import { idOf, isObject, readRows, RETURN_BASIS, RETURN_CHECKS, returnFindings, returnHold, sameId, threeWay, withChecks, wordOf } from './buyer-checks.js';
import { idOfReturn, isGranted, patternOf, readOrderBook, refundOf } from './return-order.js';

const NEAR_PAYOUT_MS = 48 * 3600000;
const newest = (a, b) => new Date(b.createdAt) - new Date(a.createdAt);
const returnsOf = async (sellerId) => (await readRows(db_ops, 'returns')).rows.filter(r => sameId(r.sellerId, sellerId));

// Optional imports
let getKnowledgeBase = null;
try {
  const mod = await import('../core/knowledge-base.js');
  getKnowledgeBase = mod.getKnowledgeBase;
} catch { /* not available */ }

let getConfidenceCalibrator = null;
try {
  const mod = await import('../core/confidence-calibrator.js');
  getConfidenceCalibrator = mod.getConfidenceCalibrator;
} catch { /* not available */ }

let getSelfCorrection = null;
try {
  const mod = await import('../core/self-correction.js');
  getSelfCorrection = mod.createSelfCorrection;
} catch { /* not available */ }

export class ReturnsAbuseAgent extends AutonomousAgent {
  constructor() {
    super({
      agentId: 'RETURNS_ABUSE',
      name: 'Returns Abuse Detector',
      role: 'returns_analyst',
      capabilities: [
        'returns_monitoring',
        'serial_returner_detection',
        'refund_abuse_analysis'
      ],
      scanIntervalMs: 1200000, // 20 minutes
      eventAccelerationThreshold: 4,
      subscribedTopics: ['risk:event:created', 'return:created']
    });

    this.knowledgeBase = getKnowledgeBase ? getKnowledgeBase() : null;
    this.calibrator = getConfidenceCalibrator ? getConfidenceCalibrator() : null;
    this.selfCorrection = getSelfCorrection ? getSelfCorrection(this.agentId) : null;
    this.detections = [];

    // the model score and the rules of the platform look at the seller
    this.skipPlatformEnrich = true;
    this.allowToolDiscovery = false;

    this._registerTools();
  }

  // ============================================================================
  // TOOL REGISTRATION
  // ============================================================================

  _registerTools() {
    // 1. get_return_history
    this.tools.set('get_return_history', {
      name: 'get_return_history',
      description: 'Retrieve full return timeline for a seller with reasons and statuses',
      handler: async (params) => {
        const { sellerId } = params;
        if (!sellerId) return { success: false, error: 'sellerId is required' };

        try {
          const returns = (await returnsOf(sellerId)).sort(newest);

          return {
            success: true,
            data: { sellerId, returns, total: returns.length }
          };
        } catch (error) {
          return { success: false, error: error.message };
        }
      }
    });

    // 2. get_return_rate_stats
    this.tools.set('get_return_rate_stats', {
      name: 'get_return_rate_stats',
      description: 'Compute return rates by category and time window',
      handler: async (params) => {
        const { sellerId } = params;
        if (!sellerId) return { success: false, error: 'sellerId is required' };

        try {
          const returns = await returnsOf(sellerId);

          const transactions = (await readRows(db_ops, 'transactions')).rows.filter(t => sameId(t.sellerId, sellerId));

          const returnRate = transactions.length > 0 ? returns.length / transactions.length : 0;

          // Group by reason
          const byReason = {};
          for (const r of returns) {
            const reason = r.reason || r.returnReason || 'unknown';
            byReason[reason] = (byReason[reason] || 0) + 1;
          }

          // Time window counts
          const now = Date.now();
          const windows = {};
          for (const [label, ms] of [['7d', 604800000], ['30d', 2592000000], ['90d', 7776000000]]) {
            const cutoff = now - ms;
            windows[label] = returns.filter(r => new Date(r.createdAt).getTime() >= cutoff).length;
          }

          return {
            success: true,
            data: { sellerId, returnRate: Math.round(returnRate * 100) / 100, totalReturns: returns.length, totalTransactions: transactions.length, byReason, windows }
          };
        } catch (error) {
          return { success: false, error: error.message };
        }
      }
    });

    // 3. check_refund_amount_validity
    this.tools.set('check_refund_amount_validity', {
      name: 'check_refund_amount_validity',
      description: 'Compare refund amounts to the amounts paid, for this return with the order on record',
      handler: async (params) => {
        const { sellerId } = params;
        if (!sellerId) return { success: false, error: 'sellerId is required' };

        try {
          const returns = await returnsOf(sellerId);

          const compare = await readOrderBook(db_ops);
          const details = [];
          // stated amounts and returns that nobody granted say nothing
          for (const ret of returns.filter(isGranted)) {
            const refundAmount = refundOf(ret);
            const { amountPaid } = compare({ returnId: idOfReturn(ret), orderId: ret.orderId ?? ret.transactionId, refundAmount });
            if (refundAmount !== null && amountPaid !== null && refundAmount > amountPaid) {
              details.push({ returnId: idOfReturn(ret), refundAmount, originalAmount: amountPaid, overage: refundAmount - amountPaid });
            }
          }
          const anomalousRefunds = details.length;

          return {
            success: true,
            data: {
              sellerId,
              totalReturns: returns.length,
              anomalousRefunds,
              anomalyRate: returns.length > 0 ? anomalousRefunds / returns.length : 0,
              ...(idOf(params.returnId) !== null && { thisReturn: compare(params) }),
              details: details.slice(0, 10)
            }
          };
        } catch (error) {
          return { success: false, error: error.message };
        }
      }
    });

    // 4. get_buyer_return_profile
    this.tools.set('get_buyer_return_profile', {
      name: 'get_buyer_return_profile',
      description: 'Analyze buyer return patterns across all sellers for serial returner detection',
      handler: async (params) => {
        const { sellerId } = params;
        if (!sellerId) return { success: false, error: 'sellerId is required' };

        try {
          const { rows: allReturns, complete } = await readRows(db_ops, 'returns');
          const sellerReturns = allReturns.filter(r => sameId(r.sellerId, sellerId));

          // Group by buyerId
          const buyerMap = {};
          for (const r of sellerReturns) {
            const buyerId = idOf(r.buyerId) ?? idOf(r.customerId);
            if (buyerId === null) continue;
            if (!buyerMap[buyerId]) buyerMap[buyerId] = [];
            buyerMap[buyerId].push(r);
          }

          const serialReturners = Object.entries(buyerMap)
            .filter(([, returns]) => returns.length >= 3)
            .map(([buyerId, returns]) => ({
              buyerId,
              returnCount: returns.length,
              totalRefunded: returns.reduce((sum, r) => sum + (r.refundAmount || r.amount || 0), 0)
            }))
            .sort((a, b) => b.returnCount - a.returnCount);

          return {
            success: true,
            data: {
              sellerId,
              ...(idOf(params.buyerId) !== null && { thisBuyer: { buyerId: params.buyerId, complete, returns: allReturns.filter(r => sameId(r.buyerId, params.buyerId) && !sameId(idOfReturn(r), params.returnId)).length } }),
              note: 'A number of returns proves nothing without the number of purchases',
              uniqueBuyers: Object.keys(buyerMap).length,
              serialReturners,
              serialReturnerCount: serialReturners.length
            }
          };
        } catch (error) {
          return { success: false, error: error.message };
        }
      }
    });

    // 5. check_payout_return_timing
    this.tools.set('check_payout_return_timing', {
      name: 'check_payout_return_timing',
      description: 'Correlate seller payout times with return filing times for collusion detection',
      handler: async (params) => {
        const { sellerId } = params;
        if (!sellerId) return { success: false, error: 'sellerId is required' };

        try {
          const payouts = (await readRows(db_ops, 'payouts')).rows.filter(p => sameId(p.sellerId, sellerId)).map(p => new Date(p.createdAt).getTime());
          const returns = await returnsOf(sellerId);

          // each return counts once, however many payouts it follows
          const near = returns.filter(r => { const at = new Date(r.createdAt).getTime(); return payouts.some(p => at >= p && at - p < NEAR_PAYOUT_MS); });
          const returnsNearPayouts = near.length;

          return {
            success: true,
            data: {
              sellerId,
              totalPayouts: payouts.length,
              totalReturns: returns.length,
              returnsNearPayouts,
              thisReturnNearPayout: near.some(r => sameId(idOfReturn(r), params.returnId)),
              collusionIndicator: returnsNearPayouts >= 3
            }
          };
        } catch (error) {
          return { success: false, error: error.message };
        }
      }
    });
  }

  // ============================================================================
  // ONE RETURN: plan, checks and decision
  // ============================================================================

  async plan(analysis, context) {
    const input = this._runInput ?? context?.input ?? {};
    const isReturn = idOf(input.returnId) !== null;
    const plan = await super.plan(analysis, context);
    if (plan.llmEnhanced) return isReturn ? { ...plan, actions: withChecks(plan.actions, RETURN_CHECKS) } : plan;
    if (isReturn) return { goal: 'Check one return', actions: [...this.tools.keys()].map(type => ({ type, params: {} })), fallback: null };
    const sellers = (Array.isArray(input.sellers) ? input.sellers : []).map(s => idOf(s.sellerId)).filter(Boolean).slice(0, 5);
    return { goal: 'Check the returns of the sellers with new events', fallback: null,
      actions: sellers.flatMap(sellerId => ['check_refund_amount_validity', 'check_payout_return_timing'].map(type => ({ type, params: { sellerId } }))) };
  }

  /** A check is about this return, whatever a model wrote into its plan. */
  async act(action) {
    const input = this._runInput;
    if (idOf(input?.returnId) === null) return super.act(action);
    const { returnId, orderId, buyerId, sellerId, refundAmount } = input;
    return super.act({ ...action, params: { returnId, orderId, buyerId, sellerId, refundAmount } });
  }

  async observe(actions, context) {
    const result = await super.observe(actions, context);
    if (idOf(this._runInput?.returnId) !== null) return { ...result, riskFactors: returnFindings(actions, this._runInput.returnId) };
    const answers = (type) => actions.filter(a => a.action?.type === type && a.result?.success === true).map(a => a.result.data);
    return { ...result, findings: [
      ...answers('check_payout_return_timing').filter(d => d.collusionIndicator).map(d => ({ sellerId: d.sellerId, type: 'RETURNS_AFTER_PAYOUT', severity: 'MEDIUM', reason: `${d.returnsNearPayouts} returns within 48 hours after a payout; who filed them was not checked` })),
      ...answers('check_refund_amount_validity').filter(d => d.anomalousRefunds > 0).map(d => ({ sellerId: d.sellerId, type: 'REFUND_ABOVE_PURCHASE', severity: 'MEDIUM', reason: `${d.anomalousRefunds} granted refunds above the approved transaction` })),
    ] };
  }

  /** The last step that can change a decision: no approval without the checks, no refusal without a finding from the records. */
  async _applyFinalDecisionSafety(thought, input) {
    await super._applyFinalDecisionSafety(thought, input);
    const { result } = thought;
    if (!result || idOf(input?.returnId) === null) return;
    const answer = result.recommendation ?? result.decision;
    const word = wordOf(answer);
    const hold = returnHold(thought.actions, input);
    const findings = returnFindings(thought.actions, input.returnId);
    const mayRefuse = findings.some(f => f.refusal);
    let action = threeWay(answer, { refuse: 'DENY', review: 'INVESTIGATE' });
    let reason = (isObject(answer) && (answer.reason || answer.reasoning)) || (word ? '' : 'The agent gave no decision: a person has to look at it');
    if (action === 'DENY' && !mayRefuse) {
      action = 'INVESTIGATE';
      reason = `${findings.length > 0 ? 'What was found can have harmless causes' : 'Nothing on record speaks against this return'}, so it cannot be refused: a person has to look at it. The agent said: ${reason || word}`;
    }
    if (action === 'APPROVE' && !hold) reason = [reason, RETURN_BASIS].filter(Boolean).join('. ');
    if (hold && action === 'APPROVE') { action = 'INVESTIGATE'; reason = hold.reason; } else if (hold && !reason.includes(hold.reason)) reason = [reason, hold.reason].filter(Boolean).join('. ');
    result.decision = action;
    result.recommendation = { ...(isObject(answer) ? answer : {}), action, reason, ...(word !== action && { originalAction: answer?.originalAction ?? word }) };
    result.reasoning = reason;
    result.approvalHold = hold;
    result.refusalSupported = mayRefuse;
    result.pattern = patternOf(thought.actions, input.sellerId);
  }

  /** The own decision is no knowledge about the seller or the buyer: only a person can say what was fraud. */
  async writeBackKnowledge() {}
  determineOutcome() { return null; }

  // ============================================================================
  // AUTONOMOUS AGENT OVERRIDES
  // ============================================================================

  _buildScanInput() {
    const returnEvents = this.eventBuffer.filter(event => {
      const domain = event.data?.domain || event.domain || '';
      const eventType = event.data?.eventType || event.eventType || '';
      return (
        domain.toLowerCase().includes('return') ||
        eventType.toLowerCase().includes('return') ||
        eventType.toLowerCase().includes('refund')
      );
    });

    const sellerMap = {};
    for (const event of returnEvents) {
      const sellerId = event.data?.sellerId || event.sellerId || 'unknown';
      if (!sellerMap[sellerId]) sellerMap[sellerId] = [];
      sellerMap[sellerId].push(event);
    }

    return {
      sellers: Object.entries(sellerMap).map(([sellerId, events]) => ({
        sellerId, events, eventCount: events.length
      })),
      totalEvents: returnEvents.length,
      scanTimestamp: new Date().toISOString()
    };
  }

  /** Detections stay with this agent: they rest on returns that anybody can file, so nothing about the seller is sent or stored. */
  async _postCycle(result) {
    if (!Array.isArray(this.detections)) this.detections = [];

    // `actions` of a run are its tool calls, which are no detections
    const found = [result?.actions, result?.findings, result?.result?.actions, result?.result?.findings, result?.detections]
      .find(list => Array.isArray(list) && list.some(d => !isObject(d?.action))) ?? [];
    const detections = found.filter(d => !isObject(d?.action));

    if (detections.length === 0) {
      return { detectionsEmitted: 0, timestamp: new Date().toISOString() };
    }

    let detectionsEmitted = 0;

    for (const detection of detections) {
      this.detections.push({ ...detection, detectedAt: new Date().toISOString() });
      detectionsEmitted++;
    }

    if (this.detections.length > 200) {
      this.detections = this.detections.slice(-200);
    }

    return { detectionsEmitted, timestamp: new Date().toISOString() };
  }
}

// ============================================================================
// SINGLETON EXPORT
// ============================================================================

let instance = null;

export function getReturnsAbuseAgent() {
  if (!instance) {
    instance = new ReturnsAbuseAgent();
  }
  return instance;
}

export default ReturnsAbuseAgent;
