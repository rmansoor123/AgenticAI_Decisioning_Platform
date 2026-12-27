/**
 * Buyer Trust Agent
 *
 * Evaluates buyer trustworthiness by analyzing first-purchase risk, chargeback
 * history, multi-account patterns, dispute ratios, and purchase velocity.
 *
 * Decisions: APPROVE / FLAG / RESTRICT
 * Safe default on error: FLAG
 * Domain weight: 0.08
 */

import { BaseAgent } from '../core/base-agent.js';
import { db_ops } from '../../shared/common/database.js';
import { CONFIDENCE } from '../core/chain-of-thought.js';
import { getKnowledgeBase } from '../core/knowledge-base.js';
import { createSelfCorrection } from '../core/self-correction.js';
import { getThresholdManager } from '../core/threshold-manager.js';
import { changeDecision } from '../core/decision-shape.js';
import { answering, basisOf, BUYER_CHECKS, buyerHold, differsInCase, idOf, isChargeback, isContested, isDisputed, isPaid, isPurchase, readRows, sameId, threeWay, withChecks, withoutDevices, wordOf } from './buyer-checks.js';

/** The recorded purchases of one buyer. A missing id matches nothing. */
async function purchasesOf(buyerId) {
  if (idOf(buyerId) === null) throw new Error('No buyer id was given');
  const { rows, complete } = await readRows(db_ops, 'transactions');
  const otherSpelling = rows.some(t => differsInCase(t.buyerId, buyerId));
  const purchases = rows.filter(t => sameId(t.buyerId, buyerId) && isPurchase(t));
  const numbersOf = (t) => [t.transactionId, t.orderId, t.originalTransactionId].map(idOf).filter(Boolean);
  // a chargeback can be a row of its own beside the purchase
  const contestedNumbers = new Set(purchases.filter(isContested).flatMap(numbersOf));
  const paidPurchases = purchases.filter(t => isPaid(t) && !numbersOf(t).some(n => contestedNumbers.has(n))).length;
  return { purchases, complete: complete && !otherSpelling, otherSpelling, paidPurchases, contested: purchases.filter(isContested).length };
}

/** Things that honest buyers have too: alone or together they give few points. */
const PROVES_NOTHING = ['HIGH_RISK_FIRST_PURCHASE', 'HIGH_VALUE_FIRST_PURCHASE', 'NEW_ACCOUNT', 'INCOMPLETE_PROFILE', 'SHARED_DETAILS'];
const MAX_WEAK_SCORE = 25;
/** Only these may support a restriction. Speed, spend, a model score and rules of the platform never do. */
const MAY_RESTRICT = ['SERIAL_CHARGEBACK', 'HIGH_CHARGEBACK_RATE', 'RECENT_CHARGEBACK_SPIKE', 'EXTREME_DISPUTE_RATIO', 'HIGH_DISPUTE_RATIO'];
const supportsRestriction = (f) => MAY_RESTRICT.includes(f.factor) && !f.source;

export class BuyerTrustAgent extends BaseAgent {
  constructor() {
    super({
      name: 'Buyer Trust Agent',
      role: 'BUYER_TRUST',
      agentId: 'BUYER_TRUST',
      capabilities: [
        'first_purchase_analysis',
        'chargeback_monitoring',
        'multi_account_detection',
        'dispute_analysis',
        'velocity_tracking'
      ]
    });

    this.riskThresholds = {
      APPROVE: { max: 30 },
      FLAG: { min: 31, max: 65 },
      RESTRICT: { min: 66 }
    };

    // the model score and the rules of the platform look at the seller
    this.devices = new Set();   // one entry for each run that has not ended
    this.skipPlatformEnrich = true;
    this.allowToolDiscovery = false;

    this.registerTools();
    this.knowledgeBase = getKnowledgeBase();
    this.selfCorrection = createSelfCorrection(this.agentId);
    this._thresholdManager = getThresholdManager();
  }

  // business/buyer-trust reads the decision as an object, also after a change
  get decisionActions() { return ['APPROVE', 'FLAG', 'RESTRICT']; }

  get autonomyThresholds() {
    return this._thresholdManager.getThresholds(this.agentId);
  }

  async registerTools() {
    // Tool 1: Check first purchase risk — new buyer with high value first purchase
    this.registerTool('check_first_purchase_risk', 'Analyze new buyer + high value first purchase risk', answering(async (params) => {
      const {  buyerData } = params;

      const buyerId = buyerData?.buyerId;
      const { purchases: allTransactions, complete, paidPurchases } = await purchasesOf(buyerId);

      const isFirstPurchase = allTransactions.length <= 1;
      const currentAmount = buyerData?.amount || 0;

      // Account age analysis
      const accountCreated = buyerData?.accountCreatedAt ? new Date(buyerData.accountCreatedAt) : null;
      const accountAgeDays = accountCreated ? (Date.now() - accountCreated) / (1000 * 60 * 60 * 24) : null;
      const isNewAccount = accountAgeDays !== null && accountAgeDays < 7;

      // High value threshold — first purchase over $500 is suspicious
      const isHighValue = currentAmount > 500;
      const isVeryHighValue = currentAmount > 2000;

      // What nobody recorded is unknown: neither verified nor a gap
      const verification = (v) => (v === true ? 'verified' : v === false ? 'not_verified' : 'unknown');
      const email = verification(buyerData?.emailVerified);
      const phone = verification(buyerData?.phoneVerified);
      const known = [email, phone].filter(v => v !== 'unknown');
      const profileCompleteness = known.length === 0 ? null : known.filter(v => v === 'verified').length / known.length;

      const highRiskFirstPurchase = isFirstPurchase && isHighValue && isNewAccount;

      let riskScore = 0;
      if (isFirstPurchase && isHighValue) riskScore += 10;
      if (isNewAccount) riskScore += 5;
      if (profileCompleteness !== null && profileCompleteness < 0.5) riskScore += 5;
      if (highRiskFirstPurchase) riskScore += 5;

      return {
        success: true,
        data: {
          buyerId,
          isFirstPurchase,
          currentAmount,
          accountAgeDays: accountAgeDays !== null ? Math.round(accountAgeDays) : null,
          isNewAccount,
          isHighValue,
          isVeryHighValue,
          purchasesOnRecord: allTransactions.length,
          complete,
          paidPurchases,
          email,
          phone,
          profileCompleteness,
          highRiskFirstPurchase,
          note: 'A new account or a first purchase is no sign of fraud by itself',
          riskScore,
          riskLevel: riskScore >= 15 ? 'MEDIUM' : 'LOW'
        }
      };
    }));

    // Tool 2: Check chargeback history — buyer chargeback/dispute rate
    this.registerTool('check_chargeback_history', 'Analyze buyer chargeback and dispute rate', answering(async (params) => {
      const {  buyerData } = params;

      const buyerId = buyerData?.buyerId;
      const { purchases: allTransactions, complete, otherSpelling, paidPurchases, contested } = await purchasesOf(buyerId);

      const chargebacks = allTransactions.filter(isChargeback);
      const disputes = allTransactions.filter(isDisputed);

      const chargebackRate = allTransactions.length > 0 ? chargebacks.length / allTransactions.length : 0;
      const disputeRate = allTransactions.length > 0 ? disputes.length / allTransactions.length : 0;

      // Recent chargebacks are more concerning
      const now = Date.now();
      const recentChargebacks = chargebacks.filter(t =>
        (now - new Date(t.timestamp || t.createdAt)) < 90 * 24 * 60 * 60 * 1000
      );

      // Total chargeback amount
      const chargebackAmount = chargebacks.reduce((sum, t) => sum + (t.amount || 0), 0);
      const totalAmount = allTransactions.reduce((sum, t) => sum + (t.amount || 0), 0);
      const chargebackAmountRate = totalAmount > 0 ? chargebackAmount / totalAmount : 0;

      const highChargebackRate = chargebackRate > 0.05 && chargebacks.length >= 2;
      const serialChargeback = chargebacks.length >= 5;
      const recentChargebackSpike = recentChargebacks.length >= 3;

      let riskScore = 0;
      if (highChargebackRate) riskScore += 30;
      if (serialChargeback) riskScore += 25;
      if (recentChargebackSpike) riskScore += 20;
      if (chargebackAmountRate > 0.1) riskScore += 15;
      if (disputeRate > 0.15) riskScore += 10;

      return {
        success: true,
        data: {
          buyerId,
          complete,
          otherSpelling,
          paidPurchases,
          contested,
          totalTransactions: allTransactions.length,
          chargebacks: chargebacks.length,
          disputes: disputes.length,
          chargebackRate: Math.round(chargebackRate * 1000) / 1000,
          disputeRate: Math.round(disputeRate * 1000) / 1000,
          recentChargebacks: recentChargebacks.length,
          chargebackAmount,
          chargebackAmountRate: Math.round(chargebackAmountRate * 100) / 100,
          highChargebackRate,
          serialChargeback,
          recentChargebackSpike,
          riskScore: Math.min(riskScore, 85),
          riskLevel: riskScore >= 50 ? 'CRITICAL' : riskScore >= 30 ? 'HIGH' : riskScore >= 15 ? 'MEDIUM' : 'LOW'
        }
      };
    }));

    // Tool 3: Detect multi-account buyer — shared device/IP/address across buyer accounts
    this.registerTool('detect_multi_account_buyer', 'Detect shared device/IP/address across buyer accounts', answering(async (params) => {
      const {  buyerData } = params;

      const buyerId = idOf(buyerData?.buyerId);
      if (buyerId === null) throw new Error('No buyer id was given');
      const { rows, complete } = await readRows(db_ops, 'transactions');
      const othersWith = (field, value) => (idOf(value) === null ? 0
        : new Set(rows.filter(t => sameId(t[field], value) && idOf(t.buyerId) !== null && !sameId(t.buyerId, buyerId)).map(t => idOf(t.buyerId))).size);

      const sameIPBuyers = othersWith('buyerIP', buyerData?.ipAddress);
      const sameDeviceBuyers = othersWith('deviceFingerprint', buyerData?.deviceFingerprint);
      const sameAddressBuyers = othersWith('shippingAddress', buyerData?.shippingAddress);
      const overlapSignals = [sameIPBuyers, sameDeviceBuyers, sameAddressBuyers].filter(n => n > 0).length;
      const riskScore = overlapSignals * 5;

      return {
        success: true,
        data: {
          buyerId,
          complete,
          sameIPBuyers,
          sameDeviceBuyers,
          sameAddressBuyers,
          sharedIP: sameIPBuyers > 0,
          sharedDevice: sameDeviceBuyers > 0,
          sharedAddress: sameAddressBuyers > 0,
          overlapSignals,
          note: 'People of one home share all three, so this is no sign of fraud by itself',
          riskScore,
          riskLevel: overlapSignals >= 2 ? 'MEDIUM' : 'LOW'
        }
      };
    }));

    // Tool 4: Check dispute ratio — dispute-to-purchase ratio above threshold
    this.registerTool('check_dispute_ratio', 'Analyze dispute-to-purchase ratio above threshold', answering(async (params) => {
      const {  buyerData } = params;

      const buyerId = buyerData?.buyerId;
      const { purchases: allTransactions, complete, otherSpelling, paidPurchases, contested } = await purchasesOf(buyerId);

      const disputes = allTransactions.filter(t => isDisputed(t) || isChargeback(t));

      const totalPurchases = allTransactions.length;
      const totalDisputes = disputes.length;
      const disputeRatio = totalPurchases > 0 ? totalDisputes / totalPurchases : 0;

      // Time-based analysis — escalating dispute frequency
      const now = Date.now();
      const windows = {
        '30d': disputes.filter(d => (now - new Date(d.timestamp || d.createdAt)) < 30 * 24 * 60 * 60 * 1000),
        '90d': disputes.filter(d => (now - new Date(d.timestamp || d.createdAt)) < 90 * 24 * 60 * 60 * 1000),
        '365d': disputes.filter(d => (now - new Date(d.timestamp || d.createdAt)) < 365 * 24 * 60 * 60 * 1000)
      };

      const monthlyRate30d = windows['30d'].length;
      const monthlyRate90d = windows['90d'].length / 3;
      const escalating = monthlyRate30d > monthlyRate90d * 1.5 && monthlyRate30d >= 2;

      // Category analysis — disputes concentrated on specific item types
      const disputeCategories = disputes.map(d => d.category).filter(Boolean);
      const categoryFreq = {};
      disputeCategories.forEach(c => { categoryFreq[c] = (categoryFreq[c] || 0) + 1; });
      const concentratedCategory = Object.values(categoryFreq).some(c => c >= 3);

      const highDisputeRatio = disputeRatio > 0.1 && totalDisputes >= 3;
      const extremeDisputeRatio = disputeRatio > 0.3 && totalDisputes >= 5;

      let riskScore = 0;
      if (extremeDisputeRatio) riskScore += 35;
      else if (highDisputeRatio) riskScore += 25;
      if (escalating) riskScore += 20;
      if (concentratedCategory) riskScore += 15;
      if (monthlyRate30d >= 3) riskScore += 15;

      return {
        success: true,
        data: {
          buyerId,
          complete,
          otherSpelling,
          paidPurchases,
          contested,
          totalPurchases,
          totalDisputes,
          disputeRatio: Math.round(disputeRatio * 1000) / 1000,
          monthlyRate30d,
          monthlyRate90d: Math.round(monthlyRate90d * 100) / 100,
          escalating,
          concentratedCategory,
          highDisputeRatio,
          extremeDisputeRatio,
          riskScore: Math.min(riskScore, 85),
          riskLevel: riskScore >= 50 ? 'CRITICAL' : riskScore >= 30 ? 'HIGH' : riskScore >= 15 ? 'MEDIUM' : 'LOW'
        }
      };
    }));

    // Tool 5: Check buyer velocity — purchase velocity anomaly, too many orders in short time
    this.registerTool('check_buyer_velocity', 'Detect purchase velocity anomaly — too many orders in short time', answering(async (params) => {
      const {  buyerData } = params;

      const buyerId = buyerData?.buyerId;
      const { purchases: allTransactions, complete, paidPurchases } = await purchasesOf(buyerId);

      const now = Date.now();
      const windows = {
        '1h': allTransactions.filter(t => (now - new Date(t.timestamp || t.createdAt)) < 60 * 60 * 1000),
        '24h': allTransactions.filter(t => (now - new Date(t.timestamp || t.createdAt)) < 24 * 60 * 60 * 1000),
        '7d': allTransactions.filter(t => (now - new Date(t.timestamp || t.createdAt)) < 7 * 24 * 60 * 60 * 1000)
      };

      // High velocity thresholds
      const rapidPurchasing = windows['1h'].length >= 5;
      const highDailyVolume = windows['24h'].length >= 20;
      const highWeeklyVolume = windows['7d'].length >= 50;

      // Amount velocity — total spend in short windows
      const hourlySpend = windows['1h'].reduce((s, t) => s + (t.amount || 0), 0);
      const dailySpend = windows['24h'].reduce((s, t) => s + (t.amount || 0), 0);
      const highHourlySpend = hourlySpend > 5000;
      const highDailySpend = dailySpend > 20000;

      // Identical purchases — same item bought multiple times
      const itemCounts = {};
      windows['24h'].forEach(t => {
        const item = t.itemId || t.listingId;
        if (item) itemCounts[item] = (itemCounts[item] || 0) + 1;
      });
      const duplicatePurchases = Object.values(itemCounts).filter(c => c >= 3).length;
      const hasDuplicates = duplicatePurchases > 0;

      let riskScore = 0;
      if (rapidPurchasing) riskScore += 30;
      if (highDailyVolume) riskScore += 20;
      if (highWeeklyVolume) riskScore += 10;
      if (highHourlySpend) riskScore += 20;
      if (highDailySpend) riskScore += 15;
      if (hasDuplicates) riskScore += 15;

      return {
        success: true,
        data: {
          buyerId,
          complete,
          paidPurchases,
          purchases1h: windows['1h'].length,
          purchases24h: windows['24h'].length,
          purchases7d: windows['7d'].length,
          hourlySpend,
          dailySpend,
          rapidPurchasing,
          highDailyVolume,
          highHourlySpend,
          highDailySpend,
          duplicatePurchases,
          hasDuplicates,
          riskScore: Math.min(riskScore, 85),
          riskLevel: riskScore >= 50 ? 'CRITICAL' : riskScore >= 30 ? 'HIGH' : riskScore >= 15 ? 'MEDIUM' : 'LOW'
        }
      };
    }));

    // Agentic tools
    this.registerTool('search_knowledge_base', 'Search knowledge base for similar buyer fraud cases', async (params) => {
      const { query, sellerId } = params;
      const results = await this.knowledgeBase.searchKnowledge(null, query, sellerId ? { sellerId } : {}, 5);
      return { success: true, data: { results, count: results.length } };
    });

    this.registerTool('retrieve_memory', 'Retrieve relevant buyer fraud patterns from long-term memory', async (params) => {
      const { context } = params;
      const memories = await this.memoryStore.queryLongTerm(this.agentId, context, 5);
      return { success: true, data: { memories, count: memories.length } };
    });
  }

  async think(input, context) {
    const { sellerId, buyerData } = input;
    this.addObservation(`Starting buyer trust evaluation for seller: ${sellerId}, buyer: ${buyerData?.buyerId || 'unknown'}`);

    const llmThink = await super.think(input, context);
    if (llmThink.llmEnhanced) {
      return { ...llmThink, riskIndicators: this.identifyInitialRiskIndicators(input) };
    }

    const riskIndicators = this.identifyInitialRiskIndicators(input);
    this.addHypothesis(
      `Buyer trust assessment needed — ${riskIndicators.length} initial indicators`,
      CONFIDENCE.POSSIBLE
    );

    return {
      understanding: `Evaluating buyer trust for buyer: ${buyerData?.buyerId || 'unknown'}`,
      riskIndicators,
      relevantMemory: this.retrieveRelevantMemory(input),
      availableTools: Array.from(this.tools.keys())
    };
  }

  async plan(analysis, context) {
    const llmPlan = await super.plan(analysis, context);
    // the model may leave out what an approval needs; act() fills in the buyer
    if (llmPlan.llmEnhanced && llmPlan.actions.length > 0) return { ...llmPlan, actions: withChecks(llmPlan.actions, BUYER_CHECKS) };

    const input = this._runInput ?? context.input ?? {};
    const actions = [
      { type: 'check_first_purchase_risk', params: { sellerId: input.sellerId, buyerData: input.buyerData } },
      { type: 'check_chargeback_history', params: { sellerId: input.sellerId, buyerData: input.buyerData } },
      { type: 'detect_multi_account_buyer', params: { sellerId: input.sellerId, buyerData: input.buyerData } },
      { type: 'check_dispute_ratio', params: { sellerId: input.sellerId, buyerData: input.buyerData } },
      { type: 'check_buyer_velocity', params: { sellerId: input.sellerId, buyerData: input.buyerData } },
      { type: 'search_knowledge_base', params: { query: `buyer fraud ${input.buyerData?.buyerId || ''}` } },
      { type: 'retrieve_memory', params: { context: `buyer trust ${input.buyerData?.buyerId || ''}` } }
    ];

    return {
      goal: 'Complete buyer trust evaluation',
      actions,
      fallback: { type: 'default_flag', reason: 'incomplete_buyer_evaluation' }
    };
  }

  /** A check is about this buyer, whatever a model wrote into its plan. */
  async act(action) {
    const input = this._runInput;
    if (!input || !/^(check|detect)_/.test(action.type)) return super.act(action);
    return super.act({ ...action, params: { sellerId: input.sellerId, buyerData: input.buyerData ?? {} } });
  }

  async observe(actions, context) {
    const safeActions = Array.isArray(actions) ? actions : [];
    const evidence = safeActions.map(a => ({
      source: a.action.type,
      data: a.result?.data,
      success: a.result?.success === true,
      timestamp: new Date().toISOString()
    }));

    const riskFactors = this.analyzeEvidence(evidence);
    const overallRisk = this.calculateRisk(riskFactors);
    const input = this._runInput ?? context.input;
    const decision = this._settled(await this.generateDecision(overallRisk, riskFactors), riskFactors, buyerHold(safeActions, input?.buyerData?.buyerId));

    for (const factor of riskFactors) {
      this.addEvidence(`Risk factor: ${factor.factor} (${factor.severity})`);
    }

    const isAutonomous = overallRisk.score < this.autonomyThresholds.ESCALATE_MIN_RISK;
    const needsHumanReview = !isAutonomous || decision.action !== 'APPROVE';

    if (input?.buyerData?.buyerId) {
      this.selfCorrection.logPrediction(
        `BYR-${Date.now().toString(36).toUpperCase()}`,
        input.buyerData.buyerId,
        decision.action,
        decision.confidence,
        this.generateReasoning(riskFactors, decision)
      );
    }

    this.knowledgeBase.addKnowledge('buyer_trust', [{
      _id: `BYR-${Date.now()}`,
      text: `Buyer trust evaluation for buyer ${input?.buyerData?.buyerId || 'unknown'}. No person has confirmed anything. Risk: ${overallRisk.score}. Factors: ${riskFactors.map(f => f.factor).join(', ')}`,
      category: 'buyer_trust', domain: 'buyer_trust',
      outcome: 'pending',
      riskScore: overallRisk.score, source: this.agentId
    }]);

    return {
      success: true,
      evaluationId: `BYR-${Date.now().toString(36).toUpperCase()}`,
      summary: `Buyer trust evaluation complete. ${riskFactors.length} risk factors. ${isAutonomous ? 'Autonomous.' : 'Needs review.'}`,
      evidence, riskFactors, overallRisk, decision,
      confidence: decision.confidence, isAutonomous, needsHumanReview,
      escalationReason: needsHumanReview ? decision.reason : null,
      selfCorrectionStats: this.selfCorrection.getAccuracy(),
      reasoning: this.generateReasoning(riskFactors, decision)
    };
  }

  /** The decision within its limits: no approval while a check is missing, no restriction on what proves nothing. */
  _settled(decision, factors, hold, basis = '') {
    const word = wordOf(decision);
    const action = threeWay(decision, { refuse: 'RESTRICT', review: 'FLAG' });
    const { confidence } = decision;
    const now = { ...decision, action, ...(word !== action && { originalAction: decision.originalAction ?? word }) };
    if (action === 'APPROVE') return hold ? changeDecision(now, 'FLAG', { ...hold, confidence }) : { ...now, reason: [now.reason, basis].filter(Boolean).join('. ') };
    const settled = action === 'FLAG' || factors.some(supportsRestriction) ? now
      : changeDecision(now, 'FLAG', { by: 'weak_evidence', confidence, reason: 'Nothing that was found is a sign of fraud by itself (such as a new account, a shared home or many purchases in a short time): a person has to look at it' });
    return !hold || String(settled.reason).includes(hold.reason) ? settled : { ...settled, reason: [settled.reason, hold.reason].filter(Boolean).join('. ') };
  }

  /** The last step that can change a decision, so nothing before it lifts the limits. */
  async _applyFinalDecisionSafety(thought, input) {
    await super._applyFinalDecisionSafety(thought, input);
    const { result } = thought;
    if (!result || !result.decision) return;
    const hold = buyerHold(thought.actions, input?.buyerData?.buyerId);
    const factors = Array.isArray(result.riskFactors) ? result.riskFactors : [];
    const decision = this._settled(typeof result.decision === 'object' ? result.decision : { action: result.decision }, factors, hold, basisOf(thought.actions, input?.buyerData?.buyerId));
    result.decision = decision;
    if (result.recommendation) result.recommendation = { ...result.recommendation, action: decision.action, reason: decision.reason };
    result.approvalHold = hold;
    result.refusalSupported = factors.some(supportsRestriction);
    result.needsHumanReview = result.needsHumanReview || decision.action !== 'APPROVE';
    result.reasoning = this.generateReasoning(factors, decision);
  }

  /** The device of the buyer stays out of the events: while a run lasts, no event of this agent repeats it. */
  async reason(input, context) {
    const run = { device: input?.buyerData?.deviceFingerprint };
    this.devices.add(run);
    try { return await super.reason(input, context); } finally { this.devices.delete(run); }
  }
  emitEvent(eventType, data) {
    const clean = withoutDevices([...this.devices].map(r => r.device));
    const inAll = (v) => (Array.isArray(v) ? v.map(inAll) : v && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inAll(x)])) : clean(v));
    super.emitEvent(eventType, this.devices.size ? inAll(data) : data);
  }
  /** What goes into events and traces: without the device. */
  sanitizeInput(input) {
    const clean = super.sanitizeInput(input);
    if (!clean || typeof clean !== 'object') return clean;
    const { deviceFingerprint: _device, buyerData, stated, ...rest } = clean;
    return { ...rest, ...(buyerData !== undefined && { buyerData: this.sanitizeInput(buyerData) }), ...(stated !== undefined && { stated: this.sanitizeInput(stated) }) };
  }

  /** The own decision is no knowledge: only a person can say what was fraud and what was not. */
  async writeBackKnowledge() {}
  determineOutcome() { return null; }

  identifyInitialRiskIndicators(input) {
    const indicators = [];
    if (!input.buyerData) indicators.push('NO_BUYER_DATA');
    if (input.buyerData?.amount > 2000) indicators.push('HIGH_VALUE_TRANSACTION');
    if (input.buyerData?.accountCreatedAt) {
      const ageDays = (Date.now() - new Date(input.buyerData.accountCreatedAt)) / (1000 * 60 * 60 * 24);
      if (ageDays < 7) indicators.push('NEW_BUYER_ACCOUNT');
    }
    if (input.buyerData?.chargedBack) indicators.push('PRIOR_CHARGEBACK');
    return indicators;
  }

  analyzeEvidence(evidence) {
    const factors = [];

    evidence.forEach(e => {
      if (!e.success || !e.data) return;

      if (e.source === 'check_first_purchase_risk') {
        if (e.data.highRiskFirstPurchase) factors.push({ factor: 'HIGH_RISK_FIRST_PURCHASE', severity: 'MEDIUM', score: 15 });
        else if (e.data.isFirstPurchase && e.data.isHighValue) factors.push({ factor: 'HIGH_VALUE_FIRST_PURCHASE', severity: 'MEDIUM', score: 10 });
        if (e.data.isNewAccount) factors.push({ factor: 'NEW_ACCOUNT', severity: 'LOW', score: 5 });
        if (e.data.profileCompleteness !== null && e.data.profileCompleteness < 0.5) factors.push({ factor: 'INCOMPLETE_PROFILE', severity: 'LOW', score: 5 });
      }

      if (e.source === 'check_chargeback_history') {
        if (e.data.serialChargeback) factors.push({ factor: 'SERIAL_CHARGEBACK', severity: 'CRITICAL', score: 40 });
        else if (e.data.highChargebackRate) factors.push({ factor: 'HIGH_CHARGEBACK_RATE', severity: 'HIGH', score: 30 });
        if (e.data.recentChargebackSpike) factors.push({ factor: 'RECENT_CHARGEBACK_SPIKE', severity: 'HIGH', score: 25 });
      }

      if (e.source === 'detect_multi_account_buyer') {
        if (e.data.overlapSignals > 0) factors.push({ factor: 'SHARED_DETAILS', severity: 'LOW', score: 5 * e.data.overlapSignals });
      }

      if (e.source === 'check_dispute_ratio') {
        if (e.data.extremeDisputeRatio) factors.push({ factor: 'EXTREME_DISPUTE_RATIO', severity: 'CRITICAL', score: 35 });
        else if (e.data.highDisputeRatio) factors.push({ factor: 'HIGH_DISPUTE_RATIO', severity: 'HIGH', score: 25 });
        if (e.data.escalating) factors.push({ factor: 'ESCALATING_DISPUTES', severity: 'HIGH', score: 20 });
      }

      if (e.source === 'check_buyer_velocity') {
        if (e.data.rapidPurchasing) factors.push({ factor: 'RAPID_PURCHASING', severity: 'CRITICAL', score: 30 });
        if (e.data.highHourlySpend) factors.push({ factor: 'HIGH_HOURLY_SPEND', severity: 'HIGH', score: 20 });
        if (e.data.hasDuplicates) factors.push({ factor: 'DUPLICATE_PURCHASES', severity: 'MEDIUM', score: 15 });
        if (e.data.highDailyVolume) factors.push({ factor: 'HIGH_DAILY_VOLUME', severity: 'MEDIUM', score: 15 });
      }
    });

    return factors;
  }

  calculateRisk(factors) {
    const sum = (list) => list.reduce((total, f) => total + (f.score || 0), 0);
    const weak = factors.filter(f => PROVES_NOTHING.includes(f.factor));
    const totalScore = Math.min(sum(weak), MAX_WEAK_SCORE) + sum(factors.filter(f => !weak.includes(f)));
    const normalizedScore = Math.max(0, Math.min(100, totalScore));

    return {
      score: normalizedScore,
      level: normalizedScore > 65 ? 'CRITICAL' : normalizedScore > 40 ? 'HIGH' : normalizedScore > 20 ? 'MEDIUM' : 'LOW',
      factorCount: factors.length,
      criticalFactors: factors.filter(f => f.severity === 'CRITICAL').length,
      highFactors: factors.filter(f => f.severity === 'HIGH').length
    };
  }

  async generateDecision(risk, factors) {
    if (this.llmClient?.enabled) {
      try {
        let decisionContent = '';
        try {
          const { getPromptRegistry } = await import('../core/prompt-registry.js');
          const registry = getPromptRegistry();
          const prompt = registry.getPromptById('buyer-trust-decision');
          decisionContent = prompt?.content || '';
        } catch { /* fallback */ }
        const systemPrompt = decisionContent || 'You are the buyer trust authority. Return ONLY valid JSON: {"action":"APPROVE|FLAG|RESTRICT", "confidence":0.0-1.0, "reason":"..."}';
        const userPrompt = `Risk score: ${risk.score}/100, Critical: ${risk.criticalFactors}, High: ${risk.highFactors}\nFactors: ${factors.map(f => `${f.factor} (${f.severity}, score:${f.score})`).join(', ')}`;
        const result = await this.llmClient.complete(systemPrompt, userPrompt);
        if (result?.content) {
          const jsonMatch = result.content.match(/\{[\s\S]*?\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            if (['APPROVE', 'FLAG', 'RESTRICT'].includes(parsed.action)) {
              return { ...parsed, llmEnhanced: true };
            }
          }
        }
      } catch { /* fallback */ }
    }

    const thresholds = this.autonomyThresholds;
    if (risk.score >= (thresholds.AUTO_REJECT_MIN_RISK || 66) || risk.criticalFactors > 0) {
      return { action: 'RESTRICT', confidence: 0.90, reason: 'The records show a high risk: a restriction is proposed' };
    } else if (risk.score >= (thresholds.AUTO_APPROVE_MAX_RISK || 31)) {
      return { action: 'FLAG', confidence: 0.75, reason: 'What was found has enough points that a person has to look at it' };
    }
    return { action: 'APPROVE', confidence: 0.85, reason: factors.some(supportsRestriction) ? 'The points of what was found are below the limit for a person' : 'The records of this buyer show no sign of fraud' };
  }

  generateReasoning(factors, decision) {
    const desc = factors.map(f => `- ${f.factor.replace(/_/g, ' ')}: ${supportsRestriction(f) ? f.severity : 'noticeable, no sign of fraud by itself'} (score: ${f.score})`).join('\n');
    return `## Buyer Trust Summary\n\n### Risk Factors:\n${desc || '- No significant risk factors'}\n\n### Decision: ${decision.action}\n${decision.reason}${Number.isFinite(decision.confidence) ? `\n\n### Confidence: ${(decision.confidence * 100).toFixed(0)}%` : ''}`.trim();
  }

  async evaluateBuyer(sellerId, buyerData, extraContext = {}) {
    this.status = 'EVALUATING';
    this.currentTask = sellerId;
    const input = { sellerId, buyerData, ...buyerData };
    const result = await this.reason(input, { input, ...extraContext });
    this.status = 'IDLE';
    this.currentTask = null;
    return result;
  }
}

let instance = null;
export function getBuyerTrustAgent() {
  if (!instance) instance = new BuyerTrustAgent();
  return instance;
}

export default BuyerTrustAgent;
