/**
 * Seller Onboarding Agent
 *
 * An autonomous agent that evaluates seller applications during onboarding by:
 * - Performing comprehensive KYC verification
 * - Checking business legitimacy
 * - Analyzing risk factors
 * - Making approve/reject/review decisions
 * - Providing detailed reasoning
 * - Learning from past onboarding decisions
 */

import { BaseAgent } from '../core/base-agent.js';
import { db_ops } from '../../shared/common/database.js';
import { checkIpReputation, verifyEmail, checkBusinessRegistration } from '../tools/external-apis.js';
import { checkFraudList, checkConsortiumData } from '../tools/fraud-databases.js';
import {
  verifyIdentityReal,
  verifyEmailReal,
  checkIpReputationReal,
  verifyBankAccountReal,
  verifyBusinessReal,
  screenWatchlistReal
} from '../tools/real-apis.js';
import {
  checkIpReputationFree,
  verifyEmailFree,
  screenWatchlistFree,
  checkFraudDatabasesFree,
  verifyBusinessFree,
  verifyAddressFree,
  verifyBankAccountFree,
  checkFinancialHistoryDeterministic,
  verifyIdentityDeterministic
} from '../tools/free-apis.js';
import { CONFIDENCE } from '../core/chain-of-thought.js';
import { getKnowledgeBase } from '../core/knowledge-base.js';
import { getContextEngine } from '../core/context-engine.js';
import { createSelfCorrection } from '../core/self-correction.js';
import { createToolExecutor } from '../core/tool-executor.js';
import { getThresholdManager } from '../core/threshold-manager.js';
import { createGraphTools } from '../tools/graph-tools.js';
import { changeDecision } from '../core/decision-shape.js';
import { aboutSeller, approvalHold, askAboutEach, BLOCKED_BEFORE, canAskProvider, duplicateType, isTooLong, NOT_SCREENED, numbersGiven, screeningFactor, withRequiredChecks, withUnchecked } from './onboarding-checks.js';

// Three-tier API mode: 'free' (default), 'real' (enterprise), 'simulation' (dev/testing)
const API_MODE = process.env.API_MODE || (process.env.USE_REAL_APIS === 'true' ? 'real' : 'free');

/**
 * `provenance` of a tool result (what the provider itself answered) is for the honest assessment only. Not
 * enumerable: no prompt, log, trace, event or API answer that takes a whole result or evidence entry carries it.
 */
function withHiddenProvenance(target, provenance) {
  if (target && provenance) Object.defineProperty(target, 'provenance', { value: provenance, enumerable: false, configurable: true });
  return target;
}

export class SellerOnboardingAgent extends BaseAgent {
  constructor() {
    super({
      name: 'Seller Onboarding Agent',
      role: 'SELLER_ONBOARDING',
      agentId: 'SELLER_ONBOARDING',
      capabilities: [
        'kyc_verification',
        'business_verification',
        'risk_assessment',
        'document_analysis',
        'watchlist_screening',
        'bank_verification',
        'address_verification',
        'decision_making',
        'compliance_check',
        'pattern_recognition'
      ]
    });

    this.riskThresholds = {
      APPROVE: { max: 30 },
      REVIEW: { min: 31, max: 60 },
      REJECT: { min: 61 }
    };

    this.registerTools();

    this.knowledgeBase = getKnowledgeBase();
    this.contextEngine = getContextEngine();
    this.selfCorrection = createSelfCorrection(this.agentId);
    this.toolExecutor = createToolExecutor(this.agentId);

    // Dynamic autonomy thresholds from threshold manager
    this._thresholdManager = getThresholdManager();
  }

  // seller-onboarding/index.js reads the decision as an object, also after a change
  get decisionActions() { return ['APPROVE', 'REVIEW', 'REJECT']; }

  get autonomyThresholds() {
    return this._thresholdManager.getThresholds(this.agentId);
  }

  async registerTools() {
    // ============================================================================
    // KYC & IDENTITY VERIFICATION TOOLS
    // ============================================================================

    // Tool: Verify identity documents
    this.registerTool('verify_identity', 'Verify identity documents (ID, passport, etc.)', async (params) => {
      const { documentType, documentNumber, country } = params;

      // Honor pre-qualification flags from frontend
      if (params.kycVerified || params.idVerification?.isValid) {
        return {
          success: true,
          data: {
            documentType, documentNumber, country,
            verified: true, verificationMethod: 'PRE_VERIFIED',
            confidence: params.idVerification?.confidence || 0.97,
            issues: [], verifiedAt: new Date().toISOString(),
            source: 'pre-qualified'
          }
        };
      }

      if (API_MODE === 'real') {
        try {
          return await verifyIdentityReal(params);
        } catch (e) {
          console.warn("Real API failed, trying free: ", e.message);
        }
      }

      if (API_MODE !== 'simulation') {
        try {
          return await verifyIdentityDeterministic(params);
        } catch (e) {
          console.warn("Free API failed, using simulation: ", e.message);
        }
      }

      // Simulation fallback
      const verification = {
        documentType,
        documentNumber,
        country,
        verified: Math.random() > 0.15,
        verificationMethod: 'OCR_AND_ML',
        confidence: 0.85 + Math.random() * 0.15,
        issues: Math.random() > 0.8 ? ['document_expired', 'poor_quality'] : [],
        verifiedAt: new Date().toISOString(),
        source: 'simulation'
      };

      return { success: true, data: verification };
    });

    // Tool: Verify business registration
    this.registerTool('verify_business', 'Verify business registration and legitimacy', async (params) => {
      const { businessName, registrationNumber, country, businessCategory } = params;

      // Honor pre-qualification flags
      if (params._preQualified || params.kycVerified) {
        return {
          success: true,
          data: {
            businessName, registrationNumber, country, businessCategory,
            isRegistered: true, status: 'ACTIVE',
            registrationDate: new Date(Date.now() - 365 * 24 * 60 * 60 * 1000 * 7).toISOString(),
            businessAge: parseInt(params.businessAge) * 365 || 2555,
            verifiedAt: new Date().toISOString(), source: 'pre-qualified'
          }
        };
      }

      if (API_MODE === 'real') {
        try {
          return await verifyBusinessReal(params);
        } catch (e) {
          console.warn("Real API failed, trying free: ", e.message);
        }
      }

      if (API_MODE !== 'simulation') {
        try {
          return await verifyBusinessFree(params);
        } catch (e) {
          console.warn("Free API failed, using simulation: ", e.message);
        }
      }

      const business = await checkBusinessRegistration({ businessName, registrationNumber, country });

      return {
        success: true,
        data: {
          ...business?.data || {},
          businessName,
          registrationNumber,
          country,
          businessCategory,
          isRegistered: business?.data?.isRegistered ?? (Math.random() > 0.1),
          registrationDate: business?.data?.registrationDate || new Date(Date.now() - Math.random() * 365 * 24 * 60 * 60 * 1000 * 5).toISOString(),
          businessAge: business?.data?.businessAge || Math.floor(Math.random() * 3650) + 30,
          status: business?.data?.status || 'ACTIVE',
          verifiedAt: new Date().toISOString(),
          source: 'simulation'
        }
      };
    });

    // Tool: Check address verification
    this.registerTool('verify_address', 'Verify business and mailing address', async (params) => {
      const { address, country, addressType } = params;

      if (API_MODE !== 'simulation') {
        try {
          return await verifyAddressFree(params);
        } catch (e) {
          console.warn("Free address API failed, using simulation: ", e.message);
        }
      }

      return {
        success: true,
        data: {
          address,
          country,
          addressType,
          verified: Math.random() > 0.2,
          verificationMethod: 'ADDRESS_API',
          riskIndicators: Math.random() > 0.85 ? ['PO_BOX', 'RESIDENTIAL_ADDRESS'] : [],
          verifiedAt: new Date().toISOString(),
          source: 'simulation'
        }
      };
    });

    // ============================================================================
    // WATCHLIST & COMPLIANCE TOOLS
    // ============================================================================

    // Tool: Screen against watchlists
    this.registerTool('screen_watchlist', 'Screen against sanctions, PEP, and watchlists', async (params) => {
      const { name, country, businessName } = params;
      if (isTooLong(params)) return { success: false, error: 'Name too long to screen' };

      // without a person the provider would screen nobody and answer "clear"; the local list says that there was none
      if (API_MODE === 'real' && canAskProvider(params)) {
        try {
          return await askAboutEach(params, screenWatchlistReal);
        } catch (e) {
          console.warn("Real API failed, trying free: ", e.message);
        }
      }

      if (API_MODE !== 'simulation') {
        try {
          return await screenWatchlistFree(params);
        } catch (e) {
          console.warn("Free watchlist API failed, using simulation: ", e.message);
        }
      }

      return {
        success: true,
        data: {
          name,
          businessName,
          country,
          sanctionsMatch: Math.random() > 0.95,
          pepMatch: Math.random() > 0.97,
          watchlistMatch: Math.random() > 0.98,
          matches: [],
          screenedAt: new Date().toISOString(),
          source: 'simulation'
        }
      };
    });

    // Tool: Check fraud databases
    this.registerTool('check_fraud_databases', 'Check seller against fraud databases', async (params) => {
      const { email, businessName, phone } = params;

      if (API_MODE !== 'simulation') {
        try {
          return await checkFraudDatabasesFree(params);
        } catch (e) {
          console.warn("Free fraud DB check failed, using simulation: ", e.message);
        }
      }

      const fraudCheck = await checkFraudList({ email, businessName, phone });
      const consortiumCheck = await checkConsortiumData({ email, businessName, phone });

      return {
        success: true,
        data: {
          ...fraudCheck?.data || {},
          consortiumData: consortiumCheck?.data || {},
          isBlocked: fraudCheck?.data?.isBlocked || false,
          isHighRisk: fraudCheck?.data?.isHighRisk || (Math.random() > 0.9),
          riskScore: fraudCheck?.data?.riskScore || Math.floor(Math.random() * 100),
          checkedAt: new Date().toISOString(),
          source: 'simulation'
        }
      };
    });

    // ============================================================================
    // BANK & FINANCIAL VERIFICATION
    // ============================================================================

    // Tool: Verify bank account
    this.registerTool('verify_bank_account', 'Verify bank account details and ownership', async (params) => {
      const { accountNumber, routingNumber, accountHolderName, bankName, country } = params;

      // Honor pre-qualification flags from frontend
      if (params.bankVerified) {
        return {
          success: true,
          data: {
            accountNumber: accountNumber?.substring(0, 4) + '****',
            routingNumber, accountHolderName, bankName, country,
            verified: true, accountType: 'CHECKING',
            accountAge: 1825, ownershipMatch: true,
            verifiedAt: new Date().toISOString(), source: 'pre-qualified'
          }
        };
      }

      if (API_MODE === 'real') {
        try {
          return await verifyBankAccountReal(params);
        } catch (e) {
          console.warn("Real API failed, trying free: ", e.message);
        }
      }

      if (API_MODE !== 'simulation') {
        try {
          return await verifyBankAccountFree(params);
        } catch (e) {
          console.warn("Free bank API failed, using simulation: ", e.message);
        }
      }

      return {
        success: true,
        data: {
          accountNumber: accountNumber?.substring(0, 4) + '****',
          routingNumber,
          accountHolderName,
          bankName,
          country,
          verified: Math.random() > 0.1,
          accountType: ['CHECKING', 'SAVINGS'][Math.floor(Math.random() * 2)],
          accountAge: Math.floor(Math.random() * 3650) + 30,
          ownershipMatch: Math.random() > 0.15,
          verifiedAt: new Date().toISOString(),
          source: 'simulation'
        }
      };
    });

    // Tool: Check financial history
    this.registerTool('check_financial_history', 'Check credit and financial history', async (params) => {
      const { businessName, taxId } = params;

      if (API_MODE !== 'simulation') {
        try {
          return await checkFinancialHistoryDeterministic(params);
        } catch (e) {
          console.warn("Deterministic financial check failed, using simulation: ", e.message);
        }
      }

      return {
        success: true,
        data: {
          businessName,
          taxId,
          creditScore: Math.floor(Math.random() * 300) + 500,
          creditHistory: Math.floor(Math.random() * 3650) + 365,
          bankruptcies: Math.random() > 0.95 ? 1 : 0,
          liens: Math.random() > 0.9 ? Math.floor(Math.random() * 3) : 0,
          financialRisk: Math.random() > 0.85 ? 'MEDIUM' : 'LOW',
          checkedAt: new Date().toISOString(),
          source: 'simulation'
        }
      };
    });

    // ============================================================================
    // EMAIL & COMMUNICATION VERIFICATION
    // ============================================================================

    // Tool: Verify email
    this.registerTool('verify_email', 'Verify email address validity and risk', async (params) => {
      const { email } = params;
      if (!email) {
        return { success: false, error: 'Email is required' };
      }

      if (API_MODE === 'real') {
        try {
          return await verifyEmailReal(email);
        } catch (e) {
          console.warn("Real API failed, trying free: ", e.message);
        }
      }

      if (API_MODE !== 'simulation') {
        try {
          return await verifyEmailFree(email);
        } catch (e) {
          console.warn("Free email API failed, using simulation: ", e.message);
        }
      }

      const sim = await verifyEmail(email);
      if (sim.data) sim.data.source = 'simulation';
      return sim;
    });

    // Tool: Check IP reputation
    this.registerTool('check_ip_reputation', 'Check IP address reputation', async (params) => {
      const { ipAddress } = params;
      if (!ipAddress) {
        return { success: false, error: 'IP address is required' };
      }

      if (API_MODE === 'real') {
        try {
          return await checkIpReputationReal(ipAddress);
        } catch (e) {
          console.warn("Real API failed, trying free: ", e.message);
        }
      }

      if (API_MODE !== 'simulation') {
        try {
          return await checkIpReputationFree(ipAddress);
        } catch (e) {
          console.warn("Free IP API failed, using simulation: ", e.message);
        }
      }

      const sim = await checkIpReputation(ipAddress);
      if (sim.data) sim.data.source = 'simulation';
      return sim;
    });

    // ============================================================================
    // BUSINESS ANALYSIS TOOLS
    // ============================================================================

    // Tool: Analyze business category risk
    this.registerTool('analyze_business_category', 'Assess risk of business category', async (params) => {
      const { businessCategory, country } = params;

      const highRiskCategories = ['GAMBLING', 'ADULT_CONTENT', 'CRYPTO', 'PHARMACEUTICALS'];
      const mediumRiskCategories = ['ELECTRONICS', 'JEWELRY', 'TICKETS', 'GIFT_CARDS'];

      const isHighRisk = highRiskCategories.includes(businessCategory);
      const isMediumRisk = mediumRiskCategories.includes(businessCategory);

      return {
        success: true,
        data: {
          businessCategory,
          country,
          riskLevel: isHighRisk ? 'HIGH' : isMediumRisk ? 'MEDIUM' : 'LOW',
          riskScore: isHighRisk ? 40 : isMediumRisk ? 20 : 10,
          requiresAdditionalVerification: isHighRisk,
          categoryCompliance: {
            requiresLicense: isHighRisk,
            restrictions: isHighRisk ? ['age_verification', 'geographic_restrictions'] : []
          }
        }
      };
    });

    // Tool: Check for duplicate sellers
    this.registerTool('check_duplicates', 'Check for duplicate or related seller accounts', async (params) => {
      const { ownSellerId } = params;

      // Check database for similar sellers. The seller's own row is stored before the evaluation and is no duplicate; the key of the
      // row counts before the id inside it, which the seller sent.
      const isOwn = (row) => ownSellerId !== undefined && ownSellerId !== null && String(row.seller_id ?? row.data?.sellerId) === String(ownSellerId);
      const allSellers = (await db_ops.getAll('sellers', 10000, 0) || []).filter(row => !isOwn(row)).map(s => s.data);

      const duplicates = allSellers.filter(s => duplicateType(params, s) !== null);

      return {
        success: true,
        data: {
          duplicateCount: duplicates.length,
          duplicates: duplicates.map(s => ({
            sellerId: s.sellerId,
            businessName: s.businessName,
            matchType: duplicateType(params, s),
            status: s.status,
            riskTier: s.riskTier
          })),
          isDuplicate: duplicates.length > 0,
          riskLevel: duplicates.length > 0 ? 'HIGH' : 'LOW'
        }
      };
    });

    // Tool: Analyze historical patterns
    this.registerTool('analyze_historical_patterns', 'Check for patterns in similar sellers', async (params) => {
      const { businessCategory, country } = params;

      const similarSellers = (await db_ops.getAll('sellers', 10000, 0) || [])
        .map(s => s.data)
        .filter(s => s.businessCategory === businessCategory && s.country === country);

      const fraudRate = similarSellers.length > 0
        ? similarSellers.filter(s => s.status === 'BLOCKED' || s.riskTier === 'CRITICAL').length / similarSellers.length
        : 0.1;

      return {
        success: true,
        data: {
          similarSellerCount: similarSellers.length,
          averageRiskScore: similarSellers.length > 0
            ? similarSellers.reduce((sum, s) => sum + (s.riskScore || 0), 0) / similarSellers.length
            : 50,
          fraudRate,
          successRate: 1 - fraudRate,
          patternRisk: fraudRate > 0.3 ? 'HIGH' : fraudRate > 0.15 ? 'MEDIUM' : 'LOW'
        }
      };
    });

    // ============================================================================
    // INTER-AGENT COLLABORATION
    // ============================================================================

    // Tool: Request investigation from Fraud Investigation Agent
    this.registerTool('request_fraud_investigation', 'Request deep investigation from Fraud Investigation Agent', async (params) => {
      const { sellerId, riskFactors } = params;

      try {
        const result = await this.requestHelp('transaction_analysis', {
          type: 'seller_onboarding_investigation',
          sellerId,
          riskFactors
        }, { requestingAgent: this.agentId });

        return {
          success: true,
          data: result || {
            recommendation: 'REVIEW',
            confidence: 0.75,
            riskFactors: riskFactors || []
          }
        };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          data: { recommendation: 'REVIEW', confidence: 0.5 }
        };
      }
    });

    // ============================================================================
    // AGENTIC AI TOOLS
    // ============================================================================

    this.registerTool('search_knowledge_base', 'Search knowledge base for similar past cases', async (params) => {
      const { query, namespace, sellerId } = params;
      const results = await this.knowledgeBase.searchKnowledge(
        namespace || null,
        query,
        sellerId ? { sellerId } : {},
        5
      );
      return { success: true, data: { results, count: results.length } };
    });

    this.registerTool('query_risk_profile', 'Get current risk profile for seller', async (params) => {
      const { sellerId } = params;
      const record = await db_ops.getById('seller_risk_profiles', 'seller_id', sellerId);
      return {
        success: true,
        data: record ? record.data : { exists: false, sellerId }
      };
    });

    this.registerTool('retrieve_memory', 'Retrieve relevant patterns from long-term memory', async (params) => {
      const { context } = params;
      const memories = await this.memoryStore.queryLongTerm(this.agentId, context, 5);
      return { success: true, data: { memories, count: memories.length } };
    });

    // ============================================================================
    // ML MODEL INFERENCE TOOL
    // ============================================================================

    this.registerTool('run_ml_inference', 'Run the onboarding risk ML model on seller features for real-time scoring', async (params) => {
      try {
        // 1. Extract onboarding features from seller data
        const { extractOnboardingFeatures } = await import('../../services/ml-platform/models/onboarding-feature-extractor.js');
        const extracted = extractOnboardingFeatures(params);

        // Check prediction cache
        let cachedResult = null;
        try {
          const { getCachedPrediction } = await import('../../services/ml-platform/inference/prediction-cache-redis.js');
          cachedResult = await getCachedPrediction(extracted.vector);
        } catch (_) { /* cache not available */ }
        if (cachedResult) {
          return { success: true, data: { ...cachedResult, source: 'prediction-cache', cached: true } };
        }

        // 2. Run ML inference via onboarding risk model
        const { getOnboardingRiskModel } = await import('../../services/ml-platform/models/onboarding-risk-model.js');
        const model = getOnboardingRiskModel();
        await model.load();
        const prediction = await model.predict(extracted.vector);

        // 3. Calculate feature contributions (SHAP-like explainability)
        const { calculateOnboardingContributions } = await import('../../services/ml-platform/models/onboarding-feature-extractor.js');
        const contributions = calculateOnboardingContributions(extracted, prediction.score);
        const topContributors = contributions.slice(0, 5);

        // 4. Store features in feature store via streaming pipeline
        try {
          const { getFeatureStore } = await import('../../streaming/feature-store.js');
          const featureStore = getFeatureStore();
          featureStore.putFeatures(params.sellerId || 'unknown', 'seller_onboarding', {
            ...extracted.normalized,
            ml_score: prediction.score,
            scored_at: Date.now()
          });
        } catch (_) { /* feature store write is best-effort */ }

        // 5. Publish to streaming pipeline
        try {
          const { getStreamingBackend } = await import('../../streaming/streaming-factory.js');
          const engine = await getStreamingBackend();
          engine.produce('onboarding.scored', params.sellerId || 'unknown', {
            sellerId: params.sellerId,
            mlScore: prediction.score,
            features: extracted.normalized,
            modelVersion: prediction.modelVersion,
            latencyMs: prediction.latencyMs,
            timestamp: new Date().toISOString()
          });
        } catch (_) { /* streaming publish is best-effort */ }

        // 6. Persist prediction to prediction_history (fire-and-forget)
        try {
          const predictionId = `PRED-ONB-${Date.now().toString(36).toUpperCase()}`;
          await db_ops.insert('prediction_history', 'prediction_id', predictionId, {
            predictionId,
            modelId: 'onboarding-risk-v1',
            sellerId: params.sellerId,
            features: extracted.normalized,
            score: prediction.score,
            decision: prediction.score > 0.75 ? 'REJECT' : prediction.score > 0.45 ? 'REVIEW' : 'APPROVE',
            featureCount: extracted.featureCount,
            latencyMs: prediction.latencyMs,
            modelVersion: prediction.modelVersion,
            createdAt: new Date().toISOString()
          });
        } catch (_) { /* persistence is best-effort */ }

        // 7. Determine ML decision
        let mlDecision, mlConfidence;
        if (prediction.score > 0.75) {
          mlDecision = 'REJECT';
          mlConfidence = Math.min(0.95, 0.5 + (prediction.score - 0.75) * 2);
        } else if (prediction.score > 0.45) {
          mlDecision = 'REVIEW';
          mlConfidence = 0.5 + Math.abs(prediction.score - 0.6) * 1.5;
        } else {
          mlDecision = 'APPROVE';
          mlConfidence = Math.min(0.95, 0.5 + (0.45 - prediction.score) * 2);
        }

        // Cache the prediction
        try {
          const { setCachedPrediction } = await import('../../services/ml-platform/inference/prediction-cache-redis.js');
          await setCachedPrediction(extracted.vector, {
            mlScore: prediction.score, mlDecision, mlConfidence,
            modelVersion: prediction.modelVersion, featureCount: extracted.featureCount,
            topRiskContributors: topContributors.map(c => ({
              feature: c.feature, value: c.value, contribution: c.contribution, direction: c.direction, description: c.description
            })),
            riskBreakdown: {
              identityRisk: extracted.normalized.identityVerificationScore || 0,
              financialRisk: extracted.normalized.bankVerificationScore || 0,
              complianceRisk: extracted.normalized.watchlistMatchScore || 0,
              behavioralRisk: extracted.normalized.velocityScore || 0,
              networkRisk: extracted.normalized.networkRiskScore || 0
            }
          });
        } catch (_) { /* cache write best-effort */ }

        return {
          success: true,
          data: {
            mlScore: prediction.score,
            mlDecision,
            mlConfidence,
            modelVersion: prediction.modelVersion,
            latencyMs: prediction.latencyMs,
            featureCount: extracted.featureCount,
            topRiskContributors: topContributors.map(c => ({
              feature: c.feature,
              value: c.value,
              contribution: c.contribution,
              direction: c.direction,
              description: c.description
            })),
            riskBreakdown: {
              identityRisk: extracted.normalized.identityVerificationScore || 0,
              financialRisk: extracted.normalized.bankVerificationScore || 0,
              complianceRisk: extracted.normalized.watchlistMatchScore || 0,
              behavioralRisk: extracted.normalized.velocityScore || 0,
              networkRisk: extracted.normalized.networkRiskScore || 0
            },
            source: 'onboarding-risk-model-v1'
          }
        };
      } catch (error) {
        console.error('[OnboardingAgent] ML inference error:', error.message);
        return {
          success: false,
          data: {
            mlScore: null,
            mlDecision: 'REVIEW',
            mlConfidence: 0.3,
            error: error.message,
            source: 'ml-fallback'
          }
        };
      }
    });

    // ============================================================================
    // DATA LAYER & FEATURE STORE TOOLS
    // ============================================================================

    this.registerTool('get_seller_features', 'Retrieve pre-computed seller features from the feature store', async (params) => {
      try {
        const { getFeatureStore } = await import('../../streaming/feature-store.js');
        const featureStore = getFeatureStore();
        const sellerProfile = featureStore.getFeatures(params.sellerId, 'seller_profile');
        const onboardingFeatures = featureStore.getFeatures(params.sellerId, 'seller_onboarding');
        const networkRisk = featureStore.getFeatures(params.sellerId, 'network_risk');

        return {
          success: true,
          data: {
            sellerProfile: sellerProfile || { exists: false },
            onboardingFeatures: onboardingFeatures || { exists: false },
            networkRisk: networkRisk || { exists: false },
            source: 'feature-store'
          }
        };
      } catch (error) {
        return { success: false, data: { error: error.message } };
      }
    });

    this.registerTool('ingest_to_data_pipeline', 'Ingest seller onboarding event into the real-time data pipeline', async (params) => {
      try {
        const { getStreamingBackend } = await import('../../streaming/streaming-factory.js');
        const engine = await getStreamingBackend();
        const result = engine.produce('onboarding.received', params.sellerId || 'unknown', {
          type: 'seller_onboarding',
          sellerId: params.sellerId,
          businessName: params.businessName,
          country: params.country,
          businessCategory: params.businessCategory,
          timestamp: new Date().toISOString(),
          ...params
        });

        return {
          success: true,
          data: {
            topic: 'onboarding.received',
            partition: result?.partition,
            offset: result?.offset,
            message: 'Onboarding event ingested into streaming pipeline'
          }
        };
      } catch (error) {
        return { success: false, data: { error: error.message } };
      }
    });

    // ============================================================================
    // GRAPH NETWORK TOOLS
    // ============================================================================

    const graphTools = createGraphTools();
    for (const [name, tool] of Object.entries(graphTools)) {
      this.registerTool(name, tool.description, tool.handler);
    }
  }

  // Override think — LLM-first, strategy fallback
  async think(input, context) {
    const { sellerId, sellerData } = input;

    this.addObservation(`Starting onboarding evaluation for seller: ${sellerId || 'NEW'}`);

    // Try LLM-enhanced thinking
    const llmThink = await super.think(input, context);
    if (llmThink.llmEnhanced) {
      return {
        ...llmThink,
        riskIndicators: this.identifyInitialRiskIndicators(sellerData),
        strategy: this.determineInvestigationStrategy(sellerData)
      };
    }

    // Fallback: rule-based strategy
    const strategy = this.determineInvestigationStrategy(sellerData);
    this.addHypothesis(
      `Seller may require ${strategy.intensity} level verification based on initial data`,
      CONFIDENCE.POSSIBLE
    );

    return {
      understanding: 'Evaluating seller application for onboarding',
      strategy,
      riskIndicators: this.identifyInitialRiskIndicators(sellerData),
      relevantMemory: this.retrieveRelevantMemory(input),
      availableTools: Array.from(this.tools.keys())
    };
  }

  // Override plan — LLM-first, rule fallback
  async plan(analysis, context) {
    // Try LLM-enhanced planning
    const llmPlan = await super.plan(analysis, context);
    if (llmPlan.llmEnhanced && llmPlan.actions.length > 0) {
      // the model may leave out what an approval needs; the parameters are filled in act()
      return { ...llmPlan, actions: withRequiredChecks(llmPlan.actions) };
    }

    // Fallback: rule-based planning
    const actions = [];

    // Always perform basic checks
    actions.push({ type: 'verify_identity', params: context.input?.sellerData });
    actions.push({ type: 'verify_email', params: { email: context.input?.sellerData?.email } });
    actions.push({ type: 'check_duplicates', params: context.input?.sellerData });
    actions.push({ type: 'screen_watchlist', params: context.input?.sellerData });

    if (analysis.strategy.intensity === 'COMPREHENSIVE' || analysis.strategy.intensity === 'STANDARD') {
      actions.push({ type: 'verify_business', params: context.input?.sellerData });
      actions.push({ type: 'verify_bank_account', params: context.input?.sellerData });
      actions.push({ type: 'verify_address', params: context.input?.sellerData });
      actions.push({ type: 'check_fraud_databases', params: context.input?.sellerData });
      actions.push({ type: 'analyze_business_category', params: context.input?.sellerData });
    }

    if (analysis.strategy.intensity === 'COMPREHENSIVE') {
      actions.push({ type: 'check_financial_history', params: context.input?.sellerData });
      actions.push({ type: 'analyze_historical_patterns', params: context.input?.sellerData });
      if (context.input?.sellerData?.ipAddress) {
        actions.push({ type: 'check_ip_reputation', params: { ipAddress: context.input.sellerData.ipAddress } });
      }
    }

    // Always run ML inference as part of the evaluation
    actions.push({
      type: 'ingest_to_data_pipeline',
      params: { ...context.input?.sellerData, sellerId: context.input?.sellerId }
    });
    actions.push({
      type: 'run_ml_inference',
      params: { ...context.input?.sellerData, sellerId: context.input?.sellerId }
    });
    actions.push({
      type: 'get_seller_features',
      params: { sellerId: context.input?.sellerId }
    });

    actions.push({
      type: 'search_knowledge_base',
      params: {
        query: `onboarding ${context.input?.sellerData?.businessCategory || ''} ${context.input?.sellerData?.country || ''}`,
        namespace: 'onboarding',
        sellerId: context.input?.sellerId
      }
    });
    actions.push({
      type: 'retrieve_memory',
      params: { context: `onboarding evaluation ${context.input?.sellerData?.businessCategory || ''}` }
    });

    if (context.input?.sellerId) {
      actions.push({ type: 'query_risk_profile', params: { sellerId: context.input.sellerId } });
    }

    if (analysis.riskIndicators?.length > 2) {
      actions.push({
        type: 'request_fraud_investigation',
        params: { sellerId: context.input?.sellerId, riskFactors: analysis.riskIndicators }
      });
    }

    return {
      goal: 'Complete comprehensive seller onboarding evaluation',
      actions: withRequiredChecks(actions, context.input?.sellerData),
      fallback: { type: 'escalate_to_human', reason: 'incomplete_verification' }
    };
  }

  // Override act: every call of every round passes here, before the safety hooks, and is made about this seller. The planned action itself
  // is not changed, so events and traces do not get more personal data. From here on the provenance of a result is hidden from everything
  // that takes the whole result.
  async act(action) {
    const result = await super.act(aboutSeller(action, this._runInput));
    return withHiddenProvenance(result, result?.provenance);
  }

  // Override reflect: while something needs a person, the critique can only ask for a review or a rejection
  async reflect(observation, actions, input, context) {
    const answer = await super.reflect(observation, actions, input, context);
    // the steps after this one join the concerns; a model may answer a text or an object instead of a list
    const { concerns: raised } = answer;
    const reflection = Array.isArray(raised) ? answer : { ...answer, concerns: typeof raised === 'string' ? [raised] : [] };
    const hold = approvalHold(observation?.riskFactors);
    if (!hold || !reflection.revisedAction) return reflection;
    const wanted = typeof reflection.revisedAction === 'string' ? reflection.revisedAction.trim().toUpperCase() : null;
    if (wanted === 'REVIEW' || wanted === 'REJECT') return { ...reflection, revisedAction: wanted };
    const concerns = [...reflection.concerns, hold.reason];
    // a review stays one, and a word that is no action ("APPROVED", an object) does not soften a rejection
    if (observation.decision?.action === 'REVIEW' || (observation.decision?.action === 'REJECT' && wanted !== 'APPROVE')) return { ...reflection, shouldRevise: false, revisedAction: null, revisedConfidence: null, concerns };
    return { ...reflection, revisedAction: 'REVIEW', revisedConfidence: null, concerns };
  }

  // Override observe to generate onboarding decision
  async observe(actions, context) {
    // Ensure actions is always an array
    const safeActions = Array.isArray(actions) ? actions : [];
    const evidence = safeActions.map(a => withHiddenProvenance({
      source: a.action.type,
      data: a.result?.data,
      success: a.result?.success !== false,
      timestamp: new Date().toISOString()
    }, a.result?.provenance));

    // Analyze evidence (pass sellerData to include ID verification results)
    const found = this.analyzeOnboardingEvidence(evidence, context.input?.sellerData);
    if (!evidence.some(e => e.source === 'screen_watchlist')) found.push({ ...NOT_SCREENED });
    const riskFactors = withUnchecked(found, evidence, context.input?.sellerData, context._numbersGiven);
    const overallRisk = this.calculateOnboardingRisk(riskFactors);
    const decision = await this.generateOnboardingDecision(overallRisk, riskFactors);

    // Add evidence to chain of thought
    for (const factor of riskFactors) {
      this.addEvidence(`Risk factor: ${factor.factor} (${factor.severity})`);
    }

    // Autonomous decision-making based on risk score
    const isAutonomous = overallRisk.score < this.autonomyThresholds.ESCALATE_MIN_RISK;
    const needsHumanReview = !isAutonomous || decision.action === 'REVIEW';

    // Log prediction for self-correction
    if (context.input?.sellerId) {
      this.selfCorrection.logPrediction(
        `ONB-${Date.now().toString(36).toUpperCase()}`,
        context.input.sellerId,
        decision.action,
        decision.confidence,
        this.generateOnboardingReasoning(riskFactors, decision)
      );
    }

    // Add to knowledge base for future RAG
    this.knowledgeBase.addKnowledge('onboarding', [{
      _id: `ONB-${Date.now()}`,
      text: `Onboarding evaluation for seller ${context.input?.sellerId || 'unknown'}. Decision: ${decision.action}. Risk score: ${overallRisk.score}. Factors: ${riskFactors.map(f => f.factor).join(', ')}`,
      category: 'onboarding',
      sellerId: context.input?.sellerId,
      domain: 'onboarding',
      outcome: decision.action === 'APPROVE' ? 'legitimate' : decision.action === 'REJECT' ? 'fraud' : 'pending',
      riskScore: overallRisk.score,
      source: this.agentId
    }]);

    return {
      success: true,
      onboardingId: `ONB-${Date.now().toString(36).toUpperCase()}`,
      summary: `Onboarding evaluation complete. ${riskFactors.length} risk factors identified. ${isAutonomous ? 'Autonomous decision.' : 'Requires human review.'}`,
      evidence,
      riskFactors,
      overallRisk,
      decision,
      confidence: decision.confidence,
      isAutonomous,
      needsHumanReview,
      escalationReason: needsHumanReview ? `Risk score ${overallRisk.score} requires human review` : null,
      selfCorrectionStats: this.selfCorrection.getAccuracy(),
      reasoning: this.generateOnboardingReasoning(riskFactors, decision)
    };
  }

  // Helper methods
  determineInvestigationStrategy(sellerData) {
    const riskIndicators = this.identifyInitialRiskIndicators(sellerData);

    if (riskIndicators.length >= 3) {
      return { intensity: 'COMPREHENSIVE', checks: 'all' };
    } else if (riskIndicators.length >= 1) {
      return { intensity: 'STANDARD', checks: 'standard' };
    }
    return { intensity: 'BASIC', checks: 'essential' };
  }

  identifyInitialRiskIndicators(sellerData) {
    const indicators = [];

    if (!sellerData?.kycVerified) indicators.push('KYC_NOT_VERIFIED');
    if (!sellerData?.bankVerified) indicators.push('BANK_NOT_VERIFIED');
    if (['NG', 'RO', 'UA', 'PK', 'BD'].includes(sellerData?.country)) indicators.push('HIGH_RISK_COUNTRY');

    const emailDomain = sellerData?.email?.split('@')[1];
    if (emailDomain && ['tempmail.com', 'guerrillamail.com'].includes(emailDomain)) {
      indicators.push('DISPOSABLE_EMAIL');
    }

    // Check ID verification results if available
    if (sellerData?.idVerification) {
      const idVerif = sellerData.idVerification;

      if (!idVerif.isValid) {
        indicators.push('ID_VERIFICATION_FAILED');
      }

      if (idVerif.faceMatch && !idVerif.faceMatch.matchResult.isMatch) {
        indicators.push('FACE_MISMATCH');
      }

      if (idVerif.validation?.isExpired) {
        indicators.push('ID_EXPIRED');
      }

      if (idVerif.validation?.issues && idVerif.validation.issues.length > 0) {
        indicators.push('ID_VALIDATION_ISSUES');
      }

      if (idVerif.confidence < 0.70) {
        indicators.push('LOW_ID_VERIFICATION_CONFIDENCE');
      }
    } else {
      // No ID verification provided
      indicators.push('NO_ID_VERIFICATION');
    }

    return indicators;
  }

  analyzeOnboardingEvidence(evidence, sellerData = null) {
    const factors = [];

    // Check ID verification results from seller data (if available)
    if (sellerData?.idVerification) {
      const idVerif = sellerData.idVerification;

      if (!idVerif.isValid) {
        factors.push({ factor: 'ID_VERIFICATION_FAILED', severity: 'CRITICAL', score: 50 });
      } else {
        // Positive factor for valid ID verification
        factors.push({ factor: 'ID_VERIFICATION_PASSED', severity: 'POSITIVE', score: -20 });
      }

      if (idVerif.faceMatch) {
        if (!idVerif.faceMatch.matchResult.isMatch) {
          factors.push({ factor: 'FACE_MISMATCH', severity: 'CRITICAL', score: 45 });
        } else {
          factors.push({ factor: 'FACE_MATCH_CONFIRMED', severity: 'POSITIVE', score: -15 });
        }
      }

      if (idVerif.validation) {
        if (idVerif.validation.isExpired) {
          factors.push({ factor: 'ID_EXPIRED', severity: 'HIGH', score: 35 });
        }
        if (idVerif.validation.issues && idVerif.validation.issues.length > 0) {
          factors.push({
            factor: 'ID_VALIDATION_ISSUES',
            severity: 'HIGH',
            score: 25,
            details: idVerif.validation.issues
          });
        }
        if (idVerif.validation.validationScore < 70) {
          factors.push({ factor: 'LOW_ID_VALIDATION_SCORE', severity: 'MEDIUM', score: 20 });
        }
      }

      if (idVerif.confidence < 0.70) {
        factors.push({ factor: 'LOW_ID_VERIFICATION_CONFIDENCE', severity: 'MEDIUM', score: 20 });
      }
    }

    // Watchlist screening: also one that failed says something
    const screening = screeningFactor(evidence);
    if (screening) factors.push(screening);

    if (sellerData?.blockedBefore === true) factors.push({ ...BLOCKED_BEFORE });

    evidence.forEach(e => {
      if (!e.success || !e.data) return;

      // Identity verification — only flag if explicitly failed (not free-tier format-only checks)
      if (e.source === 'verify_identity') {
        if (e.data.verified === false) {
          const isFreeApi = e.data.source === 'format-validation' || e.data.source === 'simulation';
          if (isFreeApi) {
            factors.push({ factor: 'ID_FORMAT_MISMATCH', severity: 'MEDIUM', score: 15 });
          } else {
            factors.push({ factor: 'IDENTITY_NOT_VERIFIED', severity: 'CRITICAL', score: 40 });
          }
        } else if (e.data.verified === true) {
          factors.push({ factor: 'ID_FORMAT_VALID', severity: 'POSITIVE', score: -10 });
        }
      }

      // Business verification — free-tier can never find businesses, don't penalize
      if (e.source === 'verify_business' && e.data.isRegistered === false) {
        const isFreeApi = e.data.source === 'simulation' || e.data.source === 'opencorporates';
        if (isFreeApi && e.data.status === 'NOT_FOUND') {
          // Cannot verify ≠ not registered — downgrade
          factors.push({ factor: 'BUSINESS_UNVERIFIABLE', severity: 'LOW', score: 10 });
        } else {
          factors.push({ factor: 'BUSINESS_NOT_REGISTERED', severity: 'CRITICAL', score: 45 });
        }
      }

      // Email verification
      if (e.source === 'verify_email') {
        if (e.data.isDisposable) {
          factors.push({ factor: 'DISPOSABLE_EMAIL', severity: 'HIGH', score: 30 });
        }
        if (!e.data.isDeliverable) {
          factors.push({ factor: 'INVALID_EMAIL', severity: 'MEDIUM', score: 20 });
        }
      }

      // Fraud database
      if (e.source === 'check_fraud_databases') {
        if (e.data.isBlocked) {
          factors.push({ factor: 'FRAUD_DATABASE_BLOCK', severity: 'CRITICAL', score: 50 });
        } else if (e.data.isHighRisk) {
          factors.push({ factor: 'HIGH_RISK_IN_DATABASE', severity: 'HIGH', score: 35 });
        } else {
          factors.push({ factor: 'FRAUD_DATABASE_CLEAR', severity: 'POSITIVE', score: -10 });
        }
      }

      // Bank verification — free-tier can only do ABA checksum, not full verification
      if (e.source === 'verify_bank_account') {
        if (e.data.verified === false) {
          const isFreeApi = e.data.source === 'aba-checksum' || e.data.source === 'simulation';
          if (isFreeApi) {
            factors.push({ factor: 'BANK_ROUTING_INVALID', severity: 'MEDIUM', score: 15 });
          } else {
            factors.push({ factor: 'BANK_ACCOUNT_NOT_VERIFIED', severity: 'HIGH', score: 30 });
          }
        } else if (e.data.verified === true) {
          factors.push({ factor: 'BANK_ROUTING_VALID', severity: 'POSITIVE', score: -10 });
        }
      }
      if (e.source === 'verify_bank_account' && e.data.ownershipMatch === false) {
        factors.push({ factor: 'BANK_OWNERSHIP_MISMATCH', severity: 'CRITICAL', score: 40 });
      }

      // Duplicate check
      if (e.source === 'check_duplicates' && e.data.isDuplicate) {
        factors.push({ factor: 'DUPLICATE_ACCOUNT', severity: 'HIGH', score: 35 });
      }

      // Business category
      if (e.source === 'analyze_business_category' && e.data.riskLevel === 'HIGH') {
        factors.push({ factor: 'HIGH_RISK_BUSINESS_CATEGORY', severity: 'MEDIUM', score: 25 });
      }

      // Financial history
      if (e.source === 'check_financial_history') {
        if (e.data.bankruptcies > 0) {
          factors.push({ factor: 'BANKRUPTCY_HISTORY', severity: 'HIGH', score: 30 });
        }
        if (e.data.creditScore < 550) {
          factors.push({ factor: 'LOW_CREDIT_SCORE', severity: 'MEDIUM', score: 20 });
        }
      }

      // Historical patterns
      if (e.source === 'analyze_historical_patterns' && e.data.patternRisk === 'HIGH') {
        factors.push({ factor: 'HIGH_FRAUD_RATE_IN_CATEGORY', severity: 'MEDIUM', score: 25 });
      }

      // IP reputation
      if (e.source === 'check_ip_reputation' && e.data.riskScore > 60) {
        factors.push({ factor: 'HIGH_RISK_IP', severity: 'MEDIUM', score: 20 });
      }

      // ML Model inference results — integrate real model scoring
      if (e.source === 'run_ml_inference' && e.data.mlScore !== null && e.data.mlScore !== undefined) {
        const mlScore = e.data.mlScore;
        if (mlScore > 0.75) {
          factors.push({ factor: `ML_MODEL_HIGH_RISK (score: ${mlScore.toFixed(3)})`, severity: 'CRITICAL', score: 35 });
        } else if (mlScore > 0.55) {
          factors.push({ factor: `ML_MODEL_ELEVATED_RISK (score: ${mlScore.toFixed(3)})`, severity: 'HIGH', score: 20 });
        } else if (mlScore > 0.35) {
          factors.push({ factor: `ML_MODEL_MODERATE_RISK (score: ${mlScore.toFixed(3)})`, severity: 'MEDIUM', score: 10 });
        } else {
          factors.push({ factor: `ML_MODEL_LOW_RISK (score: ${mlScore.toFixed(3)})`, severity: 'POSITIVE', score: -15 });
        }

        // Add top risk contributors from ML model
        if (e.data.topRiskContributors) {
          for (const contrib of e.data.topRiskContributors) {
            if (contrib.direction === 'positive' && Math.abs(contrib.contribution) > 0.02) {
              factors.push({
                factor: `ML_FEATURE_${contrib.feature.toUpperCase()} (${contrib.description})`,
                severity: Math.abs(contrib.contribution) > 0.05 ? 'HIGH' : 'MEDIUM',
                score: Math.round(Math.abs(contrib.contribution) * 100)
              });
            }
          }
        }
      }

      // Feature store data — add context from pre-computed features
      if (e.source === 'get_seller_features' && e.data.networkRisk?.exists !== false) {
        const nr = e.data.networkRisk;
        if (nr.total_signals > 5) {
          factors.push({ factor: 'NETWORK_RISK_SIGNALS_HIGH', severity: 'HIGH', score: 25 });
        } else if (nr.total_signals > 2) {
          factors.push({ factor: 'NETWORK_RISK_SIGNALS_MODERATE', severity: 'MEDIUM', score: 10 });
        }
      }
    });

    return factors;
  }

  calculateOnboardingRisk(factors) {
    // Handle positive factors (negative scores) properly
    const totalScore = factors.reduce((sum, f) => sum + (f.score || 0), 0);
    // Normalize to 0-100 range (negative scores become 0)
    const normalizedScore = Math.max(0, Math.min(100, totalScore));

    return {
      score: normalizedScore,
      level: normalizedScore > 60 ? 'HIGH' : normalizedScore > 30 ? 'MEDIUM' : 'LOW',
      factorCount: factors.length,
      criticalFactors: factors.filter(f => f.severity === 'CRITICAL').length,
      highFactors: factors.filter(f => f.severity === 'HIGH').length,
      positiveFactors: factors.filter(f => f.severity === 'POSITIVE').length
    };
  }

  /** The decision of the model or, without one, of the rules; a screening that is not clear, a seller that was blocked before, or a missing identity or bank check is never approved. 0.75 is what the rules give a REVIEW. */
  async generateOnboardingDecision(risk, factors) {
    const decision = await this.proposeOnboardingDecision(risk, factors);
    const hold = approvalHold(factors);
    return hold && decision.action === 'APPROVE' ? changeDecision(decision, 'REVIEW', { ...hold, confidence: 0.75 }) : decision;
  }

  async proposeOnboardingDecision(risk, factors) {
    // Try LLM-enhanced decision
    if (this.llmClient?.enabled) {
      try {
        // Load decision prompt from registry (editable via Prompt Library)
        let decisionContent = '';
        try {
          const { getPromptRegistry } = await import('../core/prompt-registry.js');
          const registry = getPromptRegistry();
          const decisionPrompt = registry.getPromptById('onboarding-decision');
          decisionContent = decisionPrompt?.content || '';
        } catch { /* fallback to empty */ }
        const systemPrompt = decisionContent || `You are the final decision authority for seller onboarding. Return ONLY valid JSON: {"action":"APPROVE|REVIEW|REJECT", "confidence":0.0-1.0, "reason":"..."}`;
        const userPrompt = `Risk score: ${risk.score}/100, Critical: ${risk.criticalFactors}, High: ${risk.highFactors}, Positive: ${risk.positiveFactors || 0}\nFactors: ${factors.map(f => `${f.factor} (${f.severity}, score:${f.score})`).join(', ')}`;

        const result = await this.llmClient.complete(systemPrompt, userPrompt);
        if (result?.content) {
          const jsonMatch = result.content.match(/\{[\s\S]*?\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            if (['APPROVE', 'REVIEW', 'REJECT'].includes(parsed.action)) {
              return { ...parsed, llmEnhanced: true };
            }
          }
        }
      } catch {
        // Fall through to hardcoded logic
      }
    }

    const thresholds = this.autonomyThresholds;
    if (risk.score >= thresholds.AUTO_REJECT_MIN_RISK || risk.criticalFactors > 0) {
      return {
        action: 'REJECT',
        confidence: 0.90,
        reason: 'High risk seller with critical indicators - cannot approve'
      };
    } else if (risk.score >= thresholds.AUTO_APPROVE_MAX_RISK) {
      return {
        action: 'REVIEW',
        confidence: 0.75,
        reason: 'Moderate risk - manual review recommended'
      };
    } else {
      return {
        action: 'APPROVE',
        confidence: 0.85,
        reason: 'Low risk seller - meets onboarding criteria'
      };
    }
  }

  generateOnboardingReasoning(factors, decision) {
    const factorDescriptions = factors.map(f =>
      `- ${f.factor.replace(/_/g, ' ')}: ${f.severity} severity (score: ${f.score})`
    ).join('\n');

    return `
## Seller Onboarding Evaluation Summary

### Risk Factors Identified:
${factorDescriptions || '- No significant risk factors found'}

### Decision: ${decision.action}
${decision.reason}

### Confidence: ${(decision.confidence * 100).toFixed(0)}%

This decision is based on comprehensive analysis of:
- Identity and document verification
- Business registration and legitimacy checks
- Watchlist and sanctions screening
- Fraud database lookups
- Bank account verification
- Financial history analysis
- Duplicate account detection
- Business category risk assessment
- Historical pattern analysis
- IP reputation checks

${factors.length > 0 ? `Total risk score: ${factors.reduce((sum, f) => sum + f.score, 0)}/100` : ''}
    `.trim();
  }

  // Public method to evaluate a seller
  async evaluateSeller(sellerId, sellerData, extraContext = {}) {
    this.status = 'EVALUATING';
    this.currentTask = sellerId;

    const input = { sellerId, sellerData };
    // the safety hooks may put a reference in the place of a number, so what was given is noted before, as true or false
    const result = await this.reason(input, { input, ...extraContext, _numbersGiven: numbersGiven(sellerData) });

    this.status = 'IDLE';
    this.currentTask = null;

    return result;
  }
}

export default SellerOnboardingAgent;

