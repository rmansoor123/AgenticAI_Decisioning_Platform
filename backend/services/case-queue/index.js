import express from 'express';
import { randomUUID } from 'crypto';
import { db_ops } from '../../shared/common/database.js';
import { isSafetyAdmin } from '../trust-safety/api/admin-auth.js';
import { isRecoveryCase } from '../ato/constants.js';
import { isDisputeCase } from '../payments/constants.js';

const router = express.Router();

// trust_safety cases carry (PII-redacted) private buyer<->seller message text; account_security cases (ATO prevention,
// plan ATO-2 ruling 16) feed promotion evidence later, so both are admin-gated for mutations and read redacted without
// the token.
const GATED_CASE_TYPES = new Set(['trust_safety', 'account_security', 'payments_dispute']);
const isSafetyCase = (c) => GATED_CASE_TYPES.has(c?.type);
const MESSAGE_FIELDS = ['content', 'extra', 'message', 'messageBody', 'body'];
// ATO-2 final fix m13: account_security cases also lose their ids and reason codes without the token (the account id,
// the auth event id, the action id and the codes are promotion evidence, admin-only).
// ATO-3: recovery cases also lose their checklist data and reviewer ids without the token; notes (reviewer id as author +
// free text) and runId are admin-only too
const ACCOUNT_SECURITY_FIELDS = ['sellerId', 'entityId', 'actionId', 'reasonCodes', 'reasoning', 'recovery', 'firstReviewer', 'reviewers', 'resolution', 'sourceCaseId', 'sourceAppealId', 'notes', 'runId'];
// ATO-3 final fix I5: without the token account_security timestamps keep the day only (a precise open time next to the
// case id, the queue position and the counts could help single out the account under recovery).
const ACCOUNT_SECURITY_TIMES = ['createdAt', 'updatedAt', 'resolvedAt'];
// Payments P3 (plan P3 ruling 12): dispute cases lose their payments ids, amount, reason, deadline, resolution, run and
// attention codes
// without the token (open routes carry counts only); timestamps keep the day.
const PAYMENTS_DISPUTE_FIELDS = ['entityId', 'disputeId', 'checkoutId', 'merchantId', 'reasonCategory', 'amount', 'dueAt', 'resolution', 'runId', 'notes', 'reasoning', 'attention', 'attentionCodes'];
const dayOnly = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? `${v.slice(0, 10)}T00:00:00.000Z` : v ?? null);
function redactSafetyCase(c) {
  if (!isSafetyCase(c)) return c;
  const out = { ...c };
  for (const f of MESSAGE_FIELDS) delete out[f];
  if (c.type === 'account_security') {
    for (const f of ACCOUNT_SECURITY_FIELDS) delete out[f];
    for (const f of ACCOUNT_SECURITY_TIMES) if (f in out) out[f] = dayOnly(out[f]);
  }
  if (c.type === 'payments_dispute') {
    for (const f of PAYMENTS_DISPUTE_FIELDS) delete out[f];
    for (const f of ACCOUNT_SECURITY_TIMES) if (f in out) out[f] = dayOnly(out[f]);
  }
  out.redacted = true;
  return out;
}
// Plan ATO-3 ruling 2: recovery cases (account_security, checkpoint ATO_RECOVERY) move only through the recovery API;
// isRecoveryCase has one definition (F5, final fix Minor 9) in services/ato/constants.js.
const forRequest = (c, req) => (isSafetyCase(c) && !isSafetyAdmin(req) ? redactSafetyCase(c) : c);
const denyUnlessAdmin = (record, req, res) => {
  if (isSafetyCase(record?.data) && !isSafetyAdmin(req)) {
    res.status(401).json({ success: false, error: 'safety_admin_required' });
    return true;
  }
  return false;
};

// POST / — Create a new case (used by all services or direct submission)
router.post('/', async (req, res) => {
  try {
    const {
      checkpoint, sellerId, entityId, entityType,
      decision, riskScore, reasoning, agentId, priority
    } = req.body;

    if (!checkpoint || !sellerId) {
      return res.status(400).json({ success: false, error: 'checkpoint and sellerId are required' });
    }

    const caseId = 'CASE-' + randomUUID().substring(0, 8).toUpperCase();
    const computedPriority = priority || (
      riskScore >= 80 ? 'CRITICAL' : riskScore >= 60 ? 'HIGH' : riskScore >= 40 ? 'MEDIUM' : 'LOW'
    );

    const caseData = {
      caseId,
      checkpoint,
      priority: computedPriority,
      status: 'OPEN',
      sellerId,
      entityId: entityId || null,
      entityType: entityType || null,
      decision: decision || null,
      riskScore: riskScore || 0,
      reasoning: reasoning || null,
      agentId: agentId || null,
      createdAt: new Date().toISOString()
    };

    await db_ops.insert('cases', 'case_id', caseId, caseData);

    // Non-blocking: run AlertTriageAgent to evaluate priority + routing
    triageCase(caseData).catch(() => {});

    res.status(201).json({ success: true, data: caseData });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /cases — List cases with filters
router.get('/', async (req, res) => {
  try {
    const { status, priority, checkpoint, assignee, limit = 100, offset = 0 } = req.query;

    let cases = (await db_ops.getAll('cases', 10000, 0)).map(r => r.data);

    if (status) cases = cases.filter(c => c.status === status.toUpperCase());
    if (priority) cases = cases.filter(c => c.priority === priority.toUpperCase());
    if (checkpoint) cases = cases.filter(c => c.checkpoint === checkpoint);
    if (assignee) cases = cases.filter(c => c.assignee === assignee);

    // Sort by priority (CRITICAL first) then by creation date (newest first)
    const priorityOrder = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    cases.sort((a, b) => {
      const pDiff = (priorityOrder[a.priority] ?? 4) - (priorityOrder[b.priority] ?? 4);
      if (pDiff !== 0) return pDiff;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    const total = cases.length;
    cases = cases.slice(parseInt(offset), parseInt(offset) + parseInt(limit));

    res.json({ success: true, data: cases.map(c => forRequest(c, req)), total });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /cases/stats — Queue statistics
router.get('/stats', async (req, res) => {
  try {
    const allCases = (await db_ops.getAll('cases', 10000, 0)).map(r => r.data);

    const byStatus = { OPEN: 0, IN_REVIEW: 0, RESOLVED: 0 };
    const byPriority = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    const byCheckpoint = {};
    let totalAge = 0;
    let openCount = 0;

    allCases.forEach(c => {
      byStatus[c.status] = (byStatus[c.status] || 0) + 1;
      byPriority[c.priority] = (byPriority[c.priority] || 0) + 1;
      byCheckpoint[c.checkpoint] = (byCheckpoint[c.checkpoint] || 0) + 1;

      if (c.status !== 'RESOLVED') {
        const age = Date.now() - new Date(c.createdAt).getTime();
        totalAge += age;
        openCount++;
      }
    });

    const avgAgeMs = openCount > 0 ? totalAge / openCount : 0;
    const avgAgeHours = Math.round(avgAgeMs / (1000 * 60 * 60) * 10) / 10;

    res.json({
      success: true,
      data: {
        total: allCases.length,
        byStatus,
        byPriority,
        byCheckpoint,
        avgAgeHours,
        openCount
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /cases/:caseId — Full case detail
router.get('/:caseId', async (req, res) => {
  try {
    const record = await db_ops.getById('cases', 'case_id', req.params.caseId);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Case not found' });
    }

    const caseData = { ...forRequest(record.data, req) };

    // Enrich with seller info
    if (caseData.sellerId) {
      const sellerRecord = await db_ops.getById('sellers', 'seller_id', caseData.sellerId);
      if (sellerRecord) {
        caseData.seller = {
          businessName: sellerRecord.data.businessName,
          email: sellerRecord.data.email,
          country: sellerRecord.data.country,
          status: sellerRecord.data.status,
          riskTier: sellerRecord.data.riskTier
        };
      }
    }

    // Enrich with triggered rule details
    if (caseData.triggeredRules && caseData.triggeredRules.length > 0) {
      caseData.ruleDetails = caseData.triggeredRules.map(async ruleId => {
        const ruleRecord = await db_ops.getById('rules', 'rule_id', ruleId);
        return ruleRecord ? { ruleId, name: ruleRecord.data.name, type: ruleRecord.data.type, severity: ruleRecord.data.severity, action: ruleRecord.data.action } : { ruleId, name: 'Unknown Rule' };
      });
    }

    res.json({ success: true, data: caseData });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// PATCH /cases/:caseId/status — Update case status
router.patch('/:caseId/status', async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ['OPEN', 'IN_REVIEW', 'RESOLVED'];

    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }

    const record = await db_ops.getById('cases', 'case_id', req.params.caseId);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Case not found' });
    }
    if (denyUnlessAdmin(record, req, res)) return;
    // Plan ATO-3 ruling 2: a recovery case moves only through the recovery API (guarded checklist, second reviewer).
    if (isRecoveryCase(record.data)) return res.status(409).json({ success: false, error: 'recovery_case_managed' });
    // Plan P3 ruling 12: a dispute case moves only through the disputes API.
    if (isDisputeCase(record.data)) return res.status(409).json({ success: false, error: 'dispute_case_managed' });

    const updated = {
      ...record.data,
      status,
      updatedAt: new Date().toISOString()
    };

    if (status === 'RESOLVED' && req.body.resolution) {
      const validResolutions = ['CONFIRMED_FRAUD', 'FALSE_POSITIVE', 'ESCALATED'];
      if (!validResolutions.includes(req.body.resolution)) {
        return res.status(400).json({ success: false, error: `Invalid resolution. Must be one of: ${validResolutions.join(', ')}` });
      }
      updated.resolution = req.body.resolution;
      updated.resolvedAt = new Date().toISOString();
    }

    await db_ops.update('cases', 'case_id', req.params.caseId, updated);
    res.json({ success: true, data: updated });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// PATCH /cases/:caseId/assign — Assign case
router.patch('/:caseId/assign', async (req, res) => {
  try {
    const { assignee } = req.body;
    if (!assignee) {
      return res.status(400).json({ success: false, error: 'assignee is required' });
    }

    const record = await db_ops.getById('cases', 'case_id', req.params.caseId);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Case not found' });
    }
    if (denyUnlessAdmin(record, req, res)) return;
    // Plan ATO-3 ruling 2: a recovery case moves only through the recovery API (guarded checklist, second reviewer).
    if (isRecoveryCase(record.data)) return res.status(409).json({ success: false, error: 'recovery_case_managed' });
    // Plan P3 ruling 12: a dispute case moves only through the disputes API.
    if (isDisputeCase(record.data)) return res.status(409).json({ success: false, error: 'dispute_case_managed' });

    const updated = {
      ...record.data,
      assignee,
      status: record.data.status === 'OPEN' ? 'IN_REVIEW' : record.data.status,
      updatedAt: new Date().toISOString()
    };

    await db_ops.update('cases', 'case_id', req.params.caseId, updated);
    res.json({ success: true, data: updated });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /cases/:caseId/notes — Add note
router.post('/:caseId/notes', async (req, res) => {
  try {
    const { author, text } = req.body;
    if (!author || !text) {
      return res.status(400).json({ success: false, error: 'author and text are required' });
    }

    const record = await db_ops.getById('cases', 'case_id', req.params.caseId);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Case not found' });
    }
    if (denyUnlessAdmin(record, req, res)) return;

    const note = { author, text, timestamp: new Date().toISOString() };
    if (isRecoveryCase(record.data) || isDisputeCase(record.data)) {
      // F-m6: merge only `notes` into the latest row (re-read right before the write), never rewrite the row read above,
      // so a recovery step written concurrently is never reverted (the recovery store, in turn, keeps notes on its writes).
      const fresh = await db_ops.getById('cases', 'case_id', req.params.caseId);
      if (!fresh) return res.status(404).json({ success: false, error: 'Case not found' });
      const merged = { ...fresh.data, notes: [...(fresh.data.notes || []), note] };
      await db_ops.update('cases', 'case_id', req.params.caseId, merged);
      return res.json({ success: true, data: merged });
    }
    const updated = {
      ...record.data,
      notes: [...(record.data.notes || []), note],
      updatedAt: new Date().toISOString()
    };

    await db_ops.update('cases', 'case_id', req.params.caseId, updated);
    res.json({ success: true, data: updated });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Non-blocking AlertTriageAgent call for case prioritization
async function triageCase(caseData) {
  try {
    const { alertTriage } = await import('../../agents/index.js');
    const result = await alertTriage.reason({
      type: 'case_triage',
      caseId: caseData.caseId,
      checkpoint: caseData.checkpoint,
      sellerId: caseData.sellerId,
      entityId: caseData.entityId,
      entityType: caseData.entityType,
      decision: caseData.decision,
      riskScore: caseData.riskScore,
      reasoning: caseData.reasoning,
      submittedAt: new Date().toISOString()
    }, {
      entityId: caseData.caseId,
      evaluationType: 'case_triage'
    });

    const rec = result.result?.recommendation || result.result?.decision;
    const updates = { ...caseData };
    let changed = false;

    // Update priority if agent suggests different
    const agentPriority = rec?.priority;
    if (agentPriority && ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(agentPriority)) {
      updates.priority = agentPriority;
      changed = true;
    }

    // Update assigned team if agent suggests routing
    const assignedTeam = rec?.assignedTeam || rec?.team;
    if (assignedTeam) {
      updates.assignedTeam = assignedTeam;
      changed = true;
    }

    // Store triage metadata
    updates.triageResult = {
      agentId: 'ALERT_TRIAGE',
      suggestedPriority: agentPriority,
      suggestedTeam: assignedTeam,
      reasoning: result.result?.reasoning || rec?.reason,
      evaluatedAt: new Date().toISOString()
    };
    changed = true;

    if (changed) {
      await db_ops.update('cases', 'case_id', caseData.caseId, updates);
      console.log(`[CaseQueue] Triage: ${caseData.caseId} → priority: ${updates.priority}, team: ${updates.assignedTeam || 'unassigned'}`);
    }
  } catch (err) {
    console.warn(`[CaseQueue] AlertTriageAgent failed for ${caseData.caseId}:`, err.message);
    // Non-blocking: case keeps its original priority
  }
}

export default router;
