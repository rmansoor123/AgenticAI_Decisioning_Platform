// backend/services/trust-safety/scanners/scan-worker.js
/**
 * Consumes `safety.scan.requested` ({ scanId }) and runs the scan (spec §9.2). Scanners never block
 * the originating write; outcomes apply only on an effective `block` (shadow → allow → none).
 * A partial verdict (a layer exceeded the 60 s scan budget) is a retryable error: no outcome,
 * case or sample is taken from it. A MediaError is non-retryable (bad bytes stay bad).
 * The sweep republishes stale `requested` scans (lost publishes, retries) and resets
 * `processing` scans abandoned by a crash.
 * Single gateway instance assumed (b2a known limit): claim is read-check-write, not a CAS.
 */
import { pid } from 'node:process';
import { TARGETS } from './scan-store.js';

const TOPIC = 'safety.scan.requested';

class RetryableScanError extends Error {
  constructor(message) { super(message); this.name = 'RetryableScanError'; }
}

export class ScanWorker {
  constructor({ store, getEngine, preparers, outcomes, createReviewCase, sampler = null, eventBus = null, requester, getStreaming = null, groupId = 'safety-scanner', clock = Date.now, pollMs = 500, sweepMs = 60000, staleRequestedMs = 120000, stalePublishedMs = 1800000, staleProcessingMs = 600000, maxAttempts = 5 }) {
    Object.assign(this, { store, getEngine, preparers, outcomes, createReviewCase, sampler, eventBus, requester, getStreaming, groupId, clock, pollMs, sweepMs, staleRequestedMs, stalePublishedMs, staleProcessingMs, maxAttempts });
    this.consumerId = `scanner-${pid}`;
    this.timers = [];
    this.busy = false;
    this.group = null;
  }

  async start() {
    this.stop();
    const streaming = await this.getStreaming?.();
    if (streaming?.createConsumerGroup) {
      this.group = streaming.createConsumerGroup(this.groupId, TOPIC);
      this.group.addConsumer?.(this.consumerId);
      this._every(this.pollMs, () => this._poll(), 'poll');
    } else {
      console.warn('[scan-worker] streaming unavailable; scans cannot run until streaming is available');
    }
    this._every(this.sweepMs, () => this.sweep(), 'sweep');
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  _every(ms, fn, label) {
    const t = setInterval(() => { fn().catch(err => console.warn(`[scan-worker] ${label} failed:`, String(err?.message || err).slice(0, 200))); }, ms);
    t.unref?.();
    this.timers.push(t);
  }

  async _poll() {
    if (this.busy || !this.group) return;
    this.busy = true;
    try {
      const messages = (await this.group.poll(this.consumerId, 10)) || [];
      for (const m of messages) {
        let scanId = null;
        try {
          const value = typeof m === 'string' ? JSON.parse(m) : (m?.value ?? m);
          scanId = (typeof value === 'string' ? JSON.parse(value) : value)?.scanId ?? null;
        } catch {
          console.warn('[scan-worker] skipped an unparseable message');
        }
        if (typeof scanId === 'string' && scanId) {
          await this.process(scanId).catch(err => console.warn('[scan-worker] process failed:', String(err?.message || err).slice(0, 200)));
        }
      }
    } finally {
      this.busy = false;
    }
  }

  async process(scanId) {
    const scan = await this.store.get(scanId);
    if (!scan || scan.status !== 'requested') return scan;
    const now = () => new Date(this.clock()).toISOString();
    let current = await this.store.update(scanId, { status: 'processing', attempts: (scan.attempts || 0) + 1, startedAt: now() });
    try {
      const prepared = await this.preparers[scan.checkpoint](current);
      if (prepared?.missing) return this.store.update(scanId, { status: 'skipped', reason: 'target_missing', completedAt: now() });
      const engine = await this.getEngine();
      if (!engine) return this.store.update(scanId, { status: 'skipped', reason: 'safety_disabled', completedAt: now() });
      const verdict = await engine.check({ checkpoint: scan.checkpoint, content: prepared.content, contentType: prepared.contentType, context: prepared.context, agentId: null });
      if (verdict?.disabled === true) return this.store.update(scanId, { status: 'skipped', reason: 'safety_disabled', completedAt: now() });
      if (verdict?.partial === true) throw new RetryableScanError('partial_verdict');
      // SafetyEngine.check never throws: an internal failure comes back as allow + degraded ['safety_engine'].
      if (verdict?.error || (Array.isArray(verdict?.degraded) && verdict.degraded.includes('safety_engine'))) throw new RetryableScanError('engine_failure');
      const outcome = verdict.action === 'block'
        ? await this.outcomes[scan.checkpoint](current, prepared, verdict)
        : { applied: false, kind: null };
      const caseArgs = { kind: scan.checkpoint, verdict, sellerId: prepared.sellerId ?? scan.sellerId ?? null, entityId: scan.targetId, entityType: TARGETS[scan.checkpoint].targetType, content: prepared.caseContent, extra: { scanId } };
      let caseId = null;
      let sampledCaseId = null;
      if (verdict.action === 'escalate' || verdict.action === 'block') caseId = (await this.createReviewCase(caseArgs))?.caseId ?? null;
      else {
        // Sampling is best-effort: a failure must not fail (and so retry and duplicate) the scan.
        try { sampledCaseId = (await this.sampler?.maybeSample(caseArgs))?.caseId ?? null; } catch (err) {
          console.warn('[scan-worker] sampling failed:', String(err?.message || err).slice(0, 200));
        }
      }
      try { await prepared.afterCheck?.(); } catch (err) { console.warn('[scan-worker] afterCheck failed:', String(err?.message || err).slice(0, 200)); }
      current = await this.store.update(scanId, {
        status: 'done', verdictId: verdict.verdictId, action: verdict.action, wouldBeAction: verdict.wouldBeAction,
        triggeredPolicyId: verdict.triggeredPolicyId ?? null,
        policyScores: Object.fromEntries((verdict.policyResults || []).map(r => [r.policyId, r.score])),
        summary: prepared.summary ?? {}, outcome, caseId, sampledCaseId, degraded: verdict.degraded || [], completedAt: now(), error: null
      });
      this.eventBus?.publish('safety:scan:completed', { scanId, checkpoint: scan.checkpoint, action: verdict.action, wouldBeAction: verdict.wouldBeAction });
      return current;
    } catch (err) {
      const fatal = err?.name === 'MediaError';
      const attempts = fatal ? this.maxAttempts : current.attempts;
      return this.store.update(scanId, {
        status: attempts >= this.maxAttempts ? 'failed' : 'requested', attempts,
        error: fatal ? `media:${String(err.code).slice(0, 60)}` : String(err?.message || err).slice(0, 200)
      });
    }
  }

  /**
   * True when the scan's last produce succeeded after its last processing attempt: the message is
   * waiting in the topic, so a republish would only add a duplicate.
   */
  static isQueued(scan) {
    if (!scan.publishedAt || scan.publishError) return false;
    return !scan.startedAt || Date.parse(scan.publishedAt) > Date.parse(scan.startedAt);
  }

  async sweep() {
    const now = this.clock();
    const result = { republished: 0, reset: 0, failed: 0 };
    const processingCutoff = new Date(now - this.staleProcessingMs).toISOString();
    for (const scan of await this.store.listByStatus('processing', 200, { olderThanIso: processingCutoff })) {
      if (now - Date.parse(scan.startedAt || scan.requestedAt) <= this.staleProcessingMs) continue;
      if ((scan.attempts || 0) >= this.maxAttempts) {
        await this.store.update(scan.scanId, { status: 'failed', error: 'attempts_exhausted' });
        result.failed++;
        continue;
      }
      await this.store.update(scan.scanId, { status: 'requested' });
      result.reset++;
    }
    const requestedCutoff = new Date(now - this.staleRequestedMs).toISOString();
    for (const scan of await this.store.listByStatus('requested', 200, { olderThanIso: requestedCutoff })) {
      const since = Date.parse(scan.publishedAt || scan.requestedAt);
      if (ScanWorker.isQueued(scan)) {
        // Published fine and not yet picked up (e.g. a Kafka backlog): wait much longer, never fail it.
        if (now - since <= this.stalePublishedMs) continue;
        await this.requester.republish(scan);
        result.republished++;
        continue;
      }
      // Never published, last produce failed, or returned to `requested` after a processing attempt.
      if (now - since <= this.staleRequestedMs) continue;
      if ((scan.publishFailures || 0) >= this.maxAttempts) {
        await this.store.update(scan.scanId, { status: 'failed', error: 'publish_attempts_exhausted', lastError: scan.error || scan.publishError || null });
        result.failed++;
        continue;
      }
      await this.requester.republish(scan);
      result.republished++;
    }
    return result;
  }
}
