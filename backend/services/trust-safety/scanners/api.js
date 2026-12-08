// backend/services/trust-safety/scanners/api.js
/**
 * Admin-gated scans API for the Content Moderation page. Reads need the admin token;
 * the manual rescan needs it plus an actor. Responses never carry media bytes (scan
 * summaries are byte-free; /media returns a data URL on demand with no-store) and
 * cluster members never carry perceptual hashes.
 */
import express from 'express';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../api/admin-auth.js';
import { getSafetyRuntime } from '../../../agents/core/safety/index.js';
import { parseMedia, MediaError } from '../media-forensics/media.js';

const ACTIONS = ['allow', 'flag', 'escalate', 'block'];
const parse = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const str = (v) => (typeof v === 'string' && v ? v : undefined);
const num = (v, def, min, max) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
};
const tally = (obj, key) => { if (key) obj[key] = (obj[key] || 0) + 1; };

export function createScansRouter({ getScanning = () => null, getRuntime = getSafetyRuntime, getDb } = {}) {
  const router = express.Router();
  const read = requireSafetyAdminRead();
  const write = requireSafetyAdmin();

  // Auth first (401 before 503), then the disabled check, then the handler.
  const route = (method, path, auth, handler) => router[method](path, auth, async (req, res) => {
    const scanning = getScanning();
    if (!scanning) return res.status(503).json({ success: false, error: 'scanners_disabled' });
    try { await handler(req, res, scanning); } catch (err) {
      console.error('[scans-api]', `${method.toUpperCase()} ${path}`, err?.message);
      if (res.headersSent) return;
      res.status(500).json({ success: false, error: 'scans_api_error' });
    }
  });

  route('get', '/', read, async (req, res, { scanStore }) => {
    const q = req.query;
    const scans = await scanStore.list({
      checkpoint: str(q.checkpoint), status: str(q.status), action: str(q.action),
      wouldBe: str(q.wouldBe), sellerId: str(q.sellerId), limit: num(q.limit, 100, 1, 500)
    });
    res.json({ success: true, data: { scans } });
  });

  route('get', '/stats', read, async (req, res, { scanStore }) => {
    const scans = await scanStore.list({ limit: 1000 });
    const byCheckpoint = {};
    for (const s of scans) {
      const c = (byCheckpoint[s.checkpoint] ||= {
        total: 0,
        byAction: Object.fromEntries(ACTIONS.map(a => [a, 0])),
        byWouldBe: Object.fromEntries(ACTIONS.map(a => [a, 0])),
        byStatus: {}
      });
      c.total++;
      tally(c.byAction, s.action);
      tally(c.byWouldBe, s.wouldBeAction);
      tally(c.byStatus, s.status);
    }
    res.json({ success: true, data: { byCheckpoint } });
  });

  route('get', '/clusters', read, async (req, res, { phashIndex }) => {
    if (!phashIndex) return res.status(503).json({ success: false, error: 'scanners_disabled' });
    const maxDistance = num(req.query.maxDistance, 6, 0, 10);
    const { clusters, truncated } = await phashIndex.clusters({ maxDistance });
    res.json({
      success: true,
      data: {
        clusters: clusters.map(c => ({ members: c.members.map(m => ({ imageId: m.imageId, sellerId: m.sellerId ?? null })), sellerCount: c.sellerCount })),
        truncated: Boolean(truncated)
      }
    });
  });

  route('get', '/:scanId', read, async (req, res, { scanStore }) => {
    const scan = await scanStore.get(req.params.scanId);
    if (!scan) return res.status(404).json({ success: false, error: 'not_found' });
    const verdict = scan.verdictId ? ((await getRuntime()?.verdictStore?.get(scan.verdictId)) ?? null) : null;
    res.json({ success: true, data: { scan, verdict, caseId: scan.caseId ?? null, sampledCaseId: scan.sampledCaseId ?? null } });
  });

  route('get', '/:scanId/media', read, async (req, res, { scanStore }) => {
    const scan = await scanStore.get(req.params.scanId);
    if (!scan) return res.status(404).json({ success: false, error: 'not_found' });
    if (scan.checkpoint !== 'image' && scan.checkpoint !== 'document') return res.status(404).json({ success: false, error: 'no_media' });
    const row = parse(await getDb().getById('seller_images', 'image_id', scan.targetId));
    if (!row?.imageData) return res.status(404).json({ success: false, error: 'no_media' });
    try {
      const { mimeType, dataUrl } = parseMedia(row.imageData);
      res.set('Cache-Control', 'no-store');
      res.json({ success: true, data: { mimeType, dataUrl } });
    } catch (err) {
      if (err instanceof MediaError) return res.status(422).json({ success: false, error: 'invalid_media' });
      throw err;
    }
  });

  route('post', '/:scanId/rescan', write, async (req, res, { scanStore, scanRequester }) => {
    const { actor, reason } = req.body || {};
    if (typeof actor !== 'string' || actor.length < 1 || actor.length > 200) return res.status(400).json({ success: false, error: 'invalid_actor' });
    if (reason !== undefined && (typeof reason !== 'string' || reason.length < 1 || reason.length > 200)) return res.status(400).json({ success: false, error: 'invalid_reason' });
    const scan = await scanStore.get(req.params.scanId);
    if (!scan) return res.status(404).json({ success: false, error: 'not_found' });
    const { scan: next, deduped } = await scanRequester.requestScan({
      checkpoint: scan.checkpoint, targetId: scan.targetId, sellerId: scan.sellerId, reason: 'manual_rescan', requestedBy: actor, ...(reason ? { note: reason } : {})
    });
    res.status(202).json({ success: true, data: { scanId: next.scanId, deduped } });
  });

  return router;
}

export default createScansRouter;
