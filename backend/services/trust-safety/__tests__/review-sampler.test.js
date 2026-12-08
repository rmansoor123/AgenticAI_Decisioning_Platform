import { describe, it, expect, vi } from 'vitest';
import { ReviewSampler, parseSampleRates } from '../review-queue/review-sampler.js';

const verdict = (wouldBeAction = 'allow', over = {}) => ({
  verdictId: `SV-${Math.random().toString(16).slice(2, 10)}`, action: 'allow', wouldBeAction,
  policyResults: [{ policyId: 'P1', effectiveMode: 'shadow' }], ...over
});
const args = (v, extra = {}) => ({ kind: 'message', verdict: v, sellerId: 'SEL-1', entityId: 'M1', entityType: 'message', content: 'hi', extra });
const make = (over = {}) => {
  const createReviewCase = vi.fn(async () => ({ caseId: 'CASE-1' }));
  const sampler = new ReviewSampler({ createReviewCase, random: () => 0, ...over });
  return { sampler, createReviewCase };
};
// Stub ioredis with NX / INCR / EXPIRE semantics.
const stubRedis = () => {
  const kv = new Map();
  return {
    kv,
    set: vi.fn(async (k, v, ...opts) => { if (opts.includes('NX') && kv.has(k)) return null; kv.set(k, v); return 'OK'; }),
    incr: vi.fn(async (k) => { const n = (Number(kv.get(k)) || 0) + 1; kv.set(k, n); return n; }),
    decr: vi.fn(async (k) => { const n = (Number(kv.get(k)) || 0) - 1; kv.set(k, n); return n; }),
    del: vi.fn(async (k) => (kv.delete(k) ? 1 : 0)),
    expire: vi.fn(async () => 1)
  };
};

describe('parseSampleRates', () => {
  it('defaults', () => expect(parseSampleRates()).toEqual({ block: 1, escalate: 1, flag: 0.5, allow: 0.02 }));
  it('overrides, clamps and ignores garbage', () => {
    expect(parseSampleRates('allow:0.1,flag:7,block:-2,escalate:abc,bogus:1,nocolon,flag')).toEqual({ block: 0, escalate: 1, flag: 1, allow: 0.1 });
    expect(parseSampleRates('')).toEqual({ block: 1, escalate: 1, flag: 0.5, allow: 0.02 });
    expect(parseSampleRates(null)).toEqual({ block: 1, escalate: 1, flag: 0.5, allow: 0.02 });
  });
});

describe('ReviewSampler.maybeSample', () => {
  it('skips missing, dry-run, partial, verdictId-less and policy-less verdicts', async () => {
    const { sampler, createReviewCase } = make();
    expect(await sampler.maybeSample(args(null))).toBeNull();
    expect(await sampler.maybeSample(args(verdict('allow', { dryRun: true })))).toBeNull();
    expect(await sampler.maybeSample(args(verdict('allow', { partial: true })))).toBeNull();
    expect(await sampler.maybeSample(args(verdict('allow', { verdictId: undefined })))).toBeNull();
    expect(await sampler.maybeSample(args(verdict('allow', { policyResults: [] })))).toBeNull();
    expect(createReviewCase).not.toHaveBeenCalled();
  });

  it('skips escalate and block verdicts (already have a case)', async () => {
    const { sampler, createReviewCase } = make();
    expect(await sampler.maybeSample(args(verdict('block', { action: 'block' })))).toBeNull();
    expect(await sampler.maybeSample(args(verdict('escalate', { action: 'escalate' })))).toBeNull();
    expect(createReviewCase).not.toHaveBeenCalled();
  });

  it('samples by stratum with the random draw', async () => {
    let r = 0.01;
    const { sampler, createReviewCase } = make({ random: () => r });
    expect(await sampler.maybeSample(args(verdict('allow')))).toMatchObject({ caseId: 'CASE-1', stratum: 'allow' });
    r = 0.5;
    expect(await sampler.maybeSample(args(verdict('allow')))).toBeNull();
    expect(await sampler.maybeSample(args(verdict('flag')))).toBeNull(); // 0.5 >= 0.5
    r = 0.49;
    expect(await sampler.maybeSample(args(verdict('flag')))).toMatchObject({ stratum: 'flag' });
    r = 0.99;
    expect(await sampler.maybeSample(args(verdict('block')))).toMatchObject({ stratum: 'block' }); // 100% of would-be blocks
    expect(createReviewCase).toHaveBeenCalledTimes(3);
  });

  it('samples once per verdictId (memory)', async () => {
    const { sampler, createReviewCase } = make();
    const v = verdict('flag');
    expect(await sampler.maybeSample(args(v))).not.toBeNull();
    expect(await sampler.maybeSample(args(v))).toBeNull();
    expect(createReviewCase).toHaveBeenCalledTimes(1);
  });

  it('samples once per verdictId (Redis NX) and uses the documented key and TTL', async () => {
    const redis = stubRedis();
    const { sampler, createReviewCase } = make({ redisProvider: () => redis });
    const v = verdict('flag');
    expect(await sampler.maybeSample(args(v))).not.toBeNull();
    expect(await sampler.maybeSample(args(v))).toBeNull();
    expect(redis.set).toHaveBeenCalledWith(`safety:review-sample:v:${v.verdictId}`, '1', 'EX', 172800, 'NX');
    expect(createReviewCase).toHaveBeenCalledTimes(1);
  });

  it('daily cap reached returns null (memory and Redis)', async () => {
    for (const redisProvider of [() => null, (() => { const r = stubRedis(); return () => r; })()]) {
      const { sampler, createReviewCase } = make({ dailyCap: 2, redisProvider });
      expect(await sampler.maybeSample(args(verdict('flag')))).not.toBeNull();
      expect(await sampler.maybeSample(args(verdict('flag')))).not.toBeNull();
      expect(await sampler.maybeSample(args(verdict('flag')))).toBeNull();
      expect(createReviewCase).toHaveBeenCalledTimes(2);
    }
  });

  it('the day key rolls with the clock (UTC) and sets expiry on first increment', async () => {
    const redis = stubRedis();
    let now = Date.parse('2026-12-07T23:59:00Z');
    const { sampler } = make({ dailyCap: 1, redisProvider: () => redis, clock: () => now });
    expect(await sampler.maybeSample(args(verdict('flag')))).not.toBeNull();
    expect(await sampler.maybeSample(args(verdict('flag')))).toBeNull();
    now = Date.parse('2026-12-08T00:01:00Z');
    expect(await sampler.maybeSample(args(verdict('flag')))).not.toBeNull();
    expect(redis.kv.has('safety:review-sample:day:2026-12-07')).toBe(true);
    expect(redis.kv.has('safety:review-sample:day:2026-12-08')).toBe(true);
    expect(redis.expire).toHaveBeenCalledWith('safety:review-sample:day:2026-12-07', 172800);
    expect(redis.expire).toHaveBeenCalledTimes(2);
  });

  it('day key rolls in memory mode too', async () => {
    let now = Date.parse('2026-12-07T23:59:00Z');
    const { sampler } = make({ dailyCap: 1, clock: () => now });
    expect(await sampler.maybeSample(args(verdict('flag')))).not.toBeNull();
    expect(await sampler.maybeSample(args(verdict('flag')))).toBeNull();
    now += 120_000;
    expect(await sampler.maybeSample(args(verdict('flag')))).not.toBeNull();
  });

  it('a failing createReviewCase returns null without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sampler } = make({ createReviewCase: vi.fn(async () => { throw new Error('db down'); }) });
    await expect(sampler.maybeSample(args(verdict('flag')))).resolves.toBeNull();
    warn.mockRestore();
  });

  it('a throwing Redis returns null without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sampler } = make({ redisProvider: () => ({ set: async () => { throw new Error('boom'); } }) });
    await expect(sampler.maybeSample(args(verdict('flag')))).resolves.toBeNull();
    warn.mockRestore();
  });

  it('marks the case as sampled with stratum and rate, keeping caller extras', async () => {
    const { sampler, createReviewCase } = make();
    const v = verdict('flag');
    await sampler.maybeSample(args(v, { conversationId: 'C1' }));
    expect(createReviewCase).toHaveBeenCalledWith({
      kind: 'message', verdict: v, sellerId: 'SEL-1', entityId: 'M1', entityType: 'message', content: 'hi',
      extra: { conversationId: 'C1', sampled: true, sampleStratum: 'flag', sampleRate: 0.5 }
    });
  });

  it('a NaN or non-positive daily cap falls back to 200 with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const bad of [NaN, 0, -5, 'abc']) expect(new ReviewSampler({ createReviewCase: vi.fn(), dailyCap: bad }).dailyCap).toBe(200);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(String(warn.mock.calls[0][0])).toMatch(/SAFETY_REVIEW_SAMPLE_DAILY_CAP/);
    expect(new ReviewSampler({ createReviewCase: vi.fn(), dailyCap: 7 }).dailyCap).toBe(7);
    expect(new ReviewSampler({ createReviewCase: vi.fn(), dailyCap: '12' }).dailyCap).toBe(12);
    warn.mockRestore();
  });

  it('the in-memory seen set is keyed per day and cleared with the day map', async () => {
    let now = Date.parse('2026-12-07T23:59:00Z');
    const { sampler } = make({ clock: () => now });
    for (let i = 0; i < 5; i++) await sampler.maybeSample(args(verdict('allow')));
    expect(sampler._seen.get('2026-12-07').size).toBe(5);
    now = Date.parse('2026-12-08T00:01:00Z');
    await sampler.maybeSample(args(verdict('allow')));
    expect([...sampler._seen.keys()]).toEqual(['2026-12-08']);
    expect([...sampler._days.keys()]).toEqual(['2026-12-08']);
  });

  it('a failing createReviewCase releases the slot (memory)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail = true;
    const createReviewCase = vi.fn(async () => { if (fail) throw new Error('db down'); return { caseId: 'CASE-2' }; });
    const sampler = new ReviewSampler({ createReviewCase, random: () => 0, dailyCap: 1 });
    const v = verdict('allow');
    expect(await sampler.maybeSample(args(v))).toBeNull();
    fail = false;
    expect(await sampler.maybeSample(args(v))).toMatchObject({ caseId: 'CASE-2' });
    warn.mockRestore();
  });

  it('a failing createReviewCase releases the slot (Redis DEL + DECR)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const redis = stubRedis();
    let fail = true;
    const createReviewCase = vi.fn(async () => { if (fail) throw new Error('db down'); return { caseId: 'CASE-3' }; });
    const sampler = new ReviewSampler({ createReviewCase, random: () => 0, dailyCap: 1, redisProvider: () => redis, clock: () => Date.parse('2026-12-07T10:00:00Z') });
    const v = verdict('allow');
    expect(await sampler.maybeSample(args(v))).toBeNull();
    expect(redis.del).toHaveBeenCalledWith(`safety:review-sample:v:${v.verdictId}`);
    expect(redis.decr).toHaveBeenCalledWith('safety:review-sample:day:2026-12-07');
    expect(redis.kv.get('safety:review-sample:day:2026-12-07')).toBe(0);
    fail = false;
    expect(await sampler.maybeSample(args(v))).toMatchObject({ caseId: 'CASE-3' });
    warn.mockRestore();
  });
});
