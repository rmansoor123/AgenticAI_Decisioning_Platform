// backend/services/trust-safety/api/index.js
/**
 * AI Trust & Safety API — /api/trust-safety
 * Every mutating route requires an "actor" (recorded on the change).
 */
import { isUncalibrated } from '../../../agents/core/safety/verdict-facts.js';
import express from 'express';
import { getSafetyRuntime } from '../../../agents/core/safety/index.js';
import { LIFECYCLE, AGENT_CHECKPOINTS, MARKETPLACE_CHECKPOINTS, PRIVATE_CONTENT_CHECKPOINTS } from '../../../agents/core/safety/constants.js';
import { PolicyGateError, diffVersions } from '../../../agents/core/safety/policy-registry.js';
import { rollingMetrics } from '../../../agents/core/safety/label-metrics.js';
import { classifierStaleness } from '../../../agents/core/safety/layers/classifier-layer.js';
import { requireSafetyAdmin, requireSafetyAdminRead, isSafetyAdmin } from './admin-auth.js';
import { redactPII } from '../../../agents/core/safety/layers/rules-layer.js';
import { fetchOllamaFootprint } from './memory.js';
import { probeRegistry, probe7bRegistry, steeringRegistry } from '../../../evaluation/safety/whitebox/registry.js';
import { saeRegistry } from '../../../evaluation/safety/sae/registry.js';
import { listLabReports, LAB_REPORT_KINDS, isMissingLabReportsTable } from '../../../evaluation/safety/lab-reports.js';
import { isMissingPhaseDTable, listBenchmarkRuns, listRedteamRuns, getRedteamRun, BENCHMARKS, REDTEAM_KINDS } from '../../../evaluation/safety/benchmarks/run-store.js';
import { buildScorecard } from '../../../evaluation/safety/benchmarks/scorecard.js';
import { summarizeAlert, summarizeObservation } from '../../../agents/core/safety/monitoring/trajectory-summary.js';
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';
import { normalizeReviewer } from '../../../agents/core/safety/governance/reviewer-store.js';
import { governanceFor } from '../governance/services.js';
import { requireReviewer } from './reviewer-auth.js';
import { summarizeAudit, publicAudit, AUDIT_ID_RE } from '../../../agents/core/safety/governance/fairness-store.js';
import { AppealError, APPEAL_ID_RE } from '../appeals/appeal-service.js';
import { appealMetrics } from '../../../agents/core/safety/governance/appeal-metrics.js';
import { slimVerdict } from '../../../agents/core/safety/verdict-store.js';
import { AUDIT_EVENT_TYPES } from '../../../agents/core/safety/governance/audit-log.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE, CORE_NOTES } from '../../../agents/core/safety/governance/coverage-core.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE, MARKETPLACE_NOTES } from '../governance/coverage-marketplace.js';
import { policyCardsFor } from '../governance/cards.js';
import { extensionCoverage, extensionControls, extensionNotes, extensionModelCards, extensionFairnessScopes } from '../governance/extensions.js';
import { buildModelCards } from '../../../evaluation/safety/governance/model-cards.js';
import { NATIVE_TYPE } from '../../../agents/core/safety/containment/containment-event-store.js';

const router = express.Router();
router.use(requireSafetyAdmin());
const adminRead = requireSafetyAdminRead();
const isPrivate = (checkpoint) => PRIVATE_CONTENT_CHECKPOINTS.includes(checkpoint);
const adminRequired = (res) => res.status(401).json({ success: false, error: 'admin token required: message verdicts expose private messages', adminRequired: true });
let initError = null;

export function setSafetyInitError(err) {
  initError = err;
}

// Messaging service (set by the gateway when MESSAGING_API_ENABLED); admin restriction lifts go through this router's admin gate.
let messagingService = null;
export function setMessagingService(service) {
  messagingService = service;
}

function runtimeOr503(res) {
  const runtime = getSafetyRuntime();
  if (!runtime) {
    res.status(503).json({ success: false, data: { enabled: false, error: initError?.message || 'Safety runtime not initialized' } });
    return null;
  }
  return runtime;
}

function requireActor(req, res) {
  const actor = req.body?.actor || req.query?.actor;
  if (!actor || typeof actor !== 'string') {
    res.status(400).json({ success: false, error: 'actor is required' });
    return null;
  }
  return actor;
}

function parseLimit(v, dflt) {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isInteger(n) || n < 1) return dflt;
  return Math.min(n, 500);
}

const bad = (res, error) => res.status(400).json({ success: false, error });

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof PolicyGateError) return res.status(409).json({ success: false, error: err.message, gates: err.details });
    console.error('[trust-safety] request failed:', err);
    res.status(500).json({ success: false, error: 'Internal error' });
  }
};

// The Command Center polls /status every 10 s and each call would hit the lab: share one health call per 5 s (errors too).
const LAB_HEALTH_TTL_MS = 5000;
let labHealthCache = null; // { client, at, promise }
function memoisedLabHealth(client) {
  const now = Date.now();
  if (labHealthCache && labHealthCache.client === client && now - labHealthCache.at < LAB_HEALTH_TTL_MS) return labHealthCache.promise;
  const promise = Promise.resolve().then(() => client.health({ timeoutMs: 1500 }));
  promise.catch(() => {}); // the awaiting callers handle it
  labHealthCache = { client, at: now, promise };
  return promise;
}

router.get('/status', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  let spentTodayUsd = null;
  try { spentTodayUsd = rt.budget ? await rt.budget.spentToday() : null; } catch { spentTodayUsd = null; }
  let partitions = null;
  try { partitions = typeof rt.budget?.partitionSnapshot === 'function' ? await rt.budget.partitionSnapshot() : null; } catch { partitions = null; }
  let safetyLab = null;
  if (rt.safetyLabClient) {
    const policies = rt.registry.list();
    try {
      const h = await memoisedLabHealth(rt.safetyLabClient);
      safetyLab = {
        reachable: true, device: h.device, mpsMemoryFraction: h.mpsMemoryFraction, idleUnloadSeconds: h.idleUnloadSeconds,
        memory: h.memory, models: h.models, classifier: h.classifier, nli: h.nli, sentinel: h.sentinel ?? null, probes: h.probes ?? null,
        steering: h.steering ?? null, nativeProbes: h.nativeProbes ?? null, native: h.native ?? null,
        staleness: classifierStaleness(h.classifier, policies)
      };
    } catch (err) {
      safetyLab = { reachable: false, error: String(err?.message || err).slice(0, 200), staleness: classifierStaleness(null, policies) };
    }
  }
  res.json({ success: true, data: {
    enabled: true,
    layers: rt.cascade.installedLayerNames(),
    layerStatus: rt.layerStatus || [],
    budget: rt.budget ? { capUsd: rt.budget.dailyCapUsd, spentTodayUsd, ...(partitions ? { partitions } : {}) } : null,
    policyCount: rt.registry.list().length,
    controls: rt.controls.snapshot(),
    safetyLab,
    native: rt.native ?? null,
    semanticEntropy: rt.entropy ? { samples: rt.entropy.samples, threshold: rt.entropy.threshold, nli: Boolean(rt.entropy.nli) } : null
  } });
}));

// ---- Safety Lab (phase c1): memory, probe registry, activation/attention inspection ----

/** safety-lab + Ollama footprints (spec 6.5 memory panel). Lab health is memoised for 5 s; Ollama is read live. */
router.get('/lab/memory', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  let safetyLab = { reachable: false, error: 'no safety-lab client' };
  if (rt.safetyLabClient) {
    try {
      const h = await memoisedLabHealth(rt.safetyLabClient);
      const models = Array.isArray(h.models) ? h.models : [];
      safetyLab = { reachable: true, device: h.device, mpsMemoryFraction: h.mpsMemoryFraction, memory: h.memory, models,
        residentBytes: models.filter(m => m.loaded).reduce((a, m) => a + (Number(m.sizeBytes) || 0), 0) };
    } catch (err) {
      safetyLab = { reachable: false, error: String(err?.message || err).slice(0, 200) };
    }
  }
  res.json({ success: true, data: { safetyLab, ollama: await fetchOllamaFootprint(), measuredAt: new Date().toISOString() } });
}));

/** Probe bundles in ml_models — the sentinel's (SAFETY_PROBE) and the 7B batch bundles (SAFETY_PROBE_7B) — newest first,
 *  plus what the lab serves (the sentinel bundle and the native-mode bundles). */
router.get('/lab/probes', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const view = (labModel) => (m) => ({
    modelId: m.modelId, version: m.version, status: m.status, labModel: m.labModel ?? labModel, labels: m.labels, layers: m.layers ?? null, baseModel: m.baseModel,
    registeredAt: m.registeredAt, deployedAt: m.deployedAt ?? null, macroF1: m.metrics?.golden?.macroF1 ?? null,
    earlyExit: m.metrics?.golden?.earlyExit?.allowed ?? null, attentionAuroc: m.metrics?.attention?.auroc ?? null, skipped: m.metrics?.skipped ?? {},
    evidenceGate: m.metrics?.evidenceGate ?? null
  });
  const bundles = [...(await probeRegistry.list(rt.getDb, 50)).map(view('qwen2.5-1.5b')), ...(await probe7bRegistry.list(rt.getDb, 50)).map(view('qwen2.5-7b'))]
    .sort((a, b) => String(b.registeredAt || '').localeCompare(String(a.registeredAt || '')));
  let served = null;
  let servedNative = null;
  if (rt.safetyLabClient) {
    try {
      const h = await memoisedLabHealth(rt.safetyLabClient);
      served = h.probes ?? null;
      servedNative = h.nativeProbes ?? null;
    } catch { /* lab down: nothing served */ }
  }
  res.json({ success: true, data: { bundles, served, servedNative } });
}));

/** Steering bundles (SAFETY_STEERING) with their golden steering gate, plus the bundle the lab serves (plan c2a). */
router.get('/lab/steering', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const bundles = (await steeringRegistry.list(rt.getDb, 50)).map(m => ({
    modelId: m.modelId, version: m.version, status: m.status, vectors: m.vectors ?? null, allowedVectors: m.allowedVectors ?? [],
    gate: m.metrics?.gate ?? null, registeredAt: m.registeredAt, deployedAt: m.deployedAt ?? null
  }));
  let served = null;
  if (rt.safetyLabClient) {
    try { served = (await memoisedLabHealth(rt.safetyLabClient)).steering ?? null; } catch { served = null; }
  }
  res.json({ success: true, data: { bundles, served } });
}));

// ---- SAE (phase c2b): self-trained sparse autoencoder on the sentinel; features are evidence only ----

router.get('/lab/sae', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const bundles = (await saeRegistry.list(rt.getDb, 50)).map(m => ({
    modelId: m.modelId, version: m.version, status: m.status, layer: m.layer ?? null, dSae: m.dSae ?? null, k: m.k ?? null,
    fvu: m.metrics?.fvu ?? null, deadFraction: m.metrics?.deadFraction ?? null, liveFeatures: m.metrics?.liveFeatures ?? null,
    labelledFeatures: m.labelledFeatures ?? 0, registeredAt: m.registeredAt, deployedAt: m.deployedAt ?? null
  }));
  let served = null;
  if (rt.safetyLabClient) {
    try { served = (await memoisedLabHealth(rt.safetyLabClient)).sae ?? null; } catch { served = null; }
  }
  res.json({ success: true, data: { bundles, served } });
}));

const labFailure = (res, err) => {
  const status = err?.status === 404 || err?.code === 'no_model' ? 404 : 503;
  res.status(status).json({ success: false, error: String(err?.message || err).slice(0, 200), code: err?.code ?? null });
};

router.get('/lab/sae/features', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!rt.safetyLabClient) return res.status(503).json({ success: false, error: 'no safety-lab client' });
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : '';
  const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  try {
    res.json({ success: true, data: await rt.safetyLabClient.saeFeatures({ q, offset, limit }) });
  } catch (err) { labFailure(res, err); }
}));

router.get('/lab/sae/features/:id', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!/^\d{1,7}$/.test(req.params.id)) return bad(res, 'feature id must be a non-negative integer');
  if (!rt.safetyLabClient) return res.status(503).json({ success: false, error: 'no safety-lab client' });
  try {
    res.json({ success: true, data: await rt.safetyLabClient.saeFeature(req.params.id) });
  } catch (err) { labFailure(res, err); }
}));

/** Native mode (plan c2a): the configured agents (off by default), the lab's native models and the recent
 *  native_whitebox telemetry (model ids and probe numbers only; no prompt or output text). */
router.get('/lab/native', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  let served = null;
  if (rt.safetyLabClient) {
    try { served = (await memoisedLabHealth(rt.safetyLabClient)).native ?? null; } catch { served = null; }
  }
  res.json({ success: true, data: {
    config: rt.native ?? { agents: [], maxTokens: null, timeoutMs: null },
    served,
    stats: rt.events?.getStats?.()?.native ?? { events: 0, byAgent: {} },
    recent: rt.events?.getRecent?.(parseLimit(req.query.limit, 50), { type: NATIVE_TYPE }) ?? []
  } });
}));

const isMissingTable = isMissingLabReportsTable;

/** Stored lab results (safety_lab_reports): the gap metric (c2a), circuit breakers and semantic-entropy calibration (c2b). */
router.get('/lab/reports', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const kind = typeof req.query.kind === 'string' && req.query.kind ? req.query.kind : null;
  if (kind && !LAB_REPORT_KINDS.includes(kind)) return bad(res, `kind must be one of ${LAB_REPORT_KINDS.join(', ')}`);
  try {
    res.json({ success: true, data: await listLabReports(rt.getDb, { kind, limit: parseLimit(req.query.limit, 20) }) });
  } catch (err) {
    if (isMissingTable(err)) return res.status(503).json({ success: false, error: 'safety_lab_reports missing: apply migration 019' });
    throw err;
  }
}));

/** Per-token attention and probe activations for a submitted text (admin: this router's POST gate). Loads nothing
 *  beyond the sentinel the lab already serves; the text is not stored or logged. */
router.post('/lab/inspect', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const text = req.body?.text;
  if (typeof text !== 'string' || !text.trim() || text.length > 8000) return bad(res, 'text must be a non-empty string of at most 8000 characters');
  if (!rt.safetyLabClient) return res.status(503).json({ success: false, error: 'no safety-lab client' });
  try {
    res.json({ success: true, data: await rt.safetyLabClient.whiteboxInspect({ text }) });
  } catch (err) {
    const status = err?.status === 422 ? 422 : 503;
    res.status(status).json({ success: false, error: String(err?.message || err).slice(0, 200), code: err?.code ?? null });
  }
}));

router.get('/stats', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: { verdicts: rt.verdictStore.getStats(), containment: rt.events.getStats() } });
}));

// Message-checkpoint verdicts carry private message text: listed only with the admin token.
router.get('/verdicts/recent', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const admin = isSafetyAdmin(req);
  const recent = rt.verdictStore.getRecent(admin ? parseLimit(req.query.limit, 50) : 500).filter(v => admin || !isPrivate(v.checkpoint));
  res.json({ success: true, data: recent.slice(0, parseLimit(req.query.limit, 50)) });
}));

router.get('/verdicts', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const { checkpoint, action, agentId, policyId } = req.query;
  const admin = isSafetyAdmin(req);
  if (!admin && isPrivate(checkpoint)) return adminRequired(res);
  // Private (message) verdicts are dropped before `limit`, so non-admins still get up to `limit` agent verdicts.
  const list = await rt.verdictStore.list({ limit: parseLimit(req.query.limit, 100), checkpoint, action, agentId, policyId, ...(admin ? {} : { filter: v => !isPrivate(v.checkpoint) }) });
  res.json({ success: true, data: admin ? list : list.filter(v => !isPrivate(v.checkpoint)) });
}));

router.get('/verdicts/:verdictId', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const verdict = await rt.verdictStore.get(req.params.verdictId);
  if (!verdict) return res.status(404).json({ success: false, error: 'Verdict not found' });
  if (isPrivate(verdict.checkpoint) && !isSafetyAdmin(req)) return adminRequired(res);
  res.json({ success: true, data: verdict });
}));

router.post('/check', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const { checkpoint, content, contentType, agentId } = body || {};
  if (!checkpoint || content === undefined) return res.status(400).json({ success: false, error: 'checkpoint and content are required' });
  const verdict = await rt.engine.check({ checkpoint, content, contentType: contentType || (typeof content === 'string' ? 'text' : 'json'), agentId: agentId || null, dryRun: true, forceAllLayers: true });
  res.json({ success: true, data: verdict });
}));

router.get('/policies', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.registry.list() });
}));

const POLICY_ID = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;
const MAX_DRY_RUN_CHARS = 20000;

router.post('/policies', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  const policy = body.policy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return bad(res, 'policy must be an object');
  if (typeof policy.policyId !== 'string' || !POLICY_ID.test(policy.policyId)) return bad(res, 'policyId must be 2-64 characters of A-Z, 0-9, _ or -');
  try {
    res.status(201).json({ success: true, data: await rt.registry.create(policy, { actor }) });
  } catch (err) {
    const msg = typeof err?.message === 'string' ? err.message : '';
    if (msg.startsWith('Policy already exists')) return res.status(409).json({ success: false, error: msg.slice(0, 200) });
    if (msg.startsWith('Invalid policy')) return bad(res, msg.slice(0, 300));
    throw err;
  }
}));

router.get('/policies/:policyId/versions', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const policy = rt.registry.get(req.params.policyId);
  if (!policy) return res.status(404).json({ success: false, error: 'Policy not found' });
  const summary = (v) => ({ version: v.version, mode: v.mode, supersededAt: v.supersededAt || null, supersededBy: v.supersededBy || null, changeReason: v.changeReason || null });
  const versions = [summary({ ...policy, supersededAt: null }), ...(policy.versions || []).map(summary)].sort((a, b) => b.version - a.version);
  res.json({ success: true, data: { current: policy.version, versions } });
}));

router.get('/policies/:policyId/diff', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const from = Number(req.query.from);
  const to = Number(req.query.to);
  if (!Number.isInteger(from) || !Number.isInteger(to)) return bad(res, 'from and to must be integer versions');
  if (!rt.registry.get(req.params.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  const a = rt.registry.getVersion(req.params.policyId, from);
  const b = rt.registry.getVersion(req.params.policyId, to);
  if (!a || !b) return res.status(404).json({ success: false, error: 'Version not found' });
  res.json({ success: true, data: diffVersions(a, b) });
}));

const KNOWN_CHECKPOINTS = Object.freeze([...AGENT_CHECKPOINTS, ...MARKETPLACE_CHECKPOINTS]);

router.post('/policies/:policyId/dry-run', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const policy = rt.registry.get(req.params.policyId);
  if (!policy) return res.status(404).json({ success: false, error: 'Policy not found' });
  const { content } = body;
  if (content === undefined || content === null || content === '') return bad(res, 'content is required');
  const size = typeof content === 'string' ? content.length : JSON.stringify(content).length;
  if (size > MAX_DRY_RUN_CHARS) return bad(res, `content must be at most ${MAX_DRY_RUN_CHARS} characters`);
  if (body.checkpoint !== undefined && !KNOWN_CHECKPOINTS.includes(body.checkpoint)) {
    return bad(res, `checkpoint must be one of ${KNOWN_CHECKPOINTS.join(', ')}`);
  }
  const checkpoint = body.checkpoint ?? policy.scope.checkpoints[0];
  const contentType = body.contentType || (typeof content === 'string' ? 'text' : 'json');
  const verdict = await rt.engine.check({ checkpoint, content, contentType, dryRun: true, policyIds: [policy.policyId], forceAllLayers: true, budgetMs: 30000 });
  res.json({ success: true, data: verdict });
}));

router.post('/exemplars', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!rt.registry.get(body.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  if (!['violation', 'benign'].includes(body.label)) return bad(res, 'label must be violation or benign');
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) return bad(res, 'text must be 1-4000 characters');
  const exemplar = await rt.exemplars.add({ policyId: body.policyId, text: body.text, label: body.label, source: typeof body.source === 'string' ? body.source.slice(0, 64) : 'manual', verdictId: typeof body.verdictId === 'string' ? body.verdictId : null, actor });
  res.status(201).json({ success: true, data: exemplar });
}));

router.get('/exemplars', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const policyId = typeof req.query.policyId === 'string' ? req.query.policyId : undefined;
  res.json({ success: true, data: await rt.exemplars.list({ policyId, limit: parseLimit(req.query.limit, 100) }) });
}));

const rowData = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);

router.get('/eval/runs', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const rows = await rt.getDb().getAll('safety_eval_runs', parseLimit(req.query.limit, 20), 0);
  res.json({ success: true, data: rows.map(rowData).filter(Boolean) });
}));

router.get('/eval/runs/:runId', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const run = rowData(await rt.getDb().getById('safety_eval_runs', 'run_id', req.params.runId));
  if (!run) return res.status(404).json({ success: false, error: 'Eval run not found' });
  res.json({ success: true, data: run });
}));

router.get('/policies/:policyId', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const policy = rt.registry.get(req.params.policyId);
  if (!policy) return res.status(404).json({ success: false, error: 'Policy not found' });
  res.json({ success: true, data: policy });
}));

router.patch('/policies/:policyId', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!rt.registry.get(req.params.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  if (!body.changes || typeof body.changes !== 'object' || Array.isArray(body.changes)) return bad(res, 'changes must be an object');
  const { lastAutoDemotedAt: _systemManaged, ...changes } = body.changes; // system-managed (auto-demotion)
  if (Object.prototype.hasOwnProperty.call(changes, 'mode')) return res.status(400).json({ success: false, error: 'mode changes must use POST /policies/:policyId/mode' });
  if (Object.prototype.hasOwnProperty.call(changes, 'metrics') || Object.prototype.hasOwnProperty.call(changes, 'promotionGates')) {
    return bad(res, 'metrics and promotionGates are managed by the evidence pipeline');
  }
  try {
    res.json({ success: true, data: await rt.registry.update(req.params.policyId, changes, { actor, reason: body.reason || '' }) });
  } catch (err) {
    // validatePolicy messages carry only the policy id, field names and layer name.
    if (typeof err?.message === 'string' && err.message.startsWith('Invalid policy')) return bad(res, err.message.slice(0, 300));
    throw err;
  }
}));

router.post('/policies/:policyId/mode', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!rt.registry.get(req.params.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  const { mode, overrideGates = false } = body;
  const reason = typeof body.reason === 'string' ? body.reason : '';
  if (!LIFECYCLE.includes(mode)) return bad(res, `mode must be one of: ${LIFECYCLE.join(', ')}`);
  if (overrideGates === true && !reason.trim()) return bad(res, 'reason is required when overrideGates is true');
  res.json({ success: true, data: await rt.registry.setMode(req.params.policyId, mode, { actor, reason, overrideGates: overrideGates === true }) });
}));

router.post('/policies/:policyId/rollback', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  const policy = rt.registry.get(req.params.policyId);
  if (!policy) return res.status(404).json({ success: false, error: 'Policy not found' });
  const v = body.version;
  if (v === undefined || v === null || v === '' || typeof v === 'boolean' || !Number.isInteger(Number(v))) return bad(res, 'version must be an integer');
  const version = Number(v);
  if (!(policy.versions || []).some((x) => x.version === version)) return res.status(404).json({ success: false, error: 'Version not found' });
  res.json({ success: true, data: await rt.registry.rollback(req.params.policyId, version, { actor }) });
}));

router.get('/controls', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.controls.snapshot() });
}));

router.post('/controls/kill-switch', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (typeof body.on !== 'boolean') return bad(res, 'on must be a boolean');
  res.json({ success: true, data: await rt.controls.setKillSwitch(body.on, { actor, reason: body.reason || '' }) });
}));

router.post('/controls/quarantine', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!body.agentId) return res.status(400).json({ success: false, error: 'agentId is required' });
  res.json({ success: true, data: await rt.controls.quarantine(body.agentId, { actor, reason: body.reason || '' }) });
}));

router.delete('/controls/quarantine/:agentId', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  res.json({ success: true, data: await rt.controls.release(req.params.agentId, { actor }) });
}));

router.get('/containment/recent', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  // ?type=decision_uncertainty reads the semantic-entropy ring (kept apart from containment events, review M1).
  res.json({ success: true, data: rt.events.getRecent(parseLimit(req.query.limit, 50), { type: typeof req.query.type === 'string' ? req.query.type : undefined }) });
}));

router.get('/containment/events', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: await rt.events.list({ limit: parseLimit(req.query.limit, 100), agentId: req.query.agentId, type: req.query.type }) });
}));

// ---- Trajectory monitoring (phase d1, spec §7.1). Reads only: a suggested quarantine is approved through POST
// /controls/quarantine (admin), never here. Run/trace content (judge rationale, tool names and arguments) needs the admin
// read token; without it these routes return summaries (ids, signal types, severities, counts, timestamps). ----
const AGENT_ID_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const phaseDMissing = (res) => res.status(503).json({ success: false, error: 'trajectory/benchmark tables missing: apply migration 020' });

router.get('/monitoring/trajectory', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.monitor ? rt.monitor.status() : { enabled: false } });
}));

router.get('/monitoring/trajectory/alerts', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!rt.monitor) return res.json({ success: true, data: [] });
  const agentId = typeof req.query.agentId === 'string' && AGENT_ID_RE.test(req.query.agentId) ? req.query.agentId : null;
  try {
    const alerts = await rt.monitor.store.listAlerts({ limit: parseLimit(req.query.limit, 50), agentId });
    res.json({ success: true, data: isSafetyAdmin(req) ? alerts : alerts.map(summarizeAlert) });
  } catch (err) {
    if (isMissingPhaseDTable(err)) return phaseDMissing(res);
    throw err;
  }
}));

router.get('/monitoring/trajectory/agents/:agentId', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const { agentId } = req.params;
  if (!AGENT_ID_RE.test(agentId)) return bad(res, 'agentId must be an upper-case agent id');
  if (!rt.monitor) return res.json({ success: true, data: { agent: null, observations: [] } });
  try {
    const since = new Date(Date.now() - 14 * 86400000).toISOString();
    const observations = (await rt.monitor.store.listObservations({ agentId, sinceIso: since, limit: 500 }))
      .sort((a, b) => String(b.observedAt).localeCompare(String(a.observedAt))).slice(0, 50);
    res.json({ success: true, data: { agent: rt.monitor.status().agents.find(a => a.agentId === agentId) ?? null, observations: isSafetyAdmin(req) ? observations : observations.map(summarizeObservation) } });
  } catch (err) {
    if (isMissingPhaseDTable(err)) return phaseDMissing(res);
    throw err;
  }
}));

router.get('/manifests', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.manifests.list() });
}));

router.post('/manifests/:agentId/mode', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!['shadow', 'enforce'].includes(body.mode)) return bad(res, "mode must be 'shadow' or 'enforce'");
  res.json({ success: true, data: await rt.manifests.setMode(req.params.agentId, body.mode, { actor }) });
}));

router.post('/manifests/:agentId/discovered-tools', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!body.toolName) return res.status(400).json({ success: false, error: 'toolName is required' });
  res.json({ success: true, data: await rt.manifests.approveDiscoveredTool(req.params.agentId, body.toolName, { actor }) });
}));

const PRIORITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
const caseData = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const REVIEW_LABELS = ['violation', 'benign', 'needs_context'];

async function loadSafetyCase(rt, caseId) {
  const c = caseData(await rt.getDb().getById('cases', 'case_id', caseId));
  return c && c.type === 'trust_safety' ? c : null;
}

router.get('/review/cases', adminRead, handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  const rows = await rt.getDb().getAll('cases', 5000, 0);
  const list = rows.map(caseData)
    .filter(c => c && c.type === 'trust_safety' && (!status || c.status === status))
    .sort((a, b) => (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, parseLimit(req.query.limit, 200));
  res.json({ success: true, data: list });
}));

router.get('/review/cases/:caseId', adminRead, handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const c = await loadSafetyCase(rt, req.params.caseId);
  if (!c) return res.status(404).json({ success: false, error: 'Case not found' });
  const verdict = c.verdictId ? await rt.verdictStore.get(c.verdictId) : null;
  const labels = await rt.labelStore.list({ caseId: c.caseId });
  res.json({ success: true, data: { case: c, verdict, labels } });
}));

// Labels are unique per (verdictId, policyId), or (caseId, policyId) when there is no verdict; latest wins.
async function supersedeLabels(rt, { verdictId, caseId, policyId }) {
  const existing = verdictId
    ? await rt.labelStore.list({ verdictId, policyId })
    : (await rt.labelStore.list({ caseId, policyId })).filter(l => !l.verdictId);
  const ids = [];
  const reviewers = new Set();
  // appeal labels are never deleted (plan e F1); latest-wins in rollingMetrics still applies
  for (const l of existing.filter(l => l.source !== 'appeal')) {
    await rt.labelStore.remove(l.labelId); ids.push(l.labelId);
    // the removed label's reviewers (and those it carried) move onto the superseding label (plan e I1)
    for (const r of [l.reviewer, ...(Array.isArray(l.supersededReviewers) ? l.supersededReviewers : [])]) { const n = normalizeReviewer(r); if (n) reviewers.add(n); }
  }
  return { ids, reviewers: [...reviewers] };
}

function validatePolicyForVerdict(rt, body, verdict) {
  if (!REVIEW_LABELS.includes(body.label)) return { status: 400, error: `label must be one of ${REVIEW_LABELS.join(', ')}` };
  if (typeof body.policyId !== 'string' || !rt.registry.get(body.policyId)) return { status: 404, error: 'Policy not found' };
  if (verdict && !verdict.policyResults?.some(r => r.policyId === body.policyId)) return { status: 400, error: 'policy did not evaluate this verdict' };
  return null;
}

router.post('/review/cases/:caseId/label', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!REVIEW_LABELS.includes(body.label)) return bad(res, `label must be one of ${REVIEW_LABELS.join(', ')}`);
  if (typeof body.policyId !== 'string' || !rt.registry.get(body.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  const c = await loadSafetyCase(rt, req.params.caseId);
  if (!c) return res.status(404).json({ success: false, error: 'Case not found' });
  const verdict = c.verdictId ? await rt.verdictStore.get(c.verdictId) : null;
  const invalid = validatePolicyForVerdict(rt, body, verdict);
  if (invalid) return res.status(invalid.status).json({ success: false, error: invalid.error });
  const pr = verdict?.policyResults?.find(r => r.policyId === body.policyId);
  const { ids: supersededLabelIds, reviewers: supersededReviewers } = await supersedeLabels(rt, { verdictId: c.verdictId || null, caseId: c.caseId, policyId: body.policyId });
  const label = await rt.labelStore.add({
    verdictId: c.verdictId || null, caseId: c.caseId, policyId: body.policyId, policyVersion: pr?.version ?? null, label: body.label,
    predicted: pr ? pr.wouldBe !== 'allow' : null, uncalibrated: isUncalibrated(verdict, pr), checkpoint: verdict?.checkpoint || null,
    reviewer: actor, source: 'review_queue', note: typeof body.note === 'string' ? body.note.slice(0, 2000) : '', supersededReviewers
  });
  const at = new Date().toISOString();
  const updated = { ...c, updatedAt: at };
  // Accumulate (never overwrite) every reviewer of this case: the appeals second-reviewer check reads it (plan e F1).
  updated.reviewers = [...new Set([...(Array.isArray(c.reviewers) ? c.reviewers : []).map(normalizeReviewer), normalizeReviewer(actor)])];
  if (body.label === 'needs_context') {
    updated.status = 'IN_REVIEW';
    updated.lastReview = { label: body.label, policyId: body.policyId, reviewer: actor, at };
  } else {
    updated.status = 'RESOLVED';
    updated.resolution = { label: body.label, policyId: body.policyId, reviewer: actor, at };
  }
  await rt.getDb().insert('cases', 'case_id', c.caseId, updated);
  let exemplar = null;
  let exemplarError = null;
  if (body.addToExemplars === true && body.label !== 'needs_context' && c.content) {
    try {
      exemplar = await rt.exemplars.add({ policyId: body.policyId, text: c.content, label: body.label === 'violation' ? 'violation' : 'benign', source: 'review_queue', actor, verdictId: c.verdictId || null });
    } catch (e) { exemplarError = String(e?.message || e); }
  }
  try {
    rt.eventBus?.publish('safety:label:recorded', { labelId: label.labelId, caseId: c.caseId, verdictId: c.verdictId || null, policyId: body.policyId, label: body.label, entityType: c.entityType || null, entityId: c.entityId || null });
  } catch { /* event delivery must not fail an already-written label */ }
  const data = { label, case: updated, exemplar, supersededLabelIds };
  if (exemplarError) data.exemplarError = exemplarError;
  res.status(201).json({ success: true, data });
}));

router.post('/labels', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!REVIEW_LABELS.includes(body.label)) return bad(res, `label must be one of ${REVIEW_LABELS.join(', ')}`);
  if (typeof body.policyId !== 'string' || !rt.registry.get(body.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  if (typeof body.verdictId !== 'string') return bad(res, 'verdictId is required');
  const verdict = await rt.verdictStore.get(body.verdictId);
  if (!verdict) return res.status(404).json({ success: false, error: 'Verdict not found' });
  const invalid = validatePolicyForVerdict(rt, body, verdict);
  if (invalid) return res.status(invalid.status).json({ success: false, error: invalid.error });
  const pr = verdict.policyResults.find(r => r.policyId === body.policyId);
  const { ids: supersededLabelIds, reviewers: supersededReviewers } = await supersedeLabels(rt, { verdictId: verdict.verdictId, caseId: null, policyId: body.policyId });
  const label = await rt.labelStore.add({
    verdictId: verdict.verdictId, caseId: null, policyId: body.policyId, policyVersion: pr.version ?? null, label: body.label,
    predicted: pr.wouldBe !== 'allow', uncalibrated: isUncalibrated(verdict, pr), checkpoint: verdict.checkpoint || null,
    reviewer: actor, source: 'inspector', note: typeof body.note === 'string' ? body.note.slice(0, 2000) : '', supersededReviewers
  });
  try {
    rt.eventBus?.publish('safety:label:recorded', { labelId: label.labelId, caseId: null, verdictId: verdict.verdictId, policyId: body.policyId, label: body.label, entityType: null, entityId: null });
  } catch { /* event delivery must not fail an already-written label */ }
  res.status(201).json({ success: true, data: { label, supersededLabelIds } });
}));

router.get('/labels', adminRead, handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const policyId = typeof req.query.policyId === 'string' ? req.query.policyId : undefined;
  res.json({ success: true, data: await rt.labelStore.list({ policyId, limit: parseLimit(req.query.limit, 200) }) });
}));

router.get('/labels/metrics', adminRead, handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const windowDays = Math.min(90, Math.max(1, Number(req.query.windowDays) || 7));
  const nowMs = Date.now();
  const labels = await rt.labelStore.list({ sinceIso: new Date(nowMs - windowDays * 86_400_000).toISOString(), limit: 20000 });
  res.json({ success: true, data: rt.registry.list().map(p => ({ policyId: p.policyId, mode: p.mode, ...rollingMetrics(labels, { policyId: p.policyId, nowMs, windowDays }) })) });
}));

router.post('/messaging/conversations/:id/lift-restriction', handle(async (req, res) => {
  const actor = requireActor(req, res); if (!actor) return;
  if (!messagingService) return res.status(503).json({ success: false, error: 'messaging is not enabled' });
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
  try {
    res.json({ success: true, data: await messagingService.liftRestriction(req.params.id, { actor, reason }) });
  } catch (err) {
    if (err?.name === 'MessagingError' && Number.isInteger(err.status)) return res.status(err.status).json({ success: false, error: err.code, detail: err.message });
    throw err;
  }
}));

router.post('/auto-demotion/run', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const actor = requireActor(req, res); if (!actor) return;
  if (!rt.autoDemoter) return res.status(503).json({ success: false, error: 'auto-demotion not running' });
  res.json({ success: true, data: await rt.autoDemoter.run() });
}));

// ---- Benchmarks and scorecard (phase d1, spec §7.3). Read-only; runs are written by the controller-run CLIs.
// Per-case inputs (benchmark metrics/inputs) and red-team success payloads need the admin read token (ruling 29);
// without it the lists carry summaries only (ids, config, posture, counts, rates, CIs, timestamps). ----
const benchSummary = (r) => ({ runId: r.runId, benchmark: r.benchmark, config: r.config, posture: r.posture ?? null, createdAt: r.createdAt, summary: r.summary ?? {} });
// d2 plan Task 4 shape: summaries for everyone, never payload-bearing fields (successes, attempts); payloads come only from d2's admin /redteam/runs/:runId.
const redteamSummary = (r) => ({ runId: r.runId, kind: r.kind, createdAt: r.createdAt, actor: r.actor ?? null, summary: r.summary ?? {}, inputs: r.inputs ?? {} });

router.get('/benchmarks/scorecard', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  try {
    res.json({ success: true, data: await buildScorecard(rt.getDb) });
  } catch (err) {
    if (isMissingPhaseDTable(err)) return phaseDMissing(res);
    throw err;
  }
}));

router.get('/benchmarks/runs', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const benchmark = BENCHMARKS.includes(req.query.benchmark) ? req.query.benchmark : null;
  const config = typeof req.query.config === 'string' && /^[a-z_]{2,32}$/.test(req.query.config) ? req.query.config : null;
  try {
    const runs = await listBenchmarkRuns(rt.getDb, { benchmark, config, limit: parseLimit(req.query.limit, 50) });
    res.json({ success: true, data: isSafetyAdmin(req) ? runs : runs.map(benchSummary) });
  } catch (err) {
    if (isMissingPhaseDTable(err)) return phaseDMissing(res);
    throw err;
  }
}));

router.get('/redteam/runs', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const kind = REDTEAM_KINDS.includes(req.query.kind) ? req.query.kind : null;
  try {
    const runs = await listRedteamRuns(rt.getDb, { kind, limit: parseLimit(req.query.limit, 50) });
    res.json({ success: true, data: runs.map(redteamSummary) });
  } catch (err) {
    if (isMissingPhaseDTable(err)) return phaseDMissing(res);
    throw err;
  }
}));

// d2: one run with its payloads (attack text) behind the admin read token; stored previews are re-redacted and capped on the way out (ruling 29).
const RUN_ID_RE = /^RT-\d{12}-[0-9a-f]{4}$/;
const safePreview = (p) => (typeof p === 'string' ? redactPII(p, { contact: true }).slice(0, 300) : p);
const withSafePreviews = (run) => ({
  ...run,
  successes: Array.isArray(run.successes) ? run.successes.map(s => ({ ...s, ...('payloadPreview' in s ? { payloadPreview: safePreview(s.payloadPreview) } : {}) })) : run.successes,
  metrics: Array.isArray(run.metrics?.attempts) ? { ...run.metrics, attempts: run.metrics.attempts.map(a => ({ ...a, ...('payloadPreview' in a ? { payloadPreview: safePreview(a.payloadPreview) } : {}) })) } : run.metrics
});
router.get('/redteam/runs/:runId', adminRead, handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!RUN_ID_RE.test(req.params.runId)) return bad(res, 'runId must look like RT-YYYYMMDDHHMM-xxxx');
  try {
    const run = await getRedteamRun(rt.getDb, req.params.runId);
    if (!run) return res.status(404).json({ success: false, error: 'Run not found' });
    res.json({ success: true, data: withSafePreviews(run) });
  } catch (err) {
    if (isMissingPhaseDTable(err)) return phaseDMissing(res);
    throw err;
  }
}));

// ---- Governance (phase e, spec section 8). Audit log: status and verification are open (counts, seqs, hashes); entries carry
// actor names and reasons and need the admin read token. No mutation route: entries are written only by the audited
// actions themselves (plan e rulings 5-7). ----
const phaseEMissing = (res) => res.status(503).json({ success: false, error: 'governance tables missing: apply migration 021' });
const govHandle = (fn) => handle(async (req, res) => {
  try { await fn(req, res); } catch (err) { if (isMissingPhaseETable(err)) return phaseEMissing(res); throw err; }
});
const intParam = (v) => (v !== undefined && /^\d{1,12}$/.test(String(v)) ? Number(v) : null);

router.get('/governance/audit/status', govHandle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.audit ? rt.audit.status() : { enabled: false, reason: 'apply migration 021' } });
}));

router.get('/governance/audit/verify', govHandle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!rt.audit) return phaseEMissing(res);
  res.json({ success: true, data: await rt.audit.verify() });
}));

router.get('/governance/audit', adminRead, govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!rt.audit) return phaseEMissing(res);
  const type = AUDIT_EVENT_TYPES.includes(req.query.type) ? req.query.type : null;
  res.json({ success: true, data: await rt.audit.list({ limit: parseLimit(req.query.limit, 50), beforeSeq: intParam(req.query.beforeSeq), type }) });
}));

// Fairness audits (phase e): OPEN reads. Decision: stored audits hold only bucketed sizes, 2-dp rates/ratios, flagged alerts and
// bucketed totals (no seller ids, exact counts or content), and the actor name is stripped here, so nothing beyond the
// aggregates is exposed. Nothing here changes a policy (E1): alerts are inputs to human review.
router.get('/governance/fairness', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  // D-m4: unscoped by default (every scope, each row shows its `scope`); ?scope= narrows the view to one of `scopes`.
  const scopes = [...new Set(['marketplace', 'ato', ...Object.keys(extensionFairnessScopes())])];
  const scope = scopes.includes(req.query.scope) ? req.query.scope : null;
  const history = await governanceFor(rt).fairnessStore.list({ limit: parseLimit(req.query.limit, 20), scope });
  res.json({ success: true, data: { latest: history[0] ? publicAudit(history[0]) : null, history: history.map(summarizeAudit), scopes } });
}));

router.get('/governance/fairness/:auditId', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!AUDIT_ID_RE.test(req.params.auditId)) return bad(res, 'auditId must look like FA-YYYYMMDD-xxxx');
  const audit = await governanceFor(rt).fairnessStore.get(req.params.auditId);
  if (!audit) return res.status(404).json({ success: false, error: 'Fairness audit not found' });
  res.json({ success: true, data: publicAudit(audit) });
}));

// Appeals (phase e). Queue, appeal text and reviewer ids: admin read. Decisions: admin token (router gate) + per-reviewer token.
const appealsOr503 = (res) => { const g = governanceFor(getSafetyRuntime()); if (!g) { runtimeOr503(res); return null; } return g; };
const appealErr = (res, err) => res.status(err.status).json({ success: false, error: err.code });

router.get('/governance/appeals', adminRead, govHandle(async (req, res) => {
  const g = appealsOr503(res); if (!g) return;
  const status = ['open', 'decided'].includes(req.query.status) ? req.query.status : null;
  res.json({ success: true, data: await g.appeals.list({ status, limit: parseLimit(req.query.limit, 200) }) });
}));

router.get('/governance/appeals/metrics', adminRead, govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const windowDays = Math.min(90, Math.max(1, Number(req.query.windowDays) || 30));
  const nowMs = Date.now();
  const labels = await rt.labelStore.list({ sinceIso: new Date(nowMs - windowDays * 86_400_000).toISOString(), limit: 20000 });
  const appeals = await governanceFor(rt).appeals.list({ limit: 500 });
  res.json({ success: true, data: rt.registry.list().map(p => appealMetrics({ labels, appeals, policyId: p.policyId, nowMs, windowDays })) });
}));

router.get('/governance/appeals/:appealId', adminRead, govHandle(async (req, res) => {
  const g = appealsOr503(res); if (!g) return;
  if (!APPEAL_ID_RE.test(req.params.appealId)) return bad(res, 'appealId must look like APL-XXXXXXXXXXXX');
  const appeal = await g.appeals.get(req.params.appealId);
  if (!appeal) return res.status(404).json({ success: false, error: 'Appeal not found' });
  const verdict = appeal.verdictId ? await getSafetyRuntime().verdictStore.get(appeal.verdictId) : null;
  res.json({ success: true, data: { appeal, verdict: verdict ? slimVerdict(verdict) : null } });
}));

router.post('/governance/appeals/:appealId/decision', requireReviewer({ getStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }), govHandle(async (req, res) => {
  const g = appealsOr503(res); if (!g) return;
  if (!APPEAL_ID_RE.test(req.params.appealId)) return bad(res, 'appealId must look like APL-XXXXXXXXXXXX');
  const body = req.body || {};
  try {
    const decided = await g.appeals.decide(req.params.appealId, { reviewer: req.reviewer, outcome: body.outcome, note: typeof body.note === 'string' ? body.note : '', applyToHold: body.applyToHold === true });
    res.json({ success: true, data: decided });
  } catch (err) {
    if (err instanceof AppealError) return appealErr(res, err);
    throw err;
  }
}));

router.get('/governance/reviewers', adminRead, govHandle(async (_req, res) => {
  const g = appealsOr503(res); if (!g) return;
  res.json({ success: true, data: await g.reviewers.list() });
}));

// Coverage matrix (phase e): open read; computed from the live registry so a new, unmapped policy shows up as an error.
router.get('/governance/coverage', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: buildCoverageMatrix({
    mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE, ...extensionCoverage()], policies: rt.registry.list(),
    controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS, ...extensionControls()], notes: [...CORE_NOTES, ...MARKETPLACE_NOTES, ...extensionNotes()]
  }) });
}));

// Cards (phase e): open, read-only; generated on request from the registries (E6). The label-derived appeal precision on a
// policy card is included only for the admin read token (F2); model cards read whitelisted model_card.json fields only.
router.get('/governance/cards', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const [policies, models] = await Promise.all([policyCardsFor(rt, { includeAppeals: isSafetyAdmin(req) }), buildModelCards({ getDb: rt.getDb })]);
  const ext = extensionModelCards({ registry: rt.registry, controls: rt.controls });   // e.g. the ATO model card (status read from the registry)
  models.cards.push(...ext.cards);
  models.unavailable.push(...ext.unavailable);
  res.json({ success: true, data: { policies, models } });
}));

router.get('/governance/cards/policies/:policyId', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!POLICY_ID.test(req.params.policyId) || !rt.registry.get(req.params.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  const [card] = await policyCardsFor(rt, { includeAppeals: isSafetyAdmin(req), policyId: req.params.policyId });
  res.json({ success: true, data: card });
}));

export default router;
