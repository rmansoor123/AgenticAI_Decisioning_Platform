import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { safetyCorsDelegate } from './safety-cors.js';
import { logPathOf } from './request-log.js';

// Prevent crashes from unhandled promise rejections in background agents
process.on('unhandledRejection', (reason, _promise) => {
  console.error('[UNHANDLED REJECTION]', reason?.message || reason);
});
process.on('uncaughtException', (error) => {
  console.error('[UNCAUGHT EXCEPTION]', error?.message || error);
  // Only exit for truly fatal errors, not agent/tool failures
  if (error?.code === 'ERR_SOCKET_CLOSED' || error?.message?.includes('EADDRINUSE')) {
    process.exit(1);
  }
});

const EVAL_SERVICE_URL = process.env.EVAL_SERVICE_URL || 'http://localhost:8000';
import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { initializeDb, getDbOps } from '../shared/common/database-factory.js';
import { isSeeded as _isSeededSqlite } from '../shared/common/database.js';
import { initializeMLModels } from '../services/ml-platform/models/model-loader.js';
import generators from '../shared/synthetic-data/generators.js';
const { generateTransaction, generateMetricsSnapshot, generateSeller, generateListing, generatePayout, generateATOEvent, generateShipment, generateMLModel, generateRule, generateExperiment, generateDataset, generateCheckpointRules, generateAccountSetup, generateItemSetup, generatePricingRecord, generateProfileUpdate, generateOutboundShipment, generateReturn } = generators;

// Seed database with initial data (only if not already seeded)
async function seedDatabase() {
  // Check if database already has data
  if (await isSeeded()) {
    console.log('Database already contains data, skipping seed...');
    console.log(`  Sellers: ${await db_ops.count('sellers')}`);
    console.log(`  Transactions: ${await db_ops.count('transactions')}`);
    console.log(`  Listings: ${await db_ops.count('listings')}`);
    console.log(`  ML Models: ${await db_ops.count('ml_models')}`);
    console.log(`  Rules: ${await db_ops.count('rules')}`);
    console.log(`  Experiments: ${await db_ops.count('experiments')}`);

    // Ensure knowledge base is populated even on restart
    const { getKnowledgeBase } = await import('../agents/core/knowledge-base.js');
    const kb = getKnowledgeBase();
    if (kb.getStats().totalEntries === 0) {
      const allTx = (await db_ops.getAll('transactions', 100, 0)).map(t => t.data);
      kb.addKnowledge('transactions', allTx.slice(0, 50).map(tx => ({
        _id: tx.transactionId,
        text: `Transaction ${tx.transactionId}: amount $${tx.amount}, merchant ${tx.merchant || 'Unknown'}, risk score ${tx.riskScore || 0}. Decision: ${tx.decision || 'APPROVED'}`,
        category: 'transaction',
        sellerId: tx.sellerId,
        domain: 'transaction',
        outcome: tx.decision === 'BLOCKED' ? 'fraud' : 'legitimate',
        riskScore: tx.riskScore || 0,
        source: 'seed-data'
      })), { trust: 'INTERNAL' });
      const allOnboarding = (await db_ops.getAll('sellers', 100, 0)).map(s => s.data);
      kb.addKnowledge('onboarding', allOnboarding.slice(0, 50).map(s => ({
        _id: s.sellerId,
        text: `Seller ${s.businessName}: category ${s.businessCategory || 'Unknown'}, country ${s.country || 'US'}, status ${s.status || 'ACTIVE'}, risk ${s.riskTier || 'LOW'}`,
        category: 'onboarding',
        sellerId: s.sellerId,
        domain: 'onboarding',
        outcome: s.status === 'BLOCKED' ? 'fraud' : 'legitimate',
        riskScore: s.riskScore || 0,
        source: 'seed-data'
      })), { trust: 'INTERNAL' });
      console.log(`  Knowledge Base: ${kb.getStats().totalEntries} entries (re-seeded)`);
    }

    return;
  }

  console.log('Seeding database with synthetic data...');

  // Seed sellers
  for (let i = 0; i < 100; i++) {
    const seller = generateSeller();
    await db_ops.insert('sellers', 'seller_id', seller.sellerId, seller);
  }

  // Seed transactions
  const sellers = await db_ops.getAll('sellers', 100, 0);
  for (const s of sellers) {
    for (let i = 0; i < 10; i++) {
      const tx = generateTransaction(s.data.sellerId);
      await db_ops.insert('transactions', 'transaction_id', tx.transactionId, tx);
    }
  }

  // Seed other entities
  for (const s of sellers.slice(0, 50)) {
    for (let i = 0; i < 5; i++) {
      const listing = generateListing(s.data.sellerId);
      await db_ops.insert('listings', 'listing_id', listing.listingId, listing);
    }
    for (let i = 0; i < 2; i++) {
      const payout = generatePayout(s.data.sellerId);
      await db_ops.insert('payouts', 'payout_id', payout.payoutId, payout);
    }
    const ato = generateATOEvent(s.data.sellerId);
    await db_ops.insert('ato_events', 'event_id', ato.eventId, ato);
    for (let i = 0; i < 3; i++) {
      const shipment = generateShipment(s.data.sellerId);
      await db_ops.insert('shipments', 'shipment_id', shipment.shipmentId, shipment);
    }
  }

  // Seed new business services
  for (const s of sellers.slice(0, 50)) {
    const sid = s.data.sellerId;
    const setup = generateAccountSetup(sid);
    await db_ops.insert('account_setups', 'setup_id', setup.setupId, setup);
    const item = generateItemSetup(sid);
    await db_ops.insert('item_setups', 'item_id', item.itemId, item);
    const pricing = generatePricingRecord(sid);
    await db_ops.insert('pricing_records', 'pricing_id', pricing.pricingId, pricing);
    for (let i = 0; i < 2; i++) {
      const update = generateProfileUpdate(sid);
      await db_ops.insert('profile_updates', 'update_id', update.updateId, update);
    }
    const shipment = generateOutboundShipment(sid);
    await db_ops.insert('shipments', 'shipment_id', shipment.shipmentId, shipment);
    const ret = generateReturn(sid);
    await db_ops.insert('returns', 'return_id', ret.returnId, ret);
  }

  // Seed ML models
  for (let i = 0; i < 15; i++) {
    const model = generateMLModel();
    await db_ops.insert('ml_models', 'model_id', model.modelId, model);
  }

  // Seed rules
  for (let i = 0; i < 50; i++) {
    const rule = generateRule();
    await db_ops.insert('rules', 'rule_id', rule.ruleId, rule);
  }

  // Seed checkpoint-specific rules
  const checkpointRules = generateCheckpointRules();
  for (const rule of checkpointRules) {
    await db_ops.insert('rules', 'rule_id', rule.ruleId, rule);
  }
  console.log(`  Checkpoint Rules: ${checkpointRules.length}`);

  // Seed experiments
  for (let i = 0; i < 12; i++) {
    const exp = generateExperiment();
    await db_ops.insert('experiments', 'experiment_id', exp.experimentId, exp);
  }

  // Seed datasets
  for (let i = 0; i < 25; i++) {
    const dataset = generateDataset();
    await db_ops.insert('datasets', 'dataset_id', dataset.datasetId, dataset);
  }

  console.log('Database seeded successfully!');
  console.log(`  Sellers: ${await db_ops.count('sellers')}`);
  console.log(`  Transactions: ${await db_ops.count('transactions')}`);
  console.log(`  Listings: ${await db_ops.count('listings')}`);
  console.log(`  ML Models: ${await db_ops.count('ml_models')}`);
  console.log(`  Rules: ${await db_ops.count('rules')}`);
  console.log(`  Experiments: ${await db_ops.count('experiments')}`);
  console.log(`  Account Setups: ${await db_ops.count('account_setups')}`);
  console.log(`  Item Setups: ${await db_ops.count('item_setups')}`);
  console.log(`  Pricing Records: ${await db_ops.count('pricing_records')}`);
  console.log(`  Profile Updates: ${await db_ops.count('profile_updates')}`);
  console.log(`  Shipments (combined): ${await db_ops.count('shipments')}`);
  console.log(`  Returns: ${await db_ops.count('returns')}`);

  // Seed risk profiles for existing sellers
  const { emitRiskEvent } = await import('../services/risk-profile/emit-event.js');
  const allSellersForRisk = (await db_ops.getAll('sellers', 100, 0)).map(s => s.data);

  allSellersForRisk.forEach(seller => {
    const baseScore = seller.riskScore || Math.floor(Math.random() * 100);
    const isHighRisk = seller.riskTier === 'HIGH' || seller.riskTier === 'CRITICAL';
    const isMedRisk = seller.riskTier === 'MEDIUM';

    // Emit onboarding event using actual seller risk score (not capped)
    emitRiskEvent({
      sellerId: seller.sellerId,
      domain: 'onboarding',
      eventType: 'ONBOARDING_RISK_ASSESSMENT',
      riskScore: baseScore,
      metadata: { seeded: true }
    });

    // High-risk sellers get multiple domain events with high scores
    if (isHighRisk) {
      emitRiskEvent({ sellerId: seller.sellerId, domain: 'ato', eventType: 'MULTIPLE_FAILED_LOGINS', riskScore: Math.floor(Math.random() * 40) + 60, metadata: { seeded: true } });
      emitRiskEvent({ sellerId: seller.sellerId, domain: 'payout', eventType: 'PAYOUT_VELOCITY_SPIKE', riskScore: Math.floor(Math.random() * 30) + 50, metadata: { seeded: true } });
      emitRiskEvent({ sellerId: seller.sellerId, domain: 'shipping', eventType: 'ADDRESS_MISMATCH', riskScore: Math.floor(Math.random() * 30) + 50, metadata: { seeded: true } });
      if (Math.random() > 0.4) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'listing', eventType: 'BELOW_MARKET_PRICE', riskScore: Math.floor(Math.random() * 30) + 40, metadata: { seeded: true } });
      }
      if (Math.random() > 0.3) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'transaction', eventType: 'VELOCITY_SPIKE', riskScore: Math.floor(Math.random() * 40) + 50, metadata: { seeded: true } });
      }
      emitRiskEvent({ sellerId: seller.sellerId, domain: 'account_setup', eventType: 'SHARED_PAYMENT_METHOD', riskScore: Math.floor(Math.random() * 30) + 40, metadata: { seeded: true } });
      emitRiskEvent({ sellerId: seller.sellerId, domain: 'pricing', eventType: 'PRICE_MANIPULATION', riskScore: Math.floor(Math.random() * 30) + 45, metadata: { seeded: true } });
      if (Math.random() > 0.4) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'returns', eventType: 'HIGH_RETURN_RATE', riskScore: Math.floor(Math.random() * 30) + 40, metadata: { seeded: true } });
      }
      if (Math.random() > 0.5) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'profile_updates', eventType: 'BANK_CHANGE_DURING_DISPUTE', riskScore: Math.floor(Math.random() * 30) + 50, metadata: { seeded: true } });
      }
    } else if (isMedRisk) {
      // Medium-risk sellers get some elevated events
      emitRiskEvent({ sellerId: seller.sellerId, domain: 'ato', eventType: 'NEW_DEVICE_LOGIN', riskScore: Math.floor(Math.random() * 30) + 30, metadata: { seeded: true } });
      if (Math.random() > 0.4) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'payout', eventType: 'FIRST_PAYOUT_REVIEW', riskScore: Math.floor(Math.random() * 30) + 25, metadata: { seeded: true } });
      }
      if (Math.random() > 0.5) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'shipping', eventType: 'FREIGHT_FORWARDER', riskScore: Math.floor(Math.random() * 25) + 20, metadata: { seeded: true } });
      }
      if (Math.random() > 0.6) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'transaction', eventType: 'CROSS_BORDER_NEW_ACCOUNT', riskScore: Math.floor(Math.random() * 20) + 15, metadata: { seeded: true } });
      }
      if (Math.random() > 0.4) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'account_setup', eventType: 'INCOMPLETE_TAX_CONFIG', riskScore: Math.floor(Math.random() * 20) + 15, metadata: { seeded: true } });
      }
      if (Math.random() > 0.5) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'item_setup', eventType: 'MISSING_COMPLIANCE', riskScore: Math.floor(Math.random() * 20) + 10, metadata: { seeded: true } });
      }
      if (Math.random() > 0.5) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'pricing', eventType: 'RAPID_PRICE_CHANGE', riskScore: Math.floor(Math.random() * 20) + 15, metadata: { seeded: true } });
      }
    } else {
      // Low-risk sellers get occasional minor events
      if (Math.random() > 0.7) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'ato', eventType: 'ATO_CHECK_PASSED', riskScore: Math.floor(Math.random() * 15), metadata: { seeded: true } });
      }
      if (Math.random() > 0.8) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'payout', eventType: 'PAYOUT_APPROVED', riskScore: Math.floor(Math.random() * 10), metadata: { seeded: true } });
      }
      if (Math.random() > 0.6) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'listing', eventType: 'LISTING_APPROVED', riskScore: -5, metadata: { seeded: true } });
      }
      if (Math.random() > 0.5) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'transaction', eventType: 'TRANSACTION_APPROVED', riskScore: -2, metadata: { seeded: true } });
      }
      if (Math.random() > 0.8) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'account_setup', eventType: 'ACCOUNT_SETUP_OK', riskScore: -3, metadata: { seeded: true } });
      }
      if (Math.random() > 0.8) {
        emitRiskEvent({ sellerId: seller.sellerId, domain: 'returns', eventType: 'RETURN_PROCESSED', riskScore: -2, metadata: { seeded: true } });
      }
    }
  });

  console.log(`  Risk Profiles: ${await db_ops.count('seller_risk_profiles')}`);
  console.log(`  Risk Events: ${await db_ops.count('risk_events')}`);

  // Seed knowledge base with historical data
  const { getKnowledgeBase } = await import('../agents/core/knowledge-base.js');
  const kb = getKnowledgeBase();

  // Seed transaction knowledge
  const allTx = (await db_ops.getAll('transactions', 100, 0)).map(t => t.data);
  kb.addKnowledge('transactions', allTx.slice(0, 50).map(tx => ({
    _id: tx.transactionId,
    text: `Transaction ${tx.transactionId}: amount $${tx.amount}, merchant ${tx.merchant || 'Unknown'}, risk score ${tx.riskScore || 0}. Decision: ${tx.decision || 'APPROVED'}`,
    category: 'transaction',
    sellerId: tx.sellerId,
    domain: 'transaction',
    outcome: tx.decision === 'BLOCKED' ? 'fraud' : 'legitimate',
    riskScore: tx.riskScore || 0,
    source: 'seed-data'
  })), { trust: 'INTERNAL' });

  // Seed onboarding knowledge
  const allOnboarding = (await db_ops.getAll('sellers', 100, 0)).map(s => s.data);
  kb.addKnowledge('onboarding', allOnboarding.slice(0, 50).map(s => ({
    _id: s.sellerId,
    text: `Seller ${s.businessName}: category ${s.businessCategory || 'Unknown'}, country ${s.country || 'US'}, status ${s.status || 'ACTIVE'}, risk ${s.riskTier || 'LOW'}`,
    category: 'onboarding',
    sellerId: s.sellerId,
    domain: 'onboarding',
    outcome: s.status === 'BLOCKED' ? 'fraud' : 'legitimate',
    riskScore: s.riskScore || 0,
    source: 'seed-data'
  })), { trust: 'INTERNAL' });

  console.log(`  Knowledge Base: ${kb.getStats().totalEntries} entries`);

  // Seed investigation cases from recent transactions
  const txForCases = (await db_ops.getAll('transactions', 100, 0)).map(t => t.data);
  const allRulesForCases = (await db_ops.getAll('rules', 10000, 0)).map(r => r.data);
  let caseCount = 0;
  for (const tx of txForCases.slice(0, 30)) {
    if (tx.riskScore > 50 || Math.random() > 0.7) {
      const riskScore = tx.riskScore || Math.floor(Math.random() * 60) + 30;
      let priority = 'LOW';
      if (riskScore > 80) priority = 'CRITICAL';
      else if (riskScore > 60) priority = 'HIGH';
      else if (riskScore > 40) priority = 'MEDIUM';

      const checkpoints = ['onboarding', 'ato', 'payout', 'listing', 'shipping', 'transaction', 'account_setup', 'item_setup', 'pricing', 'profile_updates', 'returns'];
      const statuses = ['OPEN', 'OPEN', 'OPEN', 'IN_REVIEW', 'IN_REVIEW', 'RESOLVED'];
      const status = statuses[Math.floor(Math.random() * statuses.length)];
      const analysts = ['alice@fraud-team.com', 'bob@fraud-team.com', 'carol@fraud-team.com', null, null];
      const checkpoint = checkpoints[Math.floor(Math.random() * checkpoints.length)];

      const matchingRules = allRulesForCases.filter(r => r.checkpoint === checkpoint);
      const rulePool = matchingRules.length > 0 ? matchingRules : allRulesForCases;
      const shuffled = rulePool.sort(() => Math.random() - 0.5);
      const pickedRules = shuffled.slice(0, Math.floor(Math.random() * 3) + 1).map(r => r.ruleId);

      const caseId = `CASE-SEED-${String(caseCount + 1).padStart(3, '0')}`;
      const caseData = {
        caseId,
        status,
        priority,
        sourceType: 'transaction',
        sourceId: tx.transactionId,
        decisionId: `DEC-SEED-${String(caseCount + 1).padStart(3, '0')}`,
        checkpoint,
        sellerId: tx.sellerId || null,
        riskScore,
        triggeredRules: pickedRules,
        decision: riskScore > 70 ? 'BLOCK' : 'REVIEW',
        assignee: status !== 'OPEN' ? analysts[Math.floor(Math.random() * 3)] : null,
        notes: status === 'RESOLVED' ? [{ author: 'system', text: 'Auto-resolved during seeding', timestamp: new Date().toISOString() }] : [],
        resolution: status === 'RESOLVED' ? (Math.random() > 0.5 ? 'CONFIRMED_FRAUD' : 'FALSE_POSITIVE') : null,
        resolvedAt: status === 'RESOLVED' ? new Date().toISOString() : null,
        createdAt: new Date(Date.now() - Math.random() * 7 * 24 * 60 * 60 * 1000).toISOString(),
        updatedAt: new Date().toISOString()
      };

      await db_ops.insert('cases', 'case_id', caseId, caseData);
      caseCount++;
    }
  }
  console.log(`  Cases: ${caseCount}`);
}

// Import service routers
import sellerOnboardingRouter from '../services/business/seller-onboarding/index.js';
import sellerATORouter from '../services/business/seller-ato/index.js';
import sellerPayoutRouter from '../services/business/seller-payout/index.js';
import sellerListingRouter from '../services/business/seller-listing/index.js';
import sellerShippingRouter from '../services/business/seller-shipping/index.js';
import dataIngestionRouter from '../services/data-platform/ingestion/index.js';
import dataCatalogRouter from '../services/data-platform/catalog/index.js';
import queryFederationRouter from '../services/data-platform/query-federation/index.js';
import connectorRoutes from '../services/data-platform/connectors/connector-routes.js';
import { seedConnectors } from '../services/data-platform/connectors/seed-connectors.js';
import mlInferenceRouter from '../services/ml-platform/inference/index.js';
import mlGovernanceRouter from '../services/ml-platform/governance/index.js';
import mlMonitoringRouter from '../services/ml-platform/monitoring/index.js';
import mlTrainingRouter from '../services/ml-platform/training/index.js';
import rulesRouter from '../services/decision-engine/rules/index.js';
import executionRouter from '../services/decision-engine/execution/index.js';
import abTestingRouter from '../services/experimentation/ab-testing/index.js';
import simulationRouter from '../services/experimentation/simulation/index.js';
import agentsRouter from '../services/agents/index.js';
import promptsRouter from '../services/prompts/index.js';
import feedbackRouter from '../services/feedback/index.js';
import { getEvalTracker } from '../agents/core/eval-tracker.js';
import riskProfileRouter from '../services/risk-profile/index.js';
import safetyChecklistRouter from '../services/safety-checklist/index.js';
import trustSafetyRouter, { setSafetyInitError, setMessagingService } from '../services/trust-safety/api/index.js';
import { registerApprovalCaseSubscriber } from '../services/trust-safety/review-queue/approval-cases.js';
import { initSafety } from '../agents/core/safety/bootstrap.js';
import { enableLocalFallback, llmHealth } from '../agents/core/llm-fallback.js';
import { MARKETPLACE_PACK } from '../services/trust-safety/policies/marketplace-pack.js';
import { ATO_PACK } from '../services/ato/policies/ato-pack.js';
import { registerPaymentsPack } from '../services/payments/policies/register-pack.js';
import { getEventBus as getSafetyEventBus } from './websocket/event-bus.js';
import { getSafetyRuntime } from '../agents/core/safety/index.js';
import { AutoDemoter, startAutoDemotion } from '../agents/core/safety/auto-demotion.js';
import { MessagingService } from '../services/trust-safety/messaging/messaging-service.js';
import { MessagingStore } from '../services/trust-safety/messaging/messaging-store.js';
import { SenderRateLimiter } from '../services/trust-safety/messaging/sender-rate-limiter.js';
import { enrichUrls } from '../services/trust-safety/messaging/url-safety.js';
import { createSellerAppealsRouter } from '../services/trust-safety/appeals/seller-api.js';
import { startFairnessAudits, runFairnessAudit } from '../services/trust-safety/governance/fairness-runner.js';
import { governanceFor } from '../services/trust-safety/governance/services.js';
import { registerGovernanceExtension } from '../services/trust-safety/governance/extensions.js';
import { atoGovernanceExtension } from '../services/ato/governance/extension.js';
import { paymentsGovernanceExtension } from '../services/payments/governance/extension.js';
import { kyaGovernanceExtension } from '../services/kya/governance/extension.js';
import { startAtoServices, stopAtoServices } from '../services/ato/boot.js';
import { startPaymentsServices, stopPaymentsServices } from '../services/payments/boot.js';
import { createPaymentsRiskRouter } from '../services/payments/api.js';
import { createPaymentsIntelligenceRouter } from '../services/payments/intelligence/api.js';
import { getPaymentsRuntime } from '../services/payments/runtime.js';
import { createAgentDisputeReader } from '../services/payments/disputes/agent-dispute-view.js';
import { createAgentEvidencePort } from './agent-evidence-port.js';
import { startKyaServices, stopKyaServices } from '../services/kya/boot.js';
import { registerKyaPack } from '../services/kya/policies/register-pack.js';
import { getKyaRuntime } from '../services/kya/runtime.js';
import { createKyaIngressRouter } from '../services/kya/ingress.js';
import { createKyaRouter } from '../services/kya/api.js';
import { createKyaAnalystRouter } from '../services/kya/analyst-api.js';
import { sellerVerification } from '../services/seller-risk/verification/boot.js';
import { createVerificationWebhookRouter, WEBHOOK_BASE } from '../services/seller-risk/verification/ingress.js';
import { createPaymentsDisputesRouter, createPaymentsLossesRouter } from '../services/payments/disputes/api.js';
import { getAtoRuntime } from '../services/ato/runtime.js';
import { createAtoSecurityRouter } from '../services/ato/api.js';
import { createAtoRecoveryRouter } from '../services/ato/recovery-api.js';
import { createSimulatedIdentityVerifier } from '../services/ato/simulator/identity-verifier.js';   // injected: boot and recovery must not reach ground truth (label wall)
import { createSimulatedIssuerDecider } from '../services/payments/simulator/issuer-decision.js';   // injected: production payments modules never import the simulator (label wall)
import { startAtoSimulatorSchedule, runScheduledTick } from '../services/ato/simulator/scheduler.js';   // injected: boot must not reach ground truth (label wall)
import { createMessagingRouter } from '../services/trust-safety/messaging/api.js';
import { createSafetyReviewCase } from '../services/trust-safety/review-queue/safety-cases.js';
import { ReviewSampler } from '../services/trust-safety/review-queue/review-sampler.js';
import { emitRiskEvent as emitMessagingRiskEvent } from '../services/risk-profile/emit-event.js';
import { getCostTracker } from '../agents/core/cost-tracker.js';
import { getRedisClient, isRedisAvailable } from '../shared/common/redis-client.js';
import { createEvalServiceVectorClient } from '../agents/core/safety/layers/vector-client.js';
import { createScansRouter } from '../services/trust-safety/scanners/api.js';
import { ScanStore } from '../services/trust-safety/scanners/scan-store.js';
import { ScanRequester } from '../services/trust-safety/scanners/scan-requester.js';
import { createScanPreparers } from '../services/trust-safety/scanners/scan-preparers.js';
import { createScanOutcomes } from '../services/trust-safety/scanners/scan-outcomes.js';
import { ScanWorker } from '../services/trust-safety/scanners/scan-worker.js';
import { setScanRequester } from '../services/trust-safety/scanners/scan-hooks.js';
import { createForensicsClient } from '../services/trust-safety/media-forensics/forensics-client.js';
import { PhashIndex } from '../services/trust-safety/media-forensics/phash-index.js';
import { createDocumentReader } from '../services/trust-safety/media-forensics/document-reader.js';
import observabilityRouter from '../services/observability/index.js';
import analyticsRouter from '../services/analytics/index.js';
import caseQueueRouter from '../services/case-queue/index.js';
import streamingRouter from '../services/streaming/index.js';
import graphRouter from '../services/graph/index.js';
import accountSetupRouter from '../services/business/account-setup/index.js';
import itemSetupRouter from '../services/business/item-setup/index.js';
import pricingRouter from '../services/business/pricing/index.js';
import profileUpdatesRouter from '../services/business/profile-updates/index.js';
import returnsRouter from '../services/business/returns/index.js';
import crossDomainRouter, { setCrossDomainAgent } from '../services/autonomous/cross-domain-router.js';
import policyEvolutionRouter, { setPolicyEvolutionAgent } from '../services/autonomous/policy-evolution-router.js';
import ruleOptimizationRouter, { setRuleOptimizationAgent } from '../services/autonomous/rule-optimization-router.js';
import transactionProcessingRouter from '../services/business/transaction-processing/index.js';
import paymentProcessingRouter from '../services/business/payment-processing/index.js';
import complianceAmlRouter from '../services/business/compliance-aml/index.js';
import networkIntelligenceRouter from '../services/business/network-intelligence/index.js';
import reviewIntegrityRouter from '../services/business/review-integrity/index.js';
import behavioralAnalyticsRouter from '../services/business/behavioral-analytics/index.js';
import buyerTrustRouter from '../services/business/buyer-trust/index.js';
import policyEnforcementRouter from '../services/business/policy-enforcement/index.js';
import sellerSegmentationRouter from '../services/business/seller-segmentation/index.js';
import financialPlatformRouter from '../services/financial-platform/api/financial-routes.js';
import reliabilityRoutes from '../services/financial-platform/api/reliability-routes.js';
import { getPlatformReliability } from '../services/financial-platform/services/platform-reliability.js';
import billingRouter from '../services/business/billing/index.js';
import paymentWorkflowRouter from '../services/business/payment-processing-workflow/index.js';
import invoicingRouter from '../services/business/invoicing/index.js';
import payoutRiskRouter, { setPayoutRiskAgent } from '../services/autonomous/payout-risk-router.js';
import listingIntelligenceRouter, { setListingIntelligenceAgent } from '../services/autonomous/listing-intelligence-router.js';
import profileMutationRouter, { setProfileMutationAgent } from '../services/autonomous/profile-mutation-router.js';
import returnsAbuseRouter, { setReturnsAbuseAgent } from '../services/autonomous/returns-abuse-router.js';
import onboardingModelRouter from '../services/ml-platform/inference/onboarding-endpoints.js';
import streamingStatsRouter from '../streaming/onboarding-stats-endpoint.js';
import featureStatsRouter from '../streaming/feature-stats-endpoint.js';
import swaggerUi from 'swagger-ui-express';
import { swaggerSpec } from '../api-docs/swagger-config.js';
import devToolsRouter from '../services/dev-tools/index.js';
import { mountJsonParsers } from './body-limits.js';

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const PORT = process.env.PORT || 3001;

// Middleware
// Trust & safety API: browser access only from the configured UI origins (its
// mutations also need X-Safety-Admin-Token). All other routes keep open CORS.
const SAFETY_CORS_ORIGINS = (process.env.SAFETY_CORS_ORIGINS || 'http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors(safetyCorsDelegate(SAFETY_CORS_ORIGINS)));
// Route-scoped JSON limits for base64 image uploads, then the global 10 MB parser.
mountJsonParsers(app);

// Request logging + SLA tracking
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (process.env.NODE_ENV !== 'production') {
      console.log(`${req.method} ${logPathOf(req)} ${res.statusCode} ${duration}ms`);
    }
    try {
      getPlatformReliability().recordRequest({
        endpoint: req.path, method: req.method,
        statusCode: res.statusCode, latencyMs: duration
      });
    } catch (_) { /* ignored: best effort */ }
  });
  next();
});

// Initialize database (Postgres if configured, SQLite fallback) and seed
await initializeDb();
const db_ops = getDbOps();
if (!db_ops) {
  console.error('[server] FATAL: No database backend available');
  process.exit(1);
}

// Only this process falls back to a local model when OpenAI has no credit (agents/core/llm-fallback.js). Scripts must not call this.
enableLocalFallback();

// AI Trust & Safety — engine, containment and agent hooks
// (docs/superpowers/specs/2026-12-05-ai-trust-safety-design.md)
try {
  registerGovernanceExtension(atoGovernanceExtension);   // ATO-4: coverage, controls, fairness scope and the ato-risk-v1 card (injected like the pack)
  registerGovernanceExtension(paymentsGovernanceExtension);   // Payments P4: coverage, controls, fairness scope and the pay-risk-v1 card
  registerGovernanceExtension(kyaGovernanceExtension);   // KYA K4: coverage, controls, fairness scope, the kya-risk-v1 card and the liability rule card
  const safetyRuntime = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] });
  if (safetyRuntime) {
    // Payments P2/P4: PAYMENTS_PACK (5 policies, all shadow: the 4 checkout-friction policies plus P4's scoring-layer
    // TS-PAY-MODEL; registry 35) through the bootstrap's pack path (mergePacks + registry.register; never overwrites a mode).
    // A failure leaves payments prevention in its shadow fallback.
    try { await registerPaymentsPack({ registry: safetyRuntime.registry }); } catch (err) { console.warn(`[payments] PAYMENTS_PACK registration failed: ${err?.code || err?.name || 'error'}`); }
    // KYA K2/K3: KYA_PACK (5 policies, all shadow: 4 action policies and the scoring policy TS-KYA-MODEL; registry 40). A failure leaves the KYA executor in its shadow fallback.
    try { await registerKyaPack({ registry: safetyRuntime.registry }); } catch (err) { console.warn(`[kya] KYA_PACK registration failed: ${err?.code || err?.name || 'error'}`); }
    registerApprovalCaseSubscriber({ eventBus: getSafetyEventBus(), getDb: getDbOps });
    const autoDemoter = new AutoDemoter({
      registry: safetyRuntime.registry,
      labelStore: safetyRuntime.labelStore,
      onDemoted: async (d) => {
        await createSafetyReviewCase(getDbOps, { kind: 'policy_demotion', entityId: d.policyId, entityType: 'policy', content: d.reason });
        getSafetyEventBus().publish('safety:policy:demoted', d);
      }
    });
    safetyRuntime.autoDemoter = autoDemoter;
    const intervalMs = Math.max(60_000, Number(process.env.SAFETY_AUTO_DEMOTION_INTERVAL_MS) || 3_600_000);
    startAutoDemotion({ demoter: autoDemoter, intervalMs, initialDelayMs: 300_000 });
  }
} catch (err) {
  setSafetyInitError(err);
  console.error(`[safety] FAILED TO INITIALIZE — agents are running WITHOUT the safety engine: ${err.message}`);
}
async function isSeeded() {
  try { return (await db_ops.count('sellers')) > 0; } catch { return _isSeededSqlite(); }
}
await seedDatabase();

// Initialize ML models (async, but don't block startup)
initializeMLModels().catch(async err => {
  console.error('Warning: ML model initialization failed:', err.message);
  console.log('ML inference will initialize models on first request');
});

// Initialize OFAC SDN screening (fire-and-forget, non-blocking)
import { initOFACScreening } from '../agents/tools/ofac-screening.js';
initOFACScreening().catch(async err => {
  console.warn('OFAC screening initialization failed:', err.message);
});

// Initialize Streaming Engine + Feature Store + Processors
import { getStreamingBackend, getStreamingBackendType } from '../streaming/streaming-factory.js';
import { getFeatureStoreBackend } from '../streaming/feature-store-factory.js';
import { initStreamProcessors } from '../streaming/stream-processors.js';
import { setStreamEngine } from './websocket/transaction-pipeline.js';

const streamEngine = await getStreamingBackend();
const featureStore = await getFeatureStoreBackend();
await initStreamProcessors(streamEngine, featureStore);

// Initialize Onboarding ML Pipeline (Kafka-style topics + processors)
try {
  const { initOnboardingPipeline } = await import('../streaming/onboarding-pipeline.js');
  const onboardingPipeline = await initOnboardingPipeline(streamEngine, featureStore);
  console.log(`Onboarding ML pipeline initialized: ${onboardingPipeline.processors.length} processors, 6 topics`);
} catch (err) {
  console.warn('Onboarding pipeline initialization skipped:', err.message);
}

console.log('Streaming engine initialized with', streamEngine.getTopics().length, 'topics');

// Seed ML-based onboarding decision rule (if not exists)
try {
  const existingRules = (await db_ops.getAll('rules', 1000, 0)).map(r => r.data);
  const mlRuleExists = existingRules.some(r => r.ruleId === 'RULE-ML-ONBOARDING-001');
  if (!mlRuleExists) {
    await db_ops.insert('rules', 'rule_id', 'RULE-ML-ONBOARDING-001', {
      ruleId: 'RULE-ML-ONBOARDING-001',
      name: 'ML Model High Risk Onboarding',
      description: 'Triggers REVIEW when the onboarding ML model scores a seller above the high-risk threshold. Model evaluates 25 seller features including identity, financial, compliance, and behavioral signals.',
      type: 'ML_MODEL',
      checkpoint: 'onboarding',
      priority: 10,
      status: 'ACTIVE',
      conditions: [
        { field: 'mlScore', operator: 'GT', value: 0.55, description: 'ML model risk score exceeds medium threshold' }
      ],
      action: 'REVIEW',
      tags: ['ml-model', 'onboarding', 'automated'],
      createdAt: new Date().toISOString(),
      performance: { triggered: 0, truePositives: 0, falsePositives: 0 }
    });
    await db_ops.insert('rules', 'rule_id', 'RULE-ML-ONBOARDING-002', {
      ruleId: 'RULE-ML-ONBOARDING-002',
      name: 'ML Model Critical Risk Onboarding',
      description: 'Triggers BLOCK when the onboarding ML model scores a seller above the critical-risk threshold, indicating very high probability of fraudulent application.',
      type: 'ML_MODEL',
      checkpoint: 'onboarding',
      priority: 5,
      status: 'ACTIVE',
      conditions: [
        { field: 'mlScore', operator: 'GT', value: 0.80, description: 'ML model risk score exceeds critical threshold' }
      ],
      action: 'BLOCK',
      tags: ['ml-model', 'onboarding', 'automated', 'critical'],
      createdAt: new Date().toISOString(),
      performance: { triggered: 0, truePositives: 0, falsePositives: 0 }
    });
    console.log('Seeded 2 ML-based onboarding decision rules');
  }

    // Seed onboarding threshold experiment
    try {
      const existingExps = (await db_ops.getAll('experiments', 100, 0)).map(e => e.data);
      const hasOnboardingExp = existingExps.some(e => e?.experimentId === 'EXP-ONBOARDING-THRESHOLDS');
      if (!hasOnboardingExp) {
        await db_ops.insert('experiments', 'experiment_id', 'EXP-ONBOARDING-THRESHOLDS', {
          experimentId: 'EXP-ONBOARDING-THRESHOLDS',
          name: 'Onboarding ML Threshold Optimization',
          type: 'CHAMPION_CHALLENGER',
          status: 'RUNNING',
          description: 'Compare current onboarding ML thresholds (0.55/0.80) against tighter thresholds (0.50/0.75)',
          champion: { label: 'Current', reviewThreshold: 0.55, blockThreshold: 0.80 },
          challenger: { label: 'Tighter', reviewThreshold: 0.50, blockThreshold: 0.75 },
          trafficAllocation: { champion: 80, challenger: 20 },
          metrics: { approvalRate: 0.72, reviewRate: 0.21, blockRate: 0.07, fraudCatchRate: 0.94 },
          modelId: 'onboarding-risk-v1',
          checkpoint: 'onboarding',
          startDate: new Date().toISOString(),
          createdAt: new Date().toISOString()
        });
        console.log('Seeded onboarding threshold experiment');
      }
    } catch { /* best-effort */ }

  // Seed onboarding ML dataset in data catalog
  const existingDatasets = (await db_ops.getAll('datasets', 100, 0)).map(d => d.data);
  const onbDatasetExists = existingDatasets.some(d => d.datasetId === 'DS-ONBOARDING-FEATURES');
  if (!onbDatasetExists) {
    await db_ops.insert('datasets', 'dataset_id', 'DS-ONBOARDING-FEATURES', {
      datasetId: 'DS-ONBOARDING-FEATURES',
      name: 'Onboarding Risk Features',
      description: '25 engineered features extracted from seller onboarding applications for ML model training and inference. Includes identity verification, financial, compliance, behavioral, and network risk signals.',
      type: 'feature_store',
      format: 'json',
      schema: [
        { name: 'businessAgeDays', type: 'float', description: 'Days since business incorporation' },
        { name: 'countryRiskScore', type: 'float', description: 'Country-based risk score (0-100)' },
        { name: 'categoryRiskScore', type: 'float', description: 'Business category risk score (0-100)' },
        { name: 'identityVerificationScore', type: 'float', description: 'KYC identity verification score' },
        { name: 'emailRiskScore', type: 'float', description: 'Email reputation and risk score' },
        { name: 'bankVerificationScore', type: 'float', description: 'Bank account verification score' },
        { name: 'watchlistMatchScore', type: 'float', description: 'OFAC/PEP sanctions match score' },
        { name: 'velocityScore', type: 'float', description: 'Registration velocity anomaly score' },
        { name: 'deviceTrustScore', type: 'float', description: 'Device fingerprint trust score' },
        { name: 'networkRiskScore', type: 'float', description: 'Graph-based network risk score' }
      ],
      tags: ['ml-features', 'onboarding', 'real-time', 'feature-store'],
      backingTable: 'feature_store',
      featureGroup: 'seller_onboarding',
      featureCount: 25,
      modelRef: 'onboarding-risk-v1',
      upstream: ['sellers', 'risk_events'],
      downstream: ['prediction_history', 'onboarding-risk-v1'],
      createdAt: new Date().toISOString()
    });
    console.log('Seeded onboarding ML features dataset in data catalog');
  }
} catch (err) {
  console.warn('ML rule seeding skipped:', err.message);
}

// Initialize Graph Engine + Build from seed data
import { getGraphEngine } from '../graph/graph-engine.js';
import { buildFromSellers } from '../graph/relationship-builder.js';

const graphEngine = getGraphEngine();
await buildFromSellers();
console.log(`Graph built: ${graphEngine.nodes.size} nodes, ${graphEngine.edges.size} edges`);

// Initialize Autonomous Agents
import { getCrossDomainAgent } from '../agents/specialized/cross-domain-agent.js';
import { getPolicyEvolutionAgent } from '../agents/specialized/policy-evolution-agent.js';
import { getPayoutRiskAgent } from '../agents/specialized/payout-risk-agent.js';
import { getListingIntelligenceAgent } from '../agents/specialized/listing-intelligence-agent.js';
import { getProfileMutationAgent } from '../agents/specialized/profile-mutation-agent.js';
import { getReturnsAbuseAgent } from '../agents/specialized/returns-abuse-agent.js';
import { getATODetectionAgent } from '../agents/specialized/ato-detection-agent.js';
import { getShippingRiskAgent } from '../agents/specialized/shipping-risk-agent.js';
import { getAccountSetupAgent } from '../agents/specialized/account-setup-agent.js';
import { getItemSetupAgent } from '../agents/specialized/item-setup-agent.js';
import { getPricingRiskAgent } from '../agents/specialized/pricing-risk-agent.js';
import { getRuleOptimizationAgent } from '../agents/specialized/rule-optimization-agent.js';
import { getTransactionRiskAgent } from '../agents/specialized/transaction-risk-agent.js';
import { getPaymentRiskAgent } from '../agents/specialized/payment-risk-agent.js';
import { getComplianceAgent } from '../agents/specialized/compliance-agent.js';
import { getNetworkIntelligenceAgent } from '../agents/specialized/network-intelligence-agent.js';
import { getReviewIntegrityAgent } from '../agents/specialized/review-integrity-agent.js';
import { getBehavioralAnalyticsAgent } from '../agents/specialized/behavioral-analytics-agent.js';
import { getBuyerTrustAgent } from '../agents/specialized/buyer-trust-agent.js';
import { getPolicyEnforcementAgent } from '../agents/specialized/policy-enforcement-agent.js';
import { getDataAgent } from '../agents/specialized/data-agent.js';
import { getDataPlaygroundAgent } from '../agents/specialized/data-playground-agent.js';
import { getQueryFederationAgent } from '../agents/specialized/query-federation-agent.js';
import { getFeatureEngineeringAgent } from '../agents/specialized/feature-engineering-agent.js';
import { orchestrator } from '../agents/core/agent-orchestrator.js';

const crossDomainAgent = getCrossDomainAgent();
const policyEvolutionAgent = getPolicyEvolutionAgent();
const payoutRiskAgent = getPayoutRiskAgent();
const listingIntelligenceAgent = getListingIntelligenceAgent();
const profileMutationAgent = getProfileMutationAgent();
const returnsAbuseAgent = getReturnsAbuseAgent();
const atoDetectionAgent = getATODetectionAgent();
const shippingRiskAgent = getShippingRiskAgent();
const accountSetupAgent = getAccountSetupAgent();
const itemSetupAgent = getItemSetupAgent();
const pricingRiskAgent = getPricingRiskAgent();
const ruleOptimizationAgent = getRuleOptimizationAgent();
const transactionRiskAgent = getTransactionRiskAgent();
const paymentRiskAgent = getPaymentRiskAgent();
const complianceAgent = getComplianceAgent();
const networkIntelligenceAgent = getNetworkIntelligenceAgent();
const reviewIntegrityAgent = getReviewIntegrityAgent();
const behavioralAnalyticsAgent = getBehavioralAnalyticsAgent();
const buyerTrustAgent = getBuyerTrustAgent();
const policyEnforcementAgent = getPolicyEnforcementAgent();
orchestrator.registerAgent(crossDomainAgent);
orchestrator.registerAgent(policyEvolutionAgent);
orchestrator.registerAgent(payoutRiskAgent);
orchestrator.registerAgent(listingIntelligenceAgent);
orchestrator.registerAgent(profileMutationAgent);
orchestrator.registerAgent(returnsAbuseAgent);
orchestrator.registerAgent(atoDetectionAgent);
orchestrator.registerAgent(shippingRiskAgent);
orchestrator.registerAgent(accountSetupAgent);
orchestrator.registerAgent(itemSetupAgent);
orchestrator.registerAgent(pricingRiskAgent);
orchestrator.registerAgent(ruleOptimizationAgent);
orchestrator.registerAgent(transactionRiskAgent);
orchestrator.registerAgent(paymentRiskAgent);
orchestrator.registerAgent(complianceAgent);
orchestrator.registerAgent(networkIntelligenceAgent);
orchestrator.registerAgent(reviewIntegrityAgent);
orchestrator.registerAgent(behavioralAnalyticsAgent);
orchestrator.registerAgent(buyerTrustAgent);
orchestrator.registerAgent(policyEnforcementAgent);
const dataAgent = getDataAgent();
const dataPlaygroundAgent = getDataPlaygroundAgent();
const queryFederationAgent = getQueryFederationAgent();
const featureEngineeringAgent = getFeatureEngineeringAgent();
orchestrator.registerAgent(dataAgent);
orchestrator.registerAgent(dataPlaygroundAgent);
orchestrator.registerAgent(queryFederationAgent);
orchestrator.registerAgent(featureEngineeringAgent);
setCrossDomainAgent(crossDomainAgent);
setPolicyEvolutionAgent(policyEvolutionAgent);
setRuleOptimizationAgent(ruleOptimizationAgent);
setPayoutRiskAgent(payoutRiskAgent);
setListingIntelligenceAgent(listingIntelligenceAgent);
setProfileMutationAgent(profileMutationAgent);
setReturnsAbuseAgent(returnsAbuseAgent);
// Autonomous agents are registered but NOT auto-started to avoid
// consuming LLM API quota and causing rate limits during interactive
// seller evaluations. Start them on-demand via their REST endpoints.
// Exception: CrossDomainCorrelationAgent runs on a 6h schedule for fraud ring detection.
console.log('Autonomous agents registered: Cross-Domain Correlation (6h schedule), Policy Evolution (30m schedule), Rule Optimization (24h schedule), Payout Risk, Listing Intelligence, Profile Mutation, Returns Abuse');
console.log('Request-driven agents registered: ATO Detection, Shipping Risk, Account Setup, Item Setup, Pricing Risk, Transaction Risk, Payment Risk, Compliance, Network Intelligence, Review Integrity, Behavioral Analytics, Buyer Trust, Policy Enforcement');
console.log('Data agents registered: Data Agent (orchestrator), Data Playground, Query Federation, Feature Engineering');

// ============================================================================
// API ROUTES
// ============================================================================

// Root - helpful response so GET / doesn't 404
app.get('/', (req, res) => {
  res.json({
    name: 'Fraud Detection Platform API',
    message: 'Use the API at /api or open the dashboard in your browser.',
    links: {
      api: '/api',
      health: '/api/health',
      dashboard: 'Open the frontend (e.g. http://localhost:5176) for the UI'
    }
  });
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    llm: llmHealth(),   // which model answers now, and why (names and codes only)
    services: {
      'seller-onboarding': 'running',
      'seller-ato': 'running',
      'seller-payout': 'running',
      'seller-listing': 'running',
      'seller-shipping': 'running',
      'data-platform': 'running',
      'ml-platform': 'running',
      'decision-engine': 'running',
      'experimentation': 'running',
      'risk-profile': 'running',
      'observability': 'running',
      'case-queue': 'running',
      'account-setup': 'running',
      'item-setup': 'running',
      'pricing': 'running',
      'profile-updates': 'running',
      'returns': 'running',
      'streaming': 'running',
      'graph': 'running',
      'analytics': 'running'
    }
  });
});

// Agent events endpoint — backfill events by correlationId
app.get('/api/agents/events', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { getEventBus: getEB } = await import('./websocket/event-bus.js');
    const bus = getEB();
    const { correlationId, since, limit = 200 } = req.query;

    let events = bus.getRecentEvents({
      type: 'agent:*',
      limit: parseInt(limit),
      since: since || undefined
    });

    // Filter by correlationId if provided
    if (correlationId) {
      events = events.filter(e => e.data?.correlationId === correlationId);
    }

    // Always prefer DB when querying by correlationId — in-memory buffer may have
    // only a partial set since agent pipelines complete faster than the buffer retains
    if (correlationId) {
      const persisted = getEventPersister().getByCorrelationId(correlationId, parseInt(limit));
      if (persisted.length > events.length) {
        events = persisted.map(row => ({
          id: row.event_id,
          type: row.data?.type || row.event_type,
          data: row.data,
          timestamp: row.data?.timestamp || row.created_at
        }));
      }
    }

    res.json({ success: true, events, count: events.length });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Full agent decision flow endpoint — always queries DB for complete flow
app.get('/api/agents/flow/:correlationId', async (req, res) => {
  try {
    const { correlationId } = req.params;
    const events = getEventPersister().getByCorrelationId(correlationId);

    if (events.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No events found for correlationId: ${correlationId}`
      });
    }

    // Structure the response by categorizing events
    const steps = [];
    const actions = [];
    let decision = null;

    for (const row of events) {
      const eventData = row.data || {};
      const eventType = eventData.type || row.event_type || '';

      if (eventType.includes('step:')) {
        steps.push({ type: eventType, data: eventData, timestamp: eventData.timestamp || row.created_at });
      }
      if (eventType.includes('action:')) {
        actions.push({ type: eventType, data: eventData, timestamp: eventData.timestamp || row.created_at });
      }
      if (eventType.includes('complete') && eventData.decision) {
        decision = eventData.decision;
      }
    }

    res.json({
      success: true,
      correlationId,
      eventCount: events.length,
      decision,
      steps,
      actions,
      events: events.map(row => ({
        id: row.event_id,
        type: row.data?.type || row.event_type,
        data: row.data,
        timestamp: row.data?.timestamp || row.created_at
      }))
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// API Documentation endpoint
app.get('/api', (req, res) => {
  res.json({
    name: 'Fraud Detection Platform API',
    version: '1.0.0',
    description: 'Enterprise Risk Decisioning Platform',
    endpoints: {
      // Business Services
      '/api/onboarding': 'Seller Onboarding Service',
      '/api/ato': 'Account Takeover Prevention Service',
      '/api/payout': 'Seller Payout Service',
      '/api/listing': 'Seller Listing Service',
      '/api/shipping': 'Shipping & Fulfillment Service',
      // Data Platform
      '/api/data/ingestion': 'Data Ingestion (Real-time, Near Real-time, Batch)',
      '/api/data/catalog': 'Data Catalog & Lineage',
      '/api/data/query': 'Query Federation & Data Playground',
      // ML Platform
      '/api/ml/inference': 'Model Inference & Predictions',
      '/api/ml/governance': 'Model Registry & Governance',
      '/api/ml/monitoring': 'Model Monitoring & Drift Detection',
      // Decision Engine
      '/api/rules': 'Rule Management',
      '/api/decisions': 'Decision Execution Engine',
      // Experimentation
      '/api/experiments': 'A/B Testing & Experiments',
      '/api/simulation': 'Rule Simulation Engine',
      // Risk Profile
      '/api/risk-profile': 'Seller Risk Profile Service',
      // Observability
      '/api/observability': 'Agent Observability & Monitoring',
      // Case Queue
      '/api/cases': 'Case Investigation Queue',
      // New Business Services
      '/api/account-setup': 'Account Setup Service',
      '/api/item-setup': 'Item Setup Service',
      '/api/pricing': 'Pricing Service',
      '/api/profile-updates': 'Profile Updates Service',
      '/api/returns': 'Returns Service',
      // Extended Business Services
      '/api/transaction': 'Transaction Processing Service',
      '/api/payment': 'Payment Processing Service',
      '/api/compliance': 'Compliance & AML Service',
      '/api/network': 'Network Intelligence Service',
      '/api/review': 'Review Integrity Service',
      '/api/behavioral': 'Behavioral Analytics Service',
      '/api/buyer-trust': 'Buyer Trust Service',
      '/api/policy': 'Policy Enforcement Service',
      // Streaming & Graph
      '/api/streaming': 'Streaming Engine (Topics, Consumer Groups, Feature Store)',
      '/api/graph': 'Graph Database (Network Analysis, Clusters, Fraud Rings)',
      // Real-time
      '/api/metrics': 'Platform Metrics',
      '/api/stream': 'Transaction Stream',
      '/ws': 'WebSocket for Real-time Updates'
    }
  });
});

// Business Services
app.use('/api/onboarding', sellerOnboardingRouter);
// ATO-1 security API (open status + aggregates; sellers, timelines and events behind the admin read token).
// ATO-3 recovery API (admin token + per-reviewer token on every mutation; masked admin reads). Mounted before
// /api/ato/security so its own admin gates apply.
app.use('/api/ato/security/recovery', createAtoRecoveryRouter({ getRecovery: () => getAtoRuntime()?.recovery ?? null, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));
app.use('/api/ato/security', createAtoSecurityRouter({ getDb: getDbOps, getRuntime: getAtoRuntime, getRegistry: () => getSafetyRuntime()?.registry ?? null }));
// Payments P3: disputes queue + representment actions and losses (admin read token; every action also needs a per-reviewer
// token). Mounted before /api/payments/risk so their own admin gates apply.
app.use('/api/payments/risk/disputes', createPaymentsDisputesRouter({ getRuntime: getPaymentsRuntime, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));
app.use('/api/payments/risk/losses', createPaymentsLossesRouter({ getRuntime: getPaymentsRuntime, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));
app.use('/api/payments/risk/intelligence', createPaymentsIntelligenceRouter({ getDb: getDbOps, getRuntime: getPaymentsRuntime }));   // Payments P4: admin campaigns (key prefixes only), open stored reports
app.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: getPaymentsRuntime, getRegistry: () => getSafetyRuntime()?.registry ?? null }));   // Payments P1: open counts, admin masked checkouts
app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime: getKyaRuntime }));   // KYA K1: signed agent ingress (404 ingress_disabled unless KYA_INGRESS_ENABLED=true; 503 while KYA is OFF)
app.use('/api/kya', createKyaAnalystRouter({ getRuntime: getKyaRuntime, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));   // KYA K1: analyst actions (admin token + per-reviewer token)
app.use('/api/kya', createKyaRouter({ getRuntime: getKyaRuntime }));   // KYA K1: open status / overview (counts), admin reads (masked)
app.use(WEBHOOK_BASE, createVerificationWebhookRouter({ getService: () => sellerVerification.service() }));   // signed webhooks of outside seller checks (404 while SELLER_VERIFY_* is off)
app.use('/api/ato', sellerATORouter);
app.use('/api/payout', sellerPayoutRouter);
app.use('/api/listing', sellerListingRouter);
app.use('/api/shipping', sellerShippingRouter);

// New Business Services
app.use('/api/account-setup', accountSetupRouter);
app.use('/api/item-setup', itemSetupRouter);
app.use('/api/pricing', pricingRouter);
app.use('/api/profile-updates', profileUpdatesRouter);
app.use('/api/returns', returnsRouter);

// Extended Business Services
app.use('/api/transaction', transactionProcessingRouter);
app.use('/api/payment', paymentProcessingRouter);
app.use('/api/compliance', complianceAmlRouter);
app.use('/api/network', networkIntelligenceRouter);
app.use('/api/review', reviewIntegrityRouter);
app.use('/api/behavioral', behavioralAnalyticsRouter);
app.use('/api/buyer-trust', buyerTrustRouter);
app.use('/api/policy', policyEnforcementRouter);
app.use('/api/seller-tools/segmentation', sellerSegmentationRouter);
app.use('/api/financial/billing', billingRouter);
app.use('/api/financial-platform', financialPlatformRouter);
app.use('/api/platform/reliability', reliabilityRoutes);
app.use('/api/financial/payments', paymentWorkflowRouter);
app.use('/api/financial/invoices', invoicingRouter);

// Data Platform
app.use('/api/data/ingestion', dataIngestionRouter);
app.use('/api/data/catalog', dataCatalogRouter);
app.use('/api/data/query', queryFederationRouter);

// Data Agent
import dataAgentRouter from '../services/data-platform/data-agent-router.js';
app.use('/api/data/agent', dataAgentRouter);

// Data Connectors
app.use('/api/data-platform/connectors', connectorRoutes);

// ML Platform
app.use('/api/ml/inference', mlInferenceRouter);
app.use('/api/ml/inference', onboardingModelRouter);
app.use('/api/ml/governance', mlGovernanceRouter);
app.use('/api/ml/monitoring', mlMonitoringRouter);
app.use('/api/ml/training', mlTrainingRouter);

// Streaming + Feature Store Stats
app.use('/api/streaming', streamingStatsRouter);
app.use('/api/features', featureStatsRouter);

// Swagger API docs
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  customCss: '.swagger-ui .topbar { display: none }',
  customSiteTitle: 'AgenticAI Platform API Docs'
}));

// Dev Tools
app.use('/api/dev', devToolsRouter);

// Decision Engine
app.use('/api/rules', rulesRouter);
app.use('/api/decisions', executionRouter);

// Experimentation
app.use('/api/experiments', abTestingRouter);
app.use('/api/simulation', simulationRouter);

// Agentic AI
app.use('/api/agents', agentsRouter);

// Prompt Library
app.use('/api/prompts', promptsRouter);

// Human Feedback
app.use('/api/feedback', feedbackRouter);

// ── Eval Tracking API ──────────────────────────────────────────────────────

app.get('/api/agents/evals/stats', (req, res) => {
  try {
    const evalTracker = getEvalTracker();
    res.json(evalTracker.getSystemEvalStats());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/agents/:agentId/evals', (req, res) => {
  try {
    const evalTracker = getEvalTracker();
    const limit = parseInt(req.query.limit) || 50;
    res.json(evalTracker.getEvalHistory(req.params.agentId, limit));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/agents/:agentId/evals/stats', (req, res) => {
  try {
    const evalTracker = getEvalTracker();
    res.json(evalTracker.getAgentEvalStats(req.params.agentId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Adversarial Testing API ──────────────────────────────────────────────

const adversarialResults = new Map();

app.post('/api/agents/adversarial/run', async (req, res) => {
  try {
    const { getAdversarialTester } = await import('../agents/core/adversarial-tester.js');
    const { agentType = 'onboarding', count = 10 } = req.body || {};
    const tester = getAdversarialTester();
    const scenarios = tester.generateScenarios(agentType, Math.min(count, 50));
    const executionId = `ADVEXEC-${Date.now().toString(36)}`;

    adversarialResults.set(executionId, {
      executionId,
      status: 'running',
      agentType,
      scenarioCount: scenarios.length,
      startedAt: new Date().toISOString(),
      results: null
    });

    res.json({ success: true, data: { executionId, scenarioCount: scenarios.length, status: 'running' } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/agents/adversarial/:executionId', (req, res) => {
  try {
    const entry = adversarialResults.get(req.params.executionId);
    if (!entry) {
      return res.status(404).json({ success: false, error: 'Execution not found' });
    }
    res.json({ success: true, data: entry });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Risk Profile
app.use('/api/risk-profile', riskProfileRouter);

// Safety Checklist (AI Safety page data source)
app.use('/api/safety-checklist', safetyChecklistRouter);
// Scans API (admin-gated). Mounted before the generic router; the global safety CORS delegate applies.
// Seller appeals (phase e): unauthenticated like messaging, per-IP limited; mounted before the admin-gated router.
app.use('/api/trust-safety/seller-appeals', createSellerAppealsRouter({ getService: () => governanceFor(getSafetyRuntime())?.appeals ?? null }));
app.use('/api/trust-safety/scans', createScansRouter({ getScanning: () => app.locals.scanning ?? null, getDb: getDbOps }));
app.use('/api/trust-safety', trustSafetyRouter);

// One shared sampled review stream (spec 9.4): non-holding final verdicts from messaging and the
// scanners become labelled review cases. Redis dedupe/cap when available, in-memory otherwise.
const reviewSampler = new ReviewSampler({
  createReviewCase: (a) => createSafetyReviewCase(getDbOps, a),
  redisProvider: () => (isRedisAvailable() ? getRedisClient() : null)
});

// Marketplace messaging (spec 9.1)
if (process.env.MESSAGING_API_ENABLED !== 'false') {
  const messagingStore = new MessagingStore({ getDb: getDbOps });
  const messagingService = new MessagingService({
    store: messagingStore,
    getEngine: () => getSafetyRuntime()?.engine || null,
    eventBus: getSafetyEventBus(),
    // Only emit for sellers that exist; sandbox sellers must not pollute risk profiles.
    // Never throws: a failed lookup must not fail the send that triggered it.
    emitRiskEvent: async (event) => {
      try {
        if (!(await getDbOps().getById('sellers', 'seller_id', event.sellerId))) {
          console.log(`[messaging] risk event skipped: unknown seller ${event.sellerId}`);
          return;
        }
        return await emitMessagingRiskEvent(event);
      } catch (err) {
        console.warn(`[messaging] risk event failed for seller ${event.sellerId}: ${err.message}`);
      }
    },
    createReviewCase: (args) => createSafetyReviewCase(getDbOps, args),
    rateLimiter: new SenderRateLimiter(),
    enrichUrls,
    getVerdict: (id) => getSafetyRuntime()?.verdictStore?.get(id) ?? null,
    sampler: reviewSampler,
    policyName: (id) => getSafetyRuntime()?.registry?.get(id)?.name ?? null,
    // Kill switch (everything to shadow) also disables the restricted-conversation link/attachment pre-filter.
    isKillSwitchOn: () => getSafetyRuntime()?.controls?.isKillSwitchOn?.() === true
  });
  messagingService.attach(getSafetyEventBus());
  setMessagingService(messagingService);
  app.use('/api/messaging', createMessagingRouter({ service: messagingService, store: messagingStore }));
} else {
  console.log('[messaging] API disabled');
}

// Async content scanners: listing, image, document, review (spec 9.2). Write paths enqueue a scan
// through the transactional outbox (safety_scans) + Kafka `safety.scan.requested`; the worker
// checks it and applies outcomes only on an effective block (all scan policies start in shadow).
let scanWorker = null;
const scanSafetyRuntime = getSafetyRuntime();
if (process.env.SAFETY_SCANNERS_ENABLED !== 'false' && scanSafetyRuntime) {
  try {
    const scanStore = new ScanStore({ getDb: getDbOps });
    const scanRequester = new ScanRequester({ store: scanStore, getStreaming: getStreamingBackend });
    const phashIndex = new PhashIndex({ redisProvider: () => (isRedisAvailable() ? getRedisClient() : null) });
    // Without a model that sees pictures (no key, no credit, a local judge model) documents record mrz { status: 'unavailable' }.
    const documentReader = createDocumentReader({ budget: scanSafetyRuntime.budget, rateLimiter: scanSafetyRuntime.rateLimiter, costTracker: getCostTracker() });
    const preparers = createScanPreparers({
      getDb: getDbOps, forensicsClient: createForensicsClient(), phashIndex, documentReader,
      // The runtime's vector client is the 1500 ms similarity-layer client; review duplicate
      // search runs off the request path and gets its own 3000 ms client.
      vectorClient: createEvalServiceVectorClient({ timeoutMs: 3000 })
    });
    scanWorker = new ScanWorker({
      store: scanStore,
      getEngine: () => getSafetyRuntime()?.engine,
      preparers,
      outcomes: createScanOutcomes({ getDb: getDbOps }),
      createReviewCase: (a) => createSafetyReviewCase(getDbOps, a),
      sampler: reviewSampler,
      eventBus: getSafetyEventBus(),
      requester: scanRequester,
      getStreaming: getStreamingBackend
    });
    setScanRequester(scanRequester);
    await scanWorker.start();
    app.locals.scanning = { scanStore, scanRequester, phashIndex, scanWorker };
    console.log('[safety] scanners: listing, image, document, review (Kafka safety.scan.requested)');
  } catch (err) {
    setScanRequester(null);
    scanWorker?.stop();
    scanWorker = null;
    console.error(`[safety] scanners FAILED TO START — writes are not scanned: ${err.message}`);
  }
} else {
  console.log('[safety] scanners disabled');
}

// Fairness audits (phase e): free in-process due-check every 6 h, weekly windows, no LLM; SAFETY_FAIRNESS_AUDITS=false disables.
// The first tick is 10 min after boot (it stores an audit if none exists): run `npm run safety:fairness` before it, or --dry-run.
// The scheduler never throws into the gateway and stops itself (one warning) when migration 021 is absent.
if (process.env.SAFETY_FAIRNESS_AUDITS !== 'false' && getSafetyRuntime()) {
  const fairnessStore = governanceFor(getSafetyRuntime()).fairnessStore;
  startFairnessAudits({ store: fairnessStore, scope: 'marketplace', run: () => runFairnessAudit({ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler', scope: 'marketplace' }) });
  startFairnessAudits({ store: fairnessStore, scope: 'ato', run: () => runFairnessAudit({ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler', scope: 'ato' }) });
  startFairnessAudits({ store: fairnessStore, scope: 'payments', run: () => runFairnessAudit({ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler', scope: 'payments' }) });
  startFairnessAudits({ store: fairnessStore, scope: 'kya', run: () => runFairnessAudit({ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler', scope: 'kya' }) });
  console.log('[safety] fairness audits: weekly windows (marketplace, ATO, payments and KYA scopes), checked every 6 h');
}

// ATO-1 identity signals (docs/superpowers/specs/2026-12-12-ato-design.md): Kafka auth.events ingestion + deterministic
// scoring. Never blocks boot: Kafka down, ATO_INGESTION=false or migration 022 missing -> ingestion OFF with a reason
// on GET /api/ato/security/status. ATO-2 prevention (kill chain -> rules -> executor) starts after ingestion with the
// policy modes, kill switch (real SafetyControls) and audit read live from the safety runtime; every ATO policy starts
// in shadow, so only would-have records are written. ATO_PREVENTION=false or migration 023 missing -> prevention OFF.
// ATO-3: seller notifications (SMTP, Mailpit by default; ATO_NOTIFICATIONS=false or migration 024 missing -> OFF) and analyst
// recovery (ATO_RECOVERY=false -> OFF) with the simulated identity verifier injected here (simulated identities only;
// ATO_RECOVERY_SIM_VERIFIER=false -> analyst attestation), so boot never reaches the ground-truth module.
const createAtoRecoveryVerifier = ({ getDb }) => createSimulatedIdentityVerifier({ getDb, seed: Number(process.env.ATO_SIMULATOR_WORLD_SEED) || 0 });
await startAtoServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime, getReviewAgent: getATODetectionAgent, startSchedule: startAtoSimulatorSchedule, runTick: runScheduledTick, createVerifier: createAtoRecoveryVerifier });   // schedule off unless ATO_SIMULATOR_SCHEDULE=true
// Payments P1 (docs/superpowers/specs/2026-12-16-payments-risk-design.md): Kafka payments.checkout + payments.issuer ingestion
// with deterministic checkout scoring. Never blocks boot: PAYMENTS_HASH_KEY missing, Kafka down, PAYMENTS_INGESTION=false or
// migration 026 missing -> ingestion OFF with a code on GET /api/payments/risk/status. Registers no policy (P2).
// P2: prevention (PAYMENTS_PACK modes from the registry, real SafetyControls; shadow writes would-have records only;
// PAYMENTS_PREVENTION=false or migration 027 missing -> OFF). The grey-zone agent runs only with PAYMENTS_AGENT_REVIEW=true.
// P3: disputes (Kafka payments.disputes, deadline sweep, ledger postings, ATO funds_lost mirror; PAYMENTS_DISPUTES=false or migration 028 missing -> OFF). The representment drafter runs only with PAYMENTS_DISPUTE_DRAFTER=true.
// KYA K2: a checkout with an agentRequestRef asks KYA for its trust result (KYA starts after Payments: read per call).
// K4: a dispute on an agent's purchase asks KYA for its evidence; while KYA is off or starting the port throws, and Payments tries again.
await startPaymentsServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime, getAgentTrust: (q) => getKyaRuntime()?.agentTrust?.resolve(q) ?? null, agentEvidence: createAgentEvidencePort({ getRuntime: getKyaRuntime }), createIssuerDecider: createSimulatedIssuerDecider });
// Know Your Agent K1 (docs/superpowers/specs/2026-12-19-know-your-agent-design.md): operator registry, agent keys, signed
// agent ingress (RFC 9421-shaped Ed25519, Redis replay store), principal-signed mandates, private kya.* topics and the KYA
// ingestion monitor. Never blocks boot: KYA_HASH_KEY missing / malformed or migration 030 missing -> KYA OFF with a code on
// GET /api/kya/status. Payments reads its trust results (getAgentTrust above). The ingress is OFF unless KYA_INGRESS_ENABLED=true.
// K4: its liability cases read Payments' disputes through the reader (KYA_LIABILITY=false or migration 033 missing -> only they are OFF).
await startKyaServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime, disputeReader: createAgentDisputeReader({ getDb: getDbOps }) });

// Observability
app.use('/api/observability', observabilityRouter);

// Analytics
app.use('/api/analytics', analyticsRouter);

// Active Learning
app.get('/api/active-learning/stats', async (req, res) => {
  try {
    const { getActiveLearningManager } = await import('../agents/core/active-learning.js');
    res.json({ success: true, data: getActiveLearningManager().getStats() });
  } catch (e) {
    res.json({ success: true, data: { error: e.message } });
  }
});
app.post('/api/active-learning/configure', async (req, res) => {
  try {
    const { getActiveLearningManager } = await import('../agents/core/active-learning.js');
    getActiveLearningManager().configure(req.body);
    res.json({ success: true, data: getActiveLearningManager().getStats() });
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

// Case Queue
app.use('/api/cases', caseQueueRouter);

// Streaming Engine
app.use('/api/streaming', streamingRouter);

// Graph Database
app.use('/api/graph', graphRouter);

// Autonomous Agents
app.use('/api/agents/cross-domain', crossDomainRouter);
app.use('/api/agents/policy-evolution', policyEvolutionRouter);
app.use('/api/agents/payout-risk', payoutRiskRouter);
app.use('/api/agents/listing-intelligence', listingIntelligenceRouter);
app.use('/api/agents/profile-mutation', profileMutationRouter);
app.use('/api/agents/returns-abuse', returnsAbuseRouter);
app.use('/api/agents/rule-optimization', ruleOptimizationRouter);

// Growth & Engagement Platform
import growthRoutes from '../services/growth-platform/api/growth-routes.js';
app.use('/api/growth', growthRoutes);

// Training Lab
import trainingLabRoutes from '../services/training-lab/api/training-lab-routes.js';
app.use('/api/training-lab', trainingLabRoutes);

// Seed default RL environments
try {
  const { getEnvironmentBuilder } = await import('../services/training-lab/environments/environment-builder.js');
  const builder = getEnvironmentBuilder();
  builder.create({ envId: 'ENV-FRAUD-INVESTIGATION', name: 'Fraud Investigation', domain: 'fraud_investigation', difficulty: 'MEDIUM', description: 'Investigate potential fraud cases — gather evidence, assess risk, make decisions' });
  builder.create({ envId: 'ENV-CREDIT-UNDERWRITING', name: 'Credit Underwriting', domain: 'credit_underwriting', difficulty: 'MEDIUM', description: 'Evaluate credit applications — check financials, assess risk, set credit limits' });
  builder.create({ envId: 'ENV-SELLER-ONBOARDING', name: 'Seller Onboarding', domain: 'seller_onboarding', difficulty: 'EASY', description: 'Process seller applications — verify identity, check compliance, approve or reject' });
  builder.create({ envId: 'ENV-PAYMENT-PROCESSING', name: 'Payment Processing', domain: 'payment_processing', difficulty: 'HARD', description: 'Authorize payments — check fraud signals, apply rules, decide in real-time' });
  console.log('Seeded 4 RL environments');
} catch (e) { console.warn('RL environment seeding failed:', e.message); }

// ============================================================================
// METRICS & DASHBOARD ENDPOINTS
// ============================================================================

// Get current platform metrics
app.get('/api/metrics', (req, res) => {
  const metrics = generateMetricsSnapshot();
  res.json({ success: true, data: metrics });
});

// Get metrics history
app.get('/api/metrics/history', (req, res) => {
  const { hours = 24 } = req.query;
  const history = [];

  for (let i = parseInt(hours) - 1; i >= 0; i--) {
    const snapshot = generateMetricsSnapshot();
    snapshot.timestamp = new Date(Date.now() - i * 60 * 60 * 1000).toISOString();
    history.push(snapshot);
  }

  res.json({ success: true, data: history });
});

// Get platform architecture overview
app.get('/api/architecture', (req, res) => {
  res.json({
    success: true,
    data: {
      layers: [
        {
          id: 'data',
          name: 'Data Foundation',
          description: 'Real-time data ingestion & feature engineering',
          services: ['ingestion', 'processing', 'catalog', 'query-federation'],
          capabilities: ['Real-time streaming', 'Batch processing', 'Feature store', 'Data lineage'],
          stats: {
            dataSources: 47,
            features: 2840,
            latency: '< 5ms'
          }
        },
        {
          id: 'ml',
          name: 'ML Models',
          description: 'Ensemble of specialized detection models',
          services: ['training', 'inference', 'monitoring', 'governance'],
          capabilities: ['Model training', 'Real-time inference', 'Drift detection', 'Model registry'],
          stats: {
            models: 15,
            accuracy: '98.7%',
            retraining: 'Hourly'
          }
        },
        {
          id: 'engine',
          name: 'Decision Engine',
          description: 'Rules engine with ML score aggregation',
          services: ['rules', 'execution'],
          capabilities: ['Rule management', 'Real-time evaluation', 'Action routing', 'Audit trail'],
          stats: {
            rules: 50,
            decisions: '< 50ms',
            uptime: '99.99%'
          }
        },
        {
          id: 'experiment',
          name: 'Experimentation',
          description: 'A/B testing and model performance tracking',
          services: ['ab-testing', 'simulation'],
          capabilities: ['Shadow mode', 'Champion/Challenger', 'Threshold testing', 'Impact analysis'],
          stats: {
            experiments: 12,
            simulations: 'Unlimited',
            rolloutControl: '100%'
          }
        }
      ],
      businessServices: [
        { id: 'onboarding', name: 'Seller Onboarding', endpoint: '/api/onboarding' },
        { id: 'ato', name: 'Account Takeover Prevention', endpoint: '/api/ato' },
        { id: 'payout', name: 'Seller Payout', endpoint: '/api/payout' },
        { id: 'listing', name: 'Listing Management', endpoint: '/api/listing' },
        { id: 'shipping', name: 'Shipping & Fulfillment', endpoint: '/api/shipping' }
      ]
    }
  });
});

// ============================================================================
// WEBSOCKET FOR REAL-TIME UPDATES (Enhanced with Event System)
// ============================================================================

import { getWebSocketManager } from './websocket/ws-manager.js';
import { getEventBus, EVENT_TYPES } from './websocket/event-bus.js';
import { getTransactionPipeline } from './websocket/transaction-pipeline.js';
import { handleMessage } from './websocket/message-handlers.js';

const wsManager = getWebSocketManager();
const eventBus = getEventBus();
const transactionPipeline = getTransactionPipeline();

// Wire pipeline to streaming engine
setStreamEngine(streamEngine);

wss.on('connection', (ws, req) => {
  // Register client with WebSocket manager
  const client = wsManager.addClient(ws, req);

  // Handle incoming messages
  ws.on('message', async (data) => {
    try {
      await handleMessage(ws, data.toString(), client.id);
    } catch (error) {
      console.error('Message handling error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: error.message,
        timestamp: new Date().toISOString()
      }));
    }
  });

  ws.on('close', () => {
    wsManager.removeClient(client.id);
  });

  ws.on('error', (error) => {
    console.error('WebSocket error:', error);
    wsManager.removeClient(client.id);
  });
});

// Start the transaction pipeline for real-time events
transactionPipeline.start();

// Forward ALL events from event bus to WebSocket clients
// Centralized here to avoid singleton mismatch between agent modules and WS manager
eventBus.subscribe('*', (event) => {
  wsManager._routeEventToClients(event);
});

// Persist agent:* events to database for full flow retrieval after restart
import { getEventPersister } from '../agents/core/event-persister.js';
getEventPersister().start(eventBus);

// Start analytics ingestion bridge (buffers events → analytics backend)
import { getAnalyticsIngestionBridge } from '../agents/core/analytics-ingestion-bridge.js';
getAnalyticsIngestionBridge().start(eventBus);

// Start active learning manager (creates cases for human review on uncertain decisions)
import { getActiveLearningManager } from '../agents/core/active-learning.js';
getActiveLearningManager().start();

// Broadcast function for backward compatibility
function broadcast(data) {
  wsManager.broadcast(data);
}

// Legacy endpoints - keep for backward compatibility
// These are now handled by the transaction pipeline, but we emit legacy events too
setInterval(() => {
  if (wsManager.getConnectedClients().length > 0) {
    // The transaction pipeline handles this now
    // But emit a legacy 'transaction' event for older clients
    const transaction = generateTransaction();
    const decisions = ['APPROVED', 'APPROVED', 'APPROVED', 'APPROVED', 'BLOCKED', 'REVIEW'];
    transaction.decision = decisions[Math.floor(Math.random() * decisions.length)];

    // This goes to all clients regardless of subscription (legacy behavior)
    broadcast({
      type: 'transaction',
      data: transaction,
      timestamp: new Date().toISOString()
    });
  }
}, 3000); // Reduced frequency since pipeline also sends transactions

// Legacy metrics broadcast
setInterval(() => {
  if (wsManager.getConnectedClients().length > 0) {
    const metrics = generateMetricsSnapshot();
    broadcast({
      type: 'metrics',
      data: metrics,
      timestamp: new Date().toISOString()
    });
  }
}, 5000);

// ============================================================================
// ERROR HANDLING
// ============================================================================

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found',
    path: req.path
  });
});

// Global error handler
app.use((err, req, res, _next) => {
  console.error('Error:', err);
  res.status(500).json({
    success: false,
    error: err.message || 'Internal server error'
  });
});

// ============================================================================
// START SERVER
// ============================================================================

// Graceful shutdown for autonomous agents
process.on('SIGTERM', async () => {
  console.log('Shutting down autonomous agents...');
  crossDomainAgent.stop();
  policyEvolutionAgent.stop();
  payoutRiskAgent.stop();
  listingIntelligenceAgent.stop();
  profileMutationAgent.stop();
  returnsAbuseAgent.stop();
  scanWorker?.stop();
  await stopAtoServices();   // bounded (5 s): stops the simulator schedule, waits for an in-flight auth.events batch, then releases the consumer
  await stopPaymentsServices();   // bounded (5 s): waits for an in-flight batch, then releases both consumers
  await stopKyaServices();   // bounded (5 s): stops the KYA monitor
  server.close(() => process.exit(0));
});

server.listen(PORT, () => {
  console.log(`
╔═══════════════════════════════════════════════════════════════╗
║                                                               ║
║   🛡️  FRAUD DETECTION PLATFORM                                ║
║                                                               ║
║   API Gateway running on http://localhost:${PORT}              ║
║   WebSocket available at ws://localhost:${PORT}/ws             ║
║                                                               ║
║   Services:                                                   ║
║   • Seller Onboarding    /api/onboarding                      ║
║   • Account Takeover     /api/ato                             ║
║   • Seller Payout        /api/payout                          ║
║   • Seller Listing       /api/listing                         ║
║   • Seller Shipping      /api/shipping                        ║
║   • Data Ingestion       /api/data/ingestion                  ║
║   • Data Catalog         /api/data/catalog                    ║
║   • Query Federation     /api/data/query                      ║
║   • ML Inference         /api/ml/inference                    ║
║   • ML Governance        /api/ml/governance                   ║
║   • ML Monitoring        /api/ml/monitoring                   ║
║   • Rules Engine         /api/rules                           ║
║   • Decision Engine      /api/decisions                       ║
║   • Experiments          /api/experiments                     ║
║   • Simulation           /api/simulation                      ║
║   • Risk Profile       /api/risk-profile                    ║
║   • Observability       /api/observability                   ║
║   • Case Queue          /api/cases                           ║
║   • Account Setup      /api/account-setup                ║
║   • Item Setup         /api/item-setup                   ║
║   • Pricing            /api/pricing                      ║
║   • Profile Updates    /api/profile-updates              ║
║   • Returns            /api/returns                      ║
║   • Streaming Engine   /api/streaming                    ║
║   • Graph Database     /api/graph                        ║
║   • Cross-Domain Agent /api/agents/cross-domain          ║
║   • Policy Evolution   /api/agents/policy-evolution      ║
║                                                               ║
╚═══════════════════════════════════════════════════════════════╝
  `);

  // Seed data connectors (fire-and-forget)
  seedConnectors().catch(err => console.warn('Connector seeding failed:', err.message));

  // Fire-and-forget: sync local prompts to Langfuse for version management
  import('../agents/core/langfuse-prompt-manager.js')
    .then(({ getLangfusePromptManager }) => {
      getLangfusePromptManager().syncToLangfuse()
        .then(result => console.log(`Langfuse prompt sync: ${result.synced} prompts synced`))
        .catch(err => console.warn('Langfuse prompt sync failed:', err.message));
    })
    .catch(() => {});

  // Autonomous agents — disabled on startup to avoid LLM rate limit exhaustion.
  // Start them manually via their /api/agents/*/status endpoints or enable below.
  // When using OpenAI (paid API), these 6 agents firing simultaneously will
  // consume rate limit quota and block interactive requests.
  const AUTOSTART_AUTONOMOUS_AGENTS = process.env.AUTOSTART_AGENTS === 'true';
  setTimeout(() => {
    if (!AUTOSTART_AUTONOMOUS_AGENTS) {
      console.log('Autonomous agents registered but NOT auto-started (set AUTOSTART_AGENTS=true to enable)');
    }

    if (AUTOSTART_AUTONOMOUS_AGENTS) {
    // CrossDomainCorrelationAgent — 6h fraud ring detection scans
    try {
      crossDomainAgent.start();
      console.log('CrossDomainCorrelationAgent auto-started (6h scan interval)');
    } catch (err) {
      console.error('Failed to auto-start CrossDomainCorrelationAgent:', err.message);
    }

    // PolicyEvolutionAgent — 30min policy effectiveness monitoring
    try {
      policyEvolutionAgent.start();
      console.log('PolicyEvolutionAgent auto-started (30m scan interval)');
    } catch (err) {
      console.error('Failed to auto-start PolicyEvolutionAgent:', err.message);
    }

    // PayoutRiskAgent — 10min payout fraud scan loop
    try {
      payoutRiskAgent.start();
      console.log('PayoutRiskAgent auto-started (10m scan interval)');
    } catch (err) {
      console.error('Failed to auto-start PayoutRiskAgent:', err.message);
    }

    // ListingIntelligenceAgent — 15min listing scan loop
    try {
      listingIntelligenceAgent.start();
      console.log('ListingIntelligenceAgent auto-started (15m scan interval)');
    } catch (err) {
      console.error('Failed to auto-start ListingIntelligenceAgent:', err.message);
    }

    // ProfileMutationAgent — 10min profile change scan loop
    try {
      profileMutationAgent.start();
      console.log('ProfileMutationAgent auto-started (10m scan interval)');
    } catch (err) {
      console.error('Failed to auto-start ProfileMutationAgent:', err.message);
    }

    // ReturnsAbuseAgent — 20min returns abuse scan loop
    try {
      returnsAbuseAgent.start();
      console.log('ReturnsAbuseAgent auto-started (20m scan interval)');
    } catch (err) {
      console.error('Failed to auto-start ReturnsAbuseAgent:', err.message);
    }

    // RuleOptimizationAgent — nightly rule performance analysis (24h interval)
    // Extends BaseAgent (not AutonomousAgent), so we schedule it with setInterval
    const RULE_OPT_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
    const runRuleOptimization = async () => {
      try {
        const input = { mode: 'scheduled', timestamp: new Date().toISOString() };
        await ruleOptimizationAgent.reason(input);
        console.log('RuleOptimizationAgent scheduled run completed');
      } catch (err) {
        console.error('RuleOptimizationAgent scheduled run failed:', err.message);
      }
    };
    setInterval(runRuleOptimization, RULE_OPT_INTERVAL_MS);
    console.log('RuleOptimizationAgent scheduled (24h interval, first run in 24h)');
    } // end AUTOSTART_AUTONOMOUS_AGENTS
  }, 5000); // 5s delay ensures event bus + DB are ready
});

export default app;
