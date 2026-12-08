// backend/services/trust-safety/scanners/scan-requester.js
/**
 * ScanRequester — the transactional-outbox producer for async scans (spec §9.2).
 * The scan row is persisted BEFORE `{ scanId }` is published to Kafka; a failed publish is
 * logged and the scan stays `requested` for the worker's sweep to republish. Never throws on
 * a publish failure, so the originating write is never blocked by the scanner.
 * Payloads carry only the scan id (no content, no media).
 */
import { SCAN_CHECKPOINTS } from '../../../agents/core/safety/constants.js';

export class ScanRequester {
  constructor({ store, getStreaming, topic = 'safety.scan.requested', clock = Date.now }) {
    this.store = store;
    this.getStreaming = getStreaming;
    this.topic = topic;
    this.clock = clock;
    this._locks = new Map();
  }

  /** In-process per-key promise-chain lock (b2a messaging pattern): serialises dedupe + create per target. */
  _withLock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this._locks.set(key, tail);
    tail.then(() => { if (this._locks.get(key) === tail) this._locks.delete(key); });
    return run;
  }

  async requestScan({ checkpoint, targetId, sellerId = null, reason = 'write', requestedBy, note } = {}) {
    if (!SCAN_CHECKPOINTS.includes(checkpoint)) throw new Error(`checkpoint must be one of ${SCAN_CHECKPOINTS.join(', ')}`);
    if (typeof targetId !== 'string' || !targetId || targetId.length > 128) throw new Error('targetId must be a non-empty string of at most 128 characters');
    return this._withLock(`${checkpoint}:${targetId}`, async () => {
      const open = await this.store.findOpen(checkpoint, targetId);
      if (open) return { scan: open, deduped: true };
      const created = await this.store.create({ checkpoint, targetId, sellerId, reason, ...(requestedBy ? { requestedBy } : {}), ...(note ? { note } : {}) });
      const scan = await this._publish(created);
      return { scan, deduped: false };
    });
  }

  /**
   * Publishes the scan again (sweep recovery). `publishAttempts` counts every produce;
   * `publishFailures` counts only failed produces (what the sweep's exhaustion uses).
   */
  republish(scan) {
    return this._publish(scan);
  }

  async _publish(scan) {
    // Record the attempt BEFORE producing: once the message is out, the worker may claim the scan
    // at any moment, and a later read-merge-write here could clobber its `processing` state.
    const marked = await this.store.update(scan.scanId, {
      publishAttempts: (scan.publishAttempts || 0) + 1,
      publishedAt: new Date(this.clock()).toISOString(),
      publishError: null
    });
    try {
      const streaming = await this.getStreaming?.();
      if (!streaming?.produce) throw new Error('streaming unavailable');
      await streaming.produce(this.topic, scan.targetId, { scanId: scan.scanId });
      return marked;
    } catch (err) {
      // A failed produce normally delivered nothing, so no worker holds this scan; roll publishedAt
      // back so the sweep treats it as never published (a rare delivered-but-errored produce only
      // costs a duplicate message, which the worker skips by status).
      const message = String(err?.message || err).slice(0, 200);
      console.warn(`[scan-requester] publish of ${scan.scanId} failed; left requested for the sweep: ${message}`);
      try {
        return await this.store.update(scan.scanId, { publishedAt: scan.publishedAt ?? null, publishError: message, publishFailures: (scan.publishFailures || 0) + 1 });
      } catch (updateErr) {
        console.warn(`[scan-requester] could not record publish failure for ${scan.scanId}: ${updateErr.message}`);
        return marked;
      }
    }
  }
}
