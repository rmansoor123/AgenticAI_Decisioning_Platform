// backend/services/trust-safety/api/index.js
/**
 * AI Trust & Safety API — /api/trust-safety
 * Every mutating route requires an "actor" (recorded on the change).
 */
import express from 'express';
import { getSafetyRuntime } from '../../../agents/core/safety/index.js';
import { LIFECYCLE } from '../../../agents/core/safety/constants.js';
import { PolicyGateError } from '../../../agents/core/safety/policy-registry.js';

const router = express.Router();
let initError = null;

export function setSafetyInitError(err) {
  initError = err;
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

router.get('/status', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: { enabled: true, layers: rt.cascade.installedLayerNames(), policyCount: rt.registry.list().length, controls: rt.controls.snapshot() } });
}));

router.get('/stats', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: { verdicts: rt.verdictStore.getStats(), containment: rt.events.getStats() } });
}));

router.get('/verdicts/recent', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.verdictStore.getRecent(parseLimit(req.query.limit, 50)) });
}));

router.get('/verdicts', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const { checkpoint, action, agentId, policyId } = req.query;
  res.json({ success: true, data: await rt.verdictStore.list({ limit: parseLimit(req.query.limit, 100), checkpoint, action, agentId, policyId }) });
}));

router.get('/verdicts/:verdictId', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const verdict = await rt.verdictStore.get(req.params.verdictId);
  if (!verdict) return res.status(404).json({ success: false, error: 'Verdict not found' });
  res.json({ success: true, data: verdict });
}));

router.post('/check', handle(async (req, res) => {
  const body = req.body || {};
  const rt = runtimeOr503(res); if (!rt) return;
  const { checkpoint, content, contentType, agentId } = body || {};
  if (!checkpoint || content === undefined) return res.status(400).json({ success: false, error: 'checkpoint and content are required' });
  const verdict = await rt.engine.check({ checkpoint, content, contentType: contentType || (typeof content === 'string' ? 'text' : 'json'), agentId: agentId || null, dryRun: true });
  res.json({ success: true, data: verdict });
}));

router.get('/policies', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.registry.list() });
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
  const changes = body.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return bad(res, 'changes must be an object');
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
  res.json({ success: true, data: await rt.registry.setMode(req.params.policyId, mode, { actor, reason, overrideGates }) });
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
  res.json({ success: true, data: rt.events.getRecent(parseLimit(req.query.limit, 50)) });
}));

router.get('/containment/events', handle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: await rt.events.list({ limit: parseLimit(req.query.limit, 100), agentId: req.query.agentId, type: req.query.type }) });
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

export default router;
