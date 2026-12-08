import { describe, it, expect, vi, afterEach } from 'vitest';
import { ScanStore } from '../scanners/scan-store.js';
import { ScanWorker } from '../scanners/scan-worker.js';
import { ScanRequester } from '../scanners/scan-requester.js';
import { MediaError } from '../media-forensics/media.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const verdictFor = (action, over = {}) => ({
  verdictId: 'SV-1', action, wouldBeAction: over.wouldBeAction ?? action, triggeredPolicyId: action === 'allow' ? null : 'TS-LST-SCAM',
  policyResults: [{ policyId: 'TS-LST-SCAM', score: 0.83 }, { policyId: 'TS-LST-PROHIBITED', score: 0.1 }], degraded: [], partial: false, ...over
});

function setup({ verdict = verdictFor('allow'), engine, prepared, preparer, afterCheck, sampler, maxAttempts = 3 } = {}) {
  const db = fakeQueryDb();
  let ms = Date.parse('2026-12-07T10:00:00Z');
  const clock = () => ms;
  const advance = (d) => { ms += d; };
  const store = new ScanStore({ getDb: () => db, clock });
  const order = [];
  const prep = prepared ?? {
    content: 'Title: x', contentType: 'text', context: { listing: { price: 1 } }, sellerId: 'SEL-1', caseContent: 'Title: x', summary: { priceStats: { median: 1, n: 1 } },
    afterCheck: afterCheck ?? vi.fn(async () => { order.push('afterCheck'); })
  };
  const preparers = { listing: vi.fn(preparer || (async () => prep)), image: vi.fn(async () => prep), document: vi.fn(async () => prep), review: vi.fn(async () => prep) };
  const eng = engine ?? { check: vi.fn(async () => { order.push('check'); return structuredClone(verdict); }) };
  const outcomes = { listing: vi.fn(async () => ({ applied: true, kind: 'listing_suspended' })) };
  const createReviewCase = vi.fn(async () => ({ caseId: 'CASE-1' }));
  const samp = sampler === undefined ? { maybeSample: vi.fn(async () => ({ caseId: 'CASE-S' })) } : sampler;
  const eventBus = { publish: vi.fn() };
  const requester = { republish: vi.fn(async (scan) => store.update(scan.scanId, { publishAttempts: (scan.publishAttempts || 0) + 1, publishedAt: new Date(clock()).toISOString() })) };
  const worker = new ScanWorker({ store, getEngine: () => eng, preparers, outcomes, createReviewCase, sampler: samp, eventBus, requester, clock, maxAttempts, staleRequestedMs: 120000, staleProcessingMs: 600000 });
  const newScan = (over = {}) => store.create({ checkpoint: 'listing', targetId: 'LST-1', sellerId: 'SEL-1', reason: 'write', ...over });
  return { db, store, worker, clock, preparers, engine: eng, outcomes, createReviewCase, sampler: samp, eventBus, requester, order, prep, advance, newScan };
}

afterEach(() => vi.restoreAllMocks());

describe('ScanWorker.process', () => {
  it('allow → done, no outcome, no case, sampler called once', async () => {
    const t = setup();
    const s = await t.newScan();
    const done = await t.worker.process(s.scanId);
    expect(t.engine.check).toHaveBeenCalledWith({ checkpoint: 'listing', content: 'Title: x', contentType: 'text', context: { listing: { price: 1 } }, agentId: null });
    expect(t.outcomes.listing).not.toHaveBeenCalled();
    expect(t.createReviewCase).not.toHaveBeenCalled();
    expect(t.sampler.maybeSample).toHaveBeenCalledTimes(1);
    expect(t.sampler.maybeSample).toHaveBeenCalledWith(expect.objectContaining({ kind: 'listing', sellerId: 'SEL-1', entityId: 'LST-1', entityType: 'listing', content: 'Title: x', extra: { scanId: s.scanId } }));
    expect(done).toMatchObject({
      status: 'done', attempts: 1, verdictId: 'SV-1', action: 'allow', wouldBeAction: 'allow', triggeredPolicyId: null,
      policyScores: { 'TS-LST-SCAM': 0.83, 'TS-LST-PROHIBITED': 0.1 }, summary: { priceStats: { median: 1, n: 1 } },
      outcome: { applied: false, kind: null }, caseId: null, sampledCaseId: 'CASE-S', degraded: [], startedAt: expect.any(String), completedAt: expect.any(String)
    });
    expect(await t.store.get(s.scanId)).toEqual(done);
  });

  it('escalate → case with extra.scanId, no outcome, sampler not called', async () => {
    const t = setup({ verdict: verdictFor('escalate') });
    const s = await t.newScan();
    const done = await t.worker.process(s.scanId);
    expect(t.createReviewCase).toHaveBeenCalledWith({ kind: 'listing', verdict: expect.objectContaining({ verdictId: 'SV-1' }), sellerId: 'SEL-1', entityId: 'LST-1', entityType: 'listing', content: 'Title: x', extra: { scanId: s.scanId } });
    expect(t.outcomes.listing).not.toHaveBeenCalled();
    expect(t.sampler.maybeSample).not.toHaveBeenCalled();
    expect(done).toMatchObject({ status: 'done', action: 'escalate', caseId: 'CASE-1', sampledCaseId: null, outcome: { applied: false, kind: null } });
  });

  it('block → outcome applied and case created', async () => {
    const t = setup({ verdict: verdictFor('block') });
    const s = await t.newScan();
    const done = await t.worker.process(s.scanId);
    expect(t.outcomes.listing).toHaveBeenCalledWith(expect.objectContaining({ scanId: s.scanId }), t.prep, expect.objectContaining({ action: 'block' }));
    expect(t.createReviewCase).toHaveBeenCalledTimes(1);
    expect(done).toMatchObject({ status: 'done', action: 'block', outcome: { applied: true, kind: 'listing_suspended' }, caseId: 'CASE-1' });
  });

  it('a shadow would-be block (effective allow) applies no outcome', async () => {
    const t = setup({ verdict: verdictFor('allow', { wouldBeAction: 'block' }) });
    const s = await t.newScan();
    const done = await t.worker.process(s.scanId);
    expect(t.outcomes.listing).not.toHaveBeenCalled();
    expect(t.createReviewCase).not.toHaveBeenCalled();
    expect(done).toMatchObject({ action: 'allow', wouldBeAction: 'block', outcome: { applied: false, kind: null } });
  });

  it('a duplicate process of a done scan is skipped', async () => {
    const t = setup();
    const s = await t.newScan();
    await t.worker.process(s.scanId);
    const again = await t.worker.process(s.scanId);
    expect(again.status).toBe('done');
    expect(t.engine.check).toHaveBeenCalledTimes(1);
    expect(t.preparers.listing).toHaveBeenCalledTimes(1);
    expect(await t.worker.process('SCN-NOPE')).toBeNull();
  });

  it('an engine throw → requested with attempts 1, then failed after maxAttempts', async () => {
    const t = setup({ engine: { check: vi.fn(async () => { throw new Error('judge exploded'); }) }, maxAttempts: 3 });
    const s = await t.newScan();
    const first = await t.worker.process(s.scanId);
    expect(first).toMatchObject({ status: 'requested', attempts: 1, error: 'judge exploded' });
    await t.worker.process(s.scanId);
    const third = await t.worker.process(s.scanId);
    expect(third).toMatchObject({ status: 'failed', attempts: 3 });
    expect(t.createReviewCase).not.toHaveBeenCalled();
  });

  it('the engine failure shape (allow + degraded safety_engine + error) is a retryable engine_failure', async () => {
    const failure = { verdictId: 'SV-X', checkpoint: 'listing', action: 'allow', wouldBeAction: 'allow', triggeredPolicyId: null, policyResults: [], layers: [], degraded: ['safety_engine'], partial: false, cacheHit: false, quarantined: false, killSwitch: false, costUsd: 0, latencyMs: 1, late: false, error: 'registry exploded' };
    const t = setup({ verdict: failure, maxAttempts: 2 });
    const s = await t.newScan();
    expect(await t.worker.process(s.scanId)).toMatchObject({ status: 'requested', attempts: 1, error: 'engine_failure' });
    expect(t.outcomes.listing).not.toHaveBeenCalled();
    expect(t.createReviewCase).not.toHaveBeenCalled();
    expect(t.sampler.maybeSample).not.toHaveBeenCalled();
    expect(t.prep.afterCheck).not.toHaveBeenCalled();
    expect(t.eventBus.publish).not.toHaveBeenCalled();
    expect(await t.worker.process(s.scanId)).toMatchObject({ status: 'failed', attempts: 2, error: 'engine_failure' });
  });

  it('degraded safety_engine without an error field is still engine_failure', async () => {
    const t = setup({ verdict: verdictFor('allow', { degraded: ['safety_engine'] }) });
    expect((await t.worker.process((await t.newScan()).scanId)).error).toBe('engine_failure');
  });

  it('a disabled-engine verdict → skipped with safety_disabled', async () => {
    const t = setup({ verdict: { ...verdictFor('allow'), disabled: true } });
    const s = await t.newScan();
    expect(await t.worker.process(s.scanId)).toMatchObject({ status: 'skipped', reason: 'safety_disabled' });
    expect(t.sampler.maybeSample).not.toHaveBeenCalled();
    expect(t.eventBus.publish).not.toHaveBeenCalled();
  });

  it('an error message does not echo content beyond 200 chars', async () => {
    const t = setup({ engine: { check: vi.fn(async () => { throw new Error('x'.repeat(500)); }) } });
    const s = await t.newScan();
    expect((await t.worker.process(s.scanId)).error).toHaveLength(200);
  });

  it('a partial verdict is a retryable error: no outcome, case or sample', async () => {
    const t = setup({ verdict: verdictFor('block', { partial: true }) });
    const s = await t.newScan();
    const r = await t.worker.process(s.scanId);
    expect(r).toMatchObject({ status: 'requested', attempts: 1, error: 'partial_verdict' });
    expect(t.outcomes.listing).not.toHaveBeenCalled();
    expect(t.createReviewCase).not.toHaveBeenCalled();
    expect(t.sampler.maybeSample).not.toHaveBeenCalled();
    expect(t.prep.afterCheck).not.toHaveBeenCalled();
    expect(t.eventBus.publish).not.toHaveBeenCalled();
  });

  it('a MediaError is non-retryable → failed with media:<code>', async () => {
    const t = setup({ preparer: async () => { throw new MediaError('unsupported_type'); } });
    const s = await t.newScan();
    const r = await t.worker.process(s.scanId);
    expect(r).toMatchObject({ status: 'failed', error: 'media:unsupported_type', attempts: 3 });
    expect(t.engine.check).not.toHaveBeenCalled();
  });

  it('afterCheck runs after the check, and its failure does not fail the scan', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ok = setup();
    await ok.worker.process((await ok.newScan()).scanId);
    expect(ok.order).toEqual(['check', 'afterCheck']);

    const bad = setup({ afterCheck: vi.fn(async () => { throw new Error('index down'); }) });
    const r = await bad.worker.process((await bad.newScan()).scanId);
    expect(r.status).toBe('done');
    expect(warn).toHaveBeenCalled();
  });

  it('publishes safety:scan:completed with no content fields', async () => {
    const t = setup({ verdict: verdictFor('escalate', { wouldBeAction: 'block' }) });
    const s = await t.newScan();
    await t.worker.process(s.scanId);
    expect(t.eventBus.publish).toHaveBeenCalledTimes(1);
    const [type, payload] = t.eventBus.publish.mock.calls[0];
    expect(type).toBe('safety:scan:completed');
    expect(payload).toEqual({ scanId: s.scanId, checkpoint: 'listing', action: 'escalate', wouldBeAction: 'block' });
  });

  it('{ missing: true } → skipped with target_missing', async () => {
    const t = setup({ preparer: async () => ({ missing: true }) });
    const s = await t.newScan();
    const r = await t.worker.process(s.scanId);
    expect(r).toMatchObject({ status: 'skipped', reason: 'target_missing' });
    expect(t.engine.check).not.toHaveBeenCalled();
  });

  it('no engine (safety disabled) → skipped with safety_disabled', async () => {
    const t = setup();
    t.worker.getEngine = () => null;
    const s = await t.newScan();
    expect(await t.worker.process(s.scanId)).toMatchObject({ status: 'skipped', reason: 'safety_disabled' });
  });
});

describe('ScanWorker.sweep', () => {
  it('republishes stale requested scans and leaves fresh ones', async () => {
    const t = setup();
    const stale = await t.newScan({ targetId: 'L-STALE' });
    t.advance(200_000);
    await t.newScan({ targetId: 'L-FRESH' });
    const r = await t.worker.sweep();
    expect(r).toEqual({ republished: 1, reset: 0, failed: 0 });
    expect(t.requester.republish).toHaveBeenCalledTimes(1);
    expect(t.requester.republish.mock.calls[0][0].scanId).toBe(stale.scanId);
    // just republished → not stale again until staleRequestedMs passes
    expect(await t.worker.sweep()).toEqual({ republished: 0, reset: 0, failed: 0 });
  });

  it('resets stale processing scans to requested', async () => {
    const t = setup();
    const s = await t.newScan();
    await t.store.update(s.scanId, { status: 'processing', attempts: 1, startedAt: new Date(Date.parse('2026-12-07T10:00:00Z')).toISOString() });
    t.advance(300_000);
    expect((await t.worker.sweep()).reset).toBe(0);
    t.advance(400_000);
    const r = await t.worker.sweep();
    expect(r.reset).toBe(1);
    expect((await t.store.get(s.scanId)).status).toBe('requested');
  });

  it('fails a stale processing scan that already used maxAttempts', async () => {
    const t = setup({ maxAttempts: 3 });
    const s = await t.newScan();
    await t.store.update(s.scanId, { status: 'processing', attempts: 3, startedAt: '2026-12-07T10:00:00.000Z' });
    t.advance(700_000);
    expect(await t.worker.sweep()).toEqual({ republished: 0, reset: 0, failed: 1 });
    expect(await t.store.get(s.scanId)).toMatchObject({ status: 'failed', error: 'attempts_exhausted' });
  });

  it('a published scan queued in a backlog is neither failed nor republished for 30 min, then republished without counting', async () => {
    const t = setup({ maxAttempts: 3 });
    const real = new ScanRequester({ store: t.store, getStreaming: () => ({ produce: async () => ({}) }), clock: () => t.clock() });
    t.worker.requester = real;
    const spy = vi.spyOn(real, 'republish');
    const { scan } = await real.requestScan({ checkpoint: 'listing', targetId: 'LST-Q' });
    for (let i = 0; i < 5; i++) {
      t.advance(5 * 60_000); // 25 min total, all under stalePublishedMs
      expect(await t.worker.sweep()).toEqual({ republished: 0, reset: 0, failed: 0 });
    }
    expect(spy).not.toHaveBeenCalled();
    t.advance(6 * 60_000); // 31 min since publish
    expect(await t.worker.sweep()).toEqual({ republished: 1, reset: 0, failed: 0 });
    const after = await t.store.get(scan.scanId);
    expect(after).toMatchObject({ status: 'requested', publishAttempts: 2 });
    expect(after.publishFailures ?? 0).toBe(0);
    t.advance(5 * 60_000);
    expect(await t.worker.sweep()).toEqual({ republished: 0, reset: 0, failed: 0 });
  });

  it('repeated produce failures fail the scan after maxAttempts, keeping the earlier real error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ maxAttempts: 3 });
    const real = new ScanRequester({ store: t.store, getStreaming: () => ({ produce: async () => { throw new Error('broker down'); } }), clock: () => t.clock() });
    t.worker.requester = real;
    const { scan } = await real.requestScan({ checkpoint: 'listing', targetId: 'LST-F' }); // failure 1
    await t.store.update(scan.scanId, { error: 'judge exploded' });
    for (let i = 0; i < 2; i++) { t.advance(200_000); expect((await t.worker.sweep()).republished).toBe(1); } // failures 2, 3
    expect((await t.store.get(scan.scanId)).publishFailures).toBe(3);
    t.advance(200_000);
    expect(await t.worker.sweep()).toEqual({ republished: 0, reset: 0, failed: 1 });
    expect(await t.store.get(scan.scanId)).toMatchObject({ status: 'failed', error: 'publish_attempts_exhausted', lastError: 'judge exploded' });
  });

  it('a scan returned to requested after a processing attempt is republished on the short cadence', async () => {
    const t = setup({ engine: { check: vi.fn(async () => { throw new Error('boom'); }) } });
    const real = new ScanRequester({ store: t.store, getStreaming: () => ({ produce: async () => ({}) }), clock: () => t.clock() });
    t.worker.requester = real;
    const { scan } = await real.requestScan({ checkpoint: 'listing', targetId: 'LST-R' });
    t.advance(1000);
    expect((await t.worker.process(scan.scanId)).status).toBe('requested');
    t.advance(200_000);
    expect((await t.worker.sweep()).republished).toBe(1);
  });
});

describe('ScanWorker sampler failure', () => {
  it('a rejecting sampler never fails the scan', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ sampler: { maybeSample: vi.fn(async () => { throw new Error('sampler down'); }) } });
    const s = await t.newScan();
    const done = await t.worker.process(s.scanId);
    expect(done).toMatchObject({ status: 'done', sampledCaseId: null, attempts: 1 });
    expect(t.order).toEqual(['check', 'afterCheck']);
    expect(warn.mock.calls.some(c => String(c[0]).includes('sampling failed'))).toBe(true);
  });
});

describe('ScanWorker consumer', () => {
  it('start() joins the consumer group and processes polled { scanId } messages', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const s = await t.newScan();
      const messages = [{ key: 'LST-1', value: { scanId: s.scanId } }, { value: JSON.stringify({ scanId: 'SCN-NOPE' }) }];
      const group = { addConsumer: vi.fn(), poll: vi.fn(() => messages.splice(0)) };
      const streaming = { createConsumerGroup: vi.fn(() => group) };
      t.worker.getStreaming = () => streaming;
      t.worker.groupId = 'safety-scanner-test';
      await t.worker.start();
      expect(streaming.createConsumerGroup).toHaveBeenCalledWith('safety-scanner-test', 'safety.scan.requested');
      expect(group.addConsumer).toHaveBeenCalledWith(t.worker.consumerId);
      await vi.advanceTimersByTimeAsync(t.worker.pollMs + 10);
      t.worker.stop();
      expect((await t.store.get(s.scanId)).status).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('start() without streaming warns that scans cannot run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup();
    t.worker.getStreaming = async () => null;
    await t.worker.start();
    t.worker.stop();
    expect(warn).toHaveBeenCalledWith('[scan-worker] streaming unavailable; scans cannot run until streaming is available');
  });

  it('defaults groupId to safety-scanner', () => {
    expect(setup().worker.groupId).toBe('safety-scanner');
  });
});
