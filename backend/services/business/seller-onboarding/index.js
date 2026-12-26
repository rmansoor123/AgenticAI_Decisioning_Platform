import express from 'express';
import { db_ops } from '../../../shared/common/database.js';
import { withoutLinkAssessment } from '../../../shared/common/seller-view.js';
import { generateSeller } from '../../../shared/synthetic-data/generators.js';
import { sellerOnboarding } from '../../../agents/index.js';
import { getAgentSafetyHooks } from '../../../agents/core/safety/index.js';
import { createTestSellersWithConnections } from './test-connections.js';
import { afterRun, decisionToStore, factorsToStore, fromCaller, marksOf, policiesToStore, reasoningToStore, rememberBlock, STATUS_OF, toAnnounce, wasBlocked } from './decision-to-store.js';
import { verifyIdWorkflow } from './id-verification.js';
import { emitRiskEvent } from '../../risk-profile/emit-event.js';
import { afterIdVerification, preserveSafetyState, applyDocumentFailure, isBlockedIdDocument, requestScanSafely } from '../../trust-safety/scanners/scan-hooks.js';
import { recordHonestAssessment } from '../../seller-risk/record.js';
import { recordLinkAssessment, saveAtSignUp } from '../../seller-risk/links/record.js';
import { duplicateFinder, runOf } from '../../seller-risk/assess.js';
import { honestAssessmentView } from '../../seller-risk/view.js';
import { sellerVerification } from '../../seller-risk/verification/boot.js';
import { resolvePaymentsHashKey } from '../../payments/hash-key.js';
import { linkedSellersView } from '../../seller-risk/linked-view.js';
import { createLinkStore } from '../../seller-risk/links/store.js';
import { recordReviewPriority } from '../../seller-risk/detection/record.js';
import { sellersToReview } from '../../seller-risk/detection/review-list.js';
import { reviewPriorityView } from '../../seller-risk/detection/view.js';
import { screenWatchlistFree } from '../../../agents/tools/free-apis.js';

const router = express.Router();

// Get all sellers with pagination and filters
router.get('/sellers', async (req, res) => {
  try {
    const { limit = 50, offset = 0, status, riskTier, country } = req.query;

    let sellers = await db_ops.getAll('sellers', parseInt(limit), parseInt(offset));
    sellers = sellers.map(s => s.data);

    // Apply filters
    if (status) {
      sellers = sellers.filter(s => s.status === status);
    }
    if (riskTier) {
      sellers = sellers.filter(s => s.riskTier === riskTier);
    }
    if (country) {
      sellers = sellers.filter(s => s.country === country);
    }

    res.json({
      success: true,
      data: sellers.map(withoutLinkAssessment),
      pagination: {
        limit: parseInt(limit),
        offset: parseInt(offset),
        total: await db_ops.count('sellers')
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get seller by ID
router.get('/sellers/:sellerId', async (req, res) => {
  try {
    const seller = await db_ops.getById('sellers', 'seller_id', req.params.sellerId);
    if (!seller) {
      return res.status(404).json({ success: false, error: 'Seller not found' });
    }
    res.json({ success: true, data: withoutLinkAssessment(seller.data) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// The honest assessment beside the decision that takes effect, the linked sellers with the status they have now, and the checks by outside services; for the seller page
router.get('/sellers/:sellerId/honest-assessment', async (req, res) => {
  try {
    const seller = await db_ops.getById('sellers', 'seller_id', req.params.sellerId);
    if (!seller) {
      return res.status(404).json({ success: false, error: 'Seller not found' });
    }
    const [linked, verification] = await Promise.all([linkedSellersView(seller.data, createLinkStore({ db: db_ops })), sellerVerification.viewOf({ ...seller.data, sellerId: req.params.sellerId })]);
    const { secret: key } = resolvePaymentsHashKey();
    const priority = reviewPriorityView(seller.data, { key });
    res.json({ success: true, data: { ...honestAssessmentView(seller.data, { key }), ...(linked && { linked }), ...(verification && { verification }), ...(priority && { priority }) } });
  } catch {
    // a database message can carry values of the seller
    res.status(500).json({ success: false, error: 'The seller could not be read.' });
  }
});

// The sellers that wait for a person, earliest sign-up first, each with its review priority; for the list on the onboarding page
router.get('/sellers-to-review', async (_req, res) => {
  try {
    res.json({ success: true, data: await sellersToReview({ db: db_ops, key: resolvePaymentsHashKey().secret }) });
  } catch {
    res.status(500).json({ success: false, error: 'The list could not be read.' });
  }
});

// Create new seller (onboarding) - Now uses Agentic AI
router.post('/sellers', async (req, res) => {
  try {
    // Use submitted form data if it has meaningful fields, otherwise generate synthetic
    const hasFormData = req.body.businessName || req.body.email || req.body.sellerId;
    const sellerData = hasFormData ? fromCaller(req.body) : generateSeller();
    const sellerId = sellerData.sellerId || `SLR-${Date.now().toString(36).toUpperCase()}`;
    sellerData.sellerId = sellerId;

    // Map underscore-prefixed pre-qualification flags from frontend
    if (sellerData._kycVerified) sellerData.kycVerified = true;
    if (sellerData._bankVerified) sellerData.bankVerified = true;
    if (sellerData._idVerification) sellerData.idVerification = sellerData._idVerification;

    // Include ID verification results if available
    if (req.body.idVerification || sellerData.idVerification) {
      const idVerif = req.body.idVerification || sellerData.idVerification;
      sellerData.idVerification = idVerif;
      // Auto-fill from extracted data if not already provided
      if (idVerif.extractedData) {
        const extracted = idVerif.extractedData;
        sellerData.documentType = sellerData.documentType || extracted.documentType;
        sellerData.documentNumber = sellerData.documentNumber || extracted.documentNumber;
        sellerData.address = sellerData.address || extracted.address;
        sellerData.country = sellerData.country || extracted.country;
        // Mark as KYC verified if ID verification passed
        if (idVerif.isValid) {
          sellerData.kycVerified = true;
        }
      }
    }

    // Generate correlation ID for event scoping
    const correlationId = 'ONB-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();

    // Store seller immediately with EVALUATING status
    sellerData.status = 'EVALUATING';
    // Safety state survives a re-submit: a stored document failure is re-imposed, and an ID image
    // the document scan already blocked (scanned under its TEMP- seller id) fails KYC here.
    const startedAt = Date.now();
    const existingSeller = (await db_ops.getById('sellers', 'seller_id', sellerId))?.data;
    Object.assign(sellerData, preserveSafetyState('seller', existingSeller, sellerData));
    if (wasBlocked(existingSeller)) sellerData.blockedBefore = true; // the row is overwritten below
    if (existingSeller?.statusHistory) sellerData.statusHistory = existingSeller.statusHistory;
    const linkedIdDocument = sellerData.idVerification?.savedImageIds?.idDocument;
    if (linkedIdDocument && isBlockedIdDocument((await db_ops.getById('seller_images', 'image_id', linkedIdDocument))?.data)) {
      Object.assign(sellerData, applyDocumentFailure(sellerData));
    }
    await db_ops.insert('sellers', 'seller_id', sellerId, { ...sellerData, ...marksOf(existingSeller) });
    // beside the process: two sign-ups at a time find each other, whichever ends first
    void saveAtSignUp({ db: db_ops, sellerId, before: existingSeller });

    // Update image seller_id references if images were saved with temp ID
    if (sellerData.idVerification?.savedImageIds) {
      const { selfie, idDocument } = sellerData.idVerification.savedImageIds;
      if (selfie) {
        const selfieImg = await db_ops.getById('seller_images', 'image_id', selfie);
        if (selfieImg && selfieImg.data.sellerId?.startsWith('TEMP-')) {
          await db_ops.update('seller_images', 'image_id', selfie, preserveSafetyState('image', selfieImg.data, { ...selfieImg.data, sellerId }));
        }
      }
      if (idDocument) {
        const idImg = await db_ops.getById('seller_images', 'image_id', idDocument);
        if (idImg && idImg.data.sellerId?.startsWith('TEMP-')) {
          await db_ops.update('seller_images', 'image_id', idDocument, preserveSafetyState('image', idImg.data, { ...idImg.data, sellerId }));
          // The first document scan ran under the TEMP- id with no seller row to cross-check:
          // rescan now that the declared data exists.
          requestScanSafely({ checkpoint: 'document', targetId: idDocument, sellerId, reason: 'seller_linked' });
        }
      }
    }

    // Return immediately — agent runs in background, events stream via WebSocket
    res.status(202).json({
      success: true,
      correlationId,
      sellerId,
      status: 'EVALUATING',
      message: 'Agent evaluation started. Watch the Agent Flow panel for real-time progress.'
    });

    // Ingest onboarding event into streaming pipeline (Kafka-style)
    try {
      const { getStreamingBackend } = await import('../../../streaming/streaming-factory.js');
      const engine = await getStreamingBackend();
      engine.produce('onboarding.received', sellerId, {
        type: 'seller_onboarding',
        sellerId,
        correlationId,
        businessName: sellerData.businessName,
        country: sellerData.country,
        businessCategory: sellerData.businessCategory,
        email: sellerData.email,
        timestamp: new Date().toISOString(),
        source: 'onboarding-service'
      });
    } catch (_) { /* streaming ingestion is best-effort */ }

    // Fire-and-forget: run agent pipeline asynchronously
    console.log(`[Onboarding Agent] Evaluating seller: ${sellerId} (correlation: ${correlationId})`);
    sellerOnboarding.evaluateSeller(sellerId, sellerData, { _correlationId: correlationId })
      .then(async agentResult => {
        // What was applied meanwhile is kept: a document failure, a block, and the activation by a person.
        const current = (await db_ops.getById('sellers', 'seller_id', sellerId))?.data;
        const blocked = wasBlocked(sellerData) || wasBlocked(current);
        const decision = decisionToStore(agentResult, { blocked });
        const riskAssessment = {
          riskScore: agentResult.result?.overallRisk?.score || 50,
          signals: factorsToStore(agentResult, { blocked }),
          decision: decision.action,
          confidence: decision.confidence,
          reasoning: reasoningToStore(agentResult, decision),
          ...policiesToStore(agentResult),
          evaluatedAt: new Date().toISOString(),
          agentEvaluation: {
            agentId: sellerOnboarding.agentId,
            agentName: sellerOnboarding.name,
            evidenceGathered: agentResult.result?.evidence?.length || 0,
            riskFactors: agentResult.result?.riskFactors?.length || 0,
            chainOfThought: (() => {
              try { return JSON.parse(JSON.stringify(agentResult.chainOfThought || [])); }
              catch { return []; }
            })()
          }
        };

        // Update seller with final decision
        const updatedData = afterRun(sellerData, current, { ...sellerData, onboardingRiskAssessment: riskAssessment, status: STATUS_OF[decision.action] }, startedAt);
        await db_ops.update('sellers', 'seller_id', sellerId, preserveSafetyState('seller', current, updatedData));

        // Emit risk events
        emitRiskEvent({
          sellerId, domain: 'onboarding', eventType: 'ONBOARDING_RISK_ASSESSMENT',
          riskScore: riskAssessment.riskScore || 0,
          metadata: { decision: decision.action, confidence: decision.confidence }
        });
        if (!sellerData.kycVerified) {
          emitRiskEvent({ sellerId, domain: 'onboarding', eventType: 'KYC_FAILED', riskScore: 40, metadata: {} });
        }
        if (!sellerData.bankVerified) {
          emitRiskEvent({ sellerId, domain: 'onboarding', eventType: 'BANK_VERIFICATION_FAILED', riskScore: 30, metadata: {} });
        }
        if (updatedData.status === 'BLOCKED') {
          emitRiskEvent({ sellerId, domain: 'onboarding', eventType: 'SELLER_BLOCKED', riskScore: 80, metadata: { reason: decision.reason } });
        }

        // Emit completion event with decision (so frontend knows agent is done)
        try {
          import('../../../gateway/websocket/event-bus.js').then(({ getEventBus }) => {
            const bus = getEventBus();
            bus.publish('agent:decision:complete', {
              correlationId,
              sellerId,
              ...toAnnounce(decision, updatedData.status, decision.reason || agentResult.result?.reasoning),
              confidence: decision.confidence,
              riskScore: riskAssessment.riskScore,
              timestamp: new Date().toISOString()
            });
          }).catch(() => {});
        } catch { /* ignored: best effort */ }

        // Fire-and-forget evaluation via Python eval service
        try {
          const evalInterval = parseInt(process.env.EVAL_INTERVAL || '5');
          if (!global._evalCounter) global._evalCounter = 0;
          global._evalCounter++;
          if (global._evalCounter % evalInterval === 0) {
            const evalServiceUrl = process.env.EVAL_SERVICE_URL || 'http://localhost:8000';
            const cot = riskAssessment.agentEvaluation?.chainOfThought;
            const cotSteps = Array.isArray(cot) ? cot : (cot?.steps || []);
            fetch(`${evalServiceUrl}/evaluate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                query: `Evaluate seller: ${sellerData.businessName || 'Unknown'} (${sellerData.businessCategory || 'Unknown'}) from ${sellerData.country || 'Unknown'}`,
                retrieved_contexts: cotSteps.map(s => s.content || JSON.stringify(s)).slice(0, 5),
                agent_response: `Decision: ${decision.action || 'UNKNOWN'}. Risk Score: ${riskAssessment.riskScore || 0}. ${agentResult.result?.reasoning || ''}`,
                ground_truth: null,
                use_case: 'onboarding_decision',
                agent_id: 'seller-onboarding-agent',
              }),
            }).catch(() => {});
          }
        } catch (_) { /* best-effort eval */ }

        // Record experiment outcome if active
        if (agentResult.result?._platformSignals?.experimentVariant) {
          const exp = agentResult.result._platformSignals.experimentVariant;
          try {
            await db_ops.run(
              'INSERT INTO experiment_events (event_id, experiment_id, entity_id, variant, event_type, value, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              [`EVT-${Date.now().toString(36).toUpperCase()}`, exp.experimentId, sellerId, exp.variant,
               'onboarding_decision', riskAssessment.riskScore || 0,
               JSON.stringify({ decision: decision.action, confidence: decision.confidence }),
               new Date().toISOString()]
            );
          } catch (_) { /* best-effort */ }
        }

        // Beside the decision, which is stored and announced by now: nobody waits for these three and they never throw.
        const { assessed: links, stored: linksStored } = recordLinkAssessment({ db: db_ops, sellerId, before: existingSeller });
        const honestStored = recordHonestAssessment({
          ...sellerVerification.forAssessment(sellerData), db: db_ops, links, sellerId, sellerData, ...runOf(agentResult), evaluatedAt: riskAssessment.evaluatedAt,
          screenPerson: (name) => screenWatchlistFree({ name }), findDuplicates: duplicateFinder(db_ops), now: Date.now,
          resolveRefs: (data) => getAgentSafetyHooks()?.refStore?.resolveDeep(data).value
        });
        void recordReviewPriority({ db: db_ops, sellerId, after: [linksStored, honestStored] });

        console.log(`[Onboarding Agent] Completed: ${sellerId} → ${decision.action} (${(decision.confidence * 100).toFixed(0)}%)`);
      })
      .catch(async error => {
        console.error(`[Onboarding Agent] Error evaluating ${sellerId}:`, error.message);
        // Update seller status to reflect failure
        const current = (await db_ops.getById('sellers', 'seller_id', sellerId))?.data;
        const failed = afterRun(sellerData, current, { ...sellerData, status: 'EVALUATION_FAILED', error: error.message }, startedAt);
        await db_ops.update('sellers', 'seller_id', sellerId, preserveSafetyState('seller', current, failed));
        // Emit error event
        try {
          import('../../../gateway/websocket/event-bus.js').then(({ getEventBus }) => {
            const bus = getEventBus();
            bus.publish('agent:decision:error', {
              correlationId,
              sellerId,
              status: failed.status,
              error: error.message,
              timestamp: new Date().toISOString()
            });
          }).catch(() => {});
        } catch { /* ignored: best effort */ }
        // the details are known also when the evaluation failed
        recordLinkAssessment({ db: db_ops, sellerId, before: existingSeller });
      });
  } catch (error) {
    console.error('Onboarding error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update seller
router.put('/sellers/:sellerId', async (req, res) => {
  try {
    const existing = await db_ops.getById('sellers', 'seller_id', req.params.sellerId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Seller not found' });
    }

    // A body-merge edit cannot lift a document failure (only the explicit status PATCH is an override).
    const updated = preserveSafetyState('seller', existing.data, rememberBlock(existing.data, { ...existing.data, ...fromCaller(req.body), updatedAt: new Date().toISOString() }));
    await db_ops.update('sellers', 'seller_id', req.params.sellerId, updated);

    res.json({ success: true, data: withoutLinkAssessment(updated) });
    // beside the process, and only when a compared detail was altered
    const { stored: linksStored } = recordLinkAssessment({ db: db_ops, sellerId: req.params.sellerId, before: existing.data, after: updated });
    void recordReviewPriority({ db: db_ops, sellerId: req.params.sellerId, after: [linksStored] });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update seller status
router.patch('/sellers/:sellerId/status', async (req, res) => {
  try {
    const { status, reason } = req.body;
    const existing = await db_ops.getById('sellers', 'seller_id', req.params.sellerId);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Seller not found' });
    }

    // A human status change is an override (forceFields: false) but keeps the safety record.
    // Only a person who activates the seller lifts an earlier block.
    const updated = preserveSafetyState('seller', existing.data, rememberBlock(existing.data, {
      ...existing.data,
      status,
      statusHistory: [
        ...(existing.data.statusHistory || []),
        { from: existing.data.status, to: status, reason, timestamp: new Date().toISOString() }
      ],
      updatedAt: new Date().toISOString()
    }, { lifted: status === 'ACTIVE' }), { forceFields: false });

    await db_ops.update('sellers', 'seller_id', req.params.sellerId, updated);

    res.json({ success: true, data: withoutLinkAssessment(updated) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get seller KYC status
router.get('/sellers/:sellerId/kyc', async (req, res) => {
  try {
    const seller = await db_ops.getById('sellers', 'seller_id', req.params.sellerId);
    if (!seller) {
      return res.status(404).json({ success: false, error: 'Seller not found' });
    }

    res.json({
      success: true,
      data: {
        sellerId: seller.data.sellerId,
        kycVerified: seller.data.kycVerified,
        bankVerified: seller.data.bankVerified,
        verificationDetails: {
          identityCheck: seller.data.kycVerified ? 'PASSED' : 'PENDING',
          addressCheck: seller.data.kycVerified ? 'PASSED' : 'PENDING',
          bankAccountCheck: seller.data.bankVerified ? 'PASSED' : 'PENDING',
          sanctionsCheck: 'PASSED',
          pepCheck: 'PASSED'
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get onboarding statistics
router.get('/stats', async (req, res) => {
  try {
    const allSellers = (await db_ops.getAll('sellers', 10000, 0)).map(s => s.data);

    const stats = {
      total: allSellers.length,
      byStatus: {},
      byRiskTier: {},
      byCountry: {},
      recentOnboardings: allSellers
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, 10)
        .map(s => ({
          sellerId: s.sellerId,
          businessName: s.businessName,
          status: s.status,
          riskTier: s.riskTier,
          createdAt: s.createdAt
        }))
    };

    allSellers.forEach(s => {
      stats.byStatus[s.status] = (stats.byStatus[s.status] || 0) + 1;
      stats.byRiskTier[s.riskTier] = (stats.byRiskTier[s.riskTier] || 0) + 1;
      stats.byCountry[s.country] = (stats.byCountry[s.country] || 0) + 1;
    });

    res.json({ success: true, data: stats });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// New endpoint to get agent evaluation details
router.get('/sellers/:sellerId/agent-evaluation', async (req, res) => {
  try {
    const seller = await db_ops.getById('sellers', 'seller_id', req.params.sellerId);
    if (!seller) {
      return res.status(404).json({ success: false, error: 'Seller not found' });
    }

    const evaluation = seller.data.onboardingRiskAssessment?.agentEvaluation;
    if (!evaluation) {
      return res.status(404).json({ success: false, error: 'Agent evaluation not found' });
    }

    res.json({
      success: true,
      data: {
        sellerId: seller.data.sellerId,
        evaluation,
        riskAssessment: seller.data.onboardingRiskAssessment
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get onboarding statistics
router.get('/stats', async (req, res) => {
  try {
    const allSellers = (await db_ops.getAll('sellers', 10000, 0)).map(s => s.data);
    
    const stats = {
      total: allSellers.length,
      byStatus: {},
      byRiskTier: {},
      byDecision: {},
      recent: allSellers
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
        .slice(0, 10)
        .map(withoutLinkAssessment)
    };

    allSellers.forEach(seller => {
      // Count by status
      const status = seller.status || 'PENDING';
      stats.byStatus[status] = (stats.byStatus[status] || 0) + 1;

      // Count by risk tier
      const riskTier = seller.riskTier || 'MEDIUM';
      stats.byRiskTier[riskTier] = (stats.byRiskTier[riskTier] || 0) + 1;

      // Count by agent decision
      const decision = seller.onboardingRiskAssessment?.decision || 'PENDING';
      stats.byDecision[decision] = (stats.byDecision[decision] || 0) + 1;
    });

    res.json({ success: true, data: stats });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Create test sellers with intentional connections for network analysis
router.post('/test/connections', async (req, res) => {
  try {
    const sellers = await createTestSellersWithConnections();
    res.json({
      success: true,
      message: `Created ${sellers.length} test sellers with intentional connections`,
      data: sellers.map(s => ({
        sellerId: s.sellerId,
        businessName: s.businessName,
        email: s.email,
        phone: s.phone,
        ipAddress: s.ipAddress
      }))
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ID Verification Workflow
router.post('/id-verification', async (req, res) => {
  try {
    const { selfieImage, idImage, sellerId } = req.body;

    if (!selfieImage || !idImage) {
      return res.status(400).json({
        success: false,
        error: 'Both selfie and ID images are required'
      });
    }

    // Verify ID workflow
    const result = await verifyIdWorkflow(selfieImage, idImage);

    // Save images to database if sellerId is provided
    if (sellerId && result.success) {
      const { v4: uuidv4 } = await import('uuid');
      
      // Save selfie image
      const selfieImageId = `IMG-${uuidv4().slice(0, 8).toUpperCase()}`;
      await db_ops.insert('seller_images', 'image_id', selfieImageId, {
        sellerId,
        imageType: 'SELFIE',
        imageData: selfieImage,
        metadata: {
          workflowId: result.workflowId,
          capturedAt: new Date().toISOString(),
          verificationResult: result.assessment
        }
      });

      // Save ID image
      const idImageId = `IMG-${uuidv4().slice(0, 8).toUpperCase()}`;
      await db_ops.insert('seller_images', 'image_id', idImageId, {
        sellerId,
        imageType: 'ID_DOCUMENT',
        imageData: idImage,
        metadata: {
          workflowId: result.workflowId,
          capturedAt: new Date().toISOString(),
          verificationResult: result.assessment,
          extractedData: result.assessment?.extractedData
        }
      });

      result.savedImageIds = {
        selfie: selfieImageId,
        idDocument: idImageId
      };
      afterIdVerification({ sellerId, selfieImageId, idImageId });
    }

    res.json({
      success: result.success,
      data: result.assessment || null,
      workflowId: result.workflowId,
      steps: result.steps,
      savedImageIds: result.savedImageIds || null,
      error: result.error || null
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get seller images
router.get('/sellers/:sellerId/images', async (req, res) => {
  try {
    const { sellerId } = req.params;
    const { type } = req.query;

    // Get all images and filter
    const allImages = await db_ops.getAll('seller_images', 10000, 0);
    let images = allImages
      .map(img => img.data)
      .filter(img => {
        const imgSellerId = img.sellerId || img.seller_id;
        if (imgSellerId !== sellerId) return false;
        if (type) {
          const imgType = img.imageType || img.image_type;
          if (imgType !== type) return false;
        }
        return true;
      });

    res.json({
      success: true,
      data: images.map(img => ({
        imageId: img.image_id || img.imageId,
        imageType: img.imageType || img.image_type,
        metadata: img.metadata,
        createdAt: img.created_at || img.createdAt
        // Note: imageData is not included for security/performance
        // Use /images/:imageId endpoint to get actual image
      }))
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get specific image
router.get('/images/:imageId', async (req, res) => {
  try {
    const { imageId } = req.params;
    const image = await db_ops.getById('seller_images', 'image_id', imageId);

    if (!image) {
      return res.status(404).json({ success: false, error: 'Image not found' });
    }

    res.json({
      success: true,
      data: {
        imageId: image.data.imageId || image.data.image_id,
        sellerId: image.data.sellerId,
        imageType: image.data.imageType || image.data.image_type,
        imageData: image.data.imageData || image.data.image_data,
        metadata: image.data.metadata,
        createdAt: image.created_at
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// MCP TOOL EXECUTION ENDPOINT
// ============================================================================

// Execute a single agent tool by name (used by MCP server)
router.post('/tools/execute', async (req, res) => {
  try {
    const { toolName, params } = req.body;

    if (!toolName) {
      return res.status(400).json({ success: false, error: 'toolName is required' });
    }

    // Get the tool from the agent's registered tools (Map<name, {name, description, handler}>)
    const tool = sellerOnboarding.tools?.get(toolName);
    if (!tool) {
      return res.status(404).json({
        success: false,
        error: `Tool '${toolName}' not found`,
        availableTools: Array.from(sellerOnboarding.tools?.keys() || [])
      });
    }

    // Execute the tool handler
    // provenance is for the honest assessment inside the platform only
    const result = await tool.handler(params || {});
    if (result?.provenance) delete result.provenance;
    res.json({ success: true, toolName, result });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// List all available agent tools (used by MCP server for discovery)
router.get('/tools', async (req, res) => {
  try {
    const tools = Array.from(sellerOnboarding.tools?.entries() || []).map(([name, t]) => ({
      name,
      description: t.description
    }));
    res.json({ success: true, data: tools });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
