import { describe, it, expect } from 'vitest';
import { SafetyRateLimiter } from '../llm-rate-limiter.js';

describe('SafetyRateLimiter', () => {
  it('allows up to perMinute calls in a sliding 60 s window', () => {
    let now = 0;
    const rl = new SafetyRateLimiter({ perMinute: 3, clock: () => now });
    expect([rl.tryAcquire(), rl.tryAcquire(), rl.tryAcquire(), rl.tryAcquire()]).toEqual([true, true, true, false]);
    now = 59_999;
    expect(rl.tryAcquire()).toBe(false);
    now = 60_001;
    expect(rl.tryAcquire()).toBe(true);
    expect(rl.stats()).toEqual({ perMinute: 3, inWindow: 1 });
  });
  it('treats a non-positive limit as unlimited', () => {
    const rl = new SafetyRateLimiter({ perMinute: 0 });
    for (let i = 0; i < 1000; i++) expect(rl.tryAcquire()).toBe(true);
  });
});

describe('PartitionedRateLimiter (A3)', () => {
  it('exhausting the message window leaves agent checkpoints unaffected', async () => {
    const { PartitionedRateLimiter, SafetyRateLimiter, createSafetyRateLimiter } = await import('../llm-rate-limiter.js');
    const l = new PartitionedRateLimiter({ base: new SafetyRateLimiter({ perMinute: 2, clock: () => 0 }), partitions: { message: new SafetyRateLimiter({ perMinute: 1, clock: () => 0 }) } });
    expect(l.forCheckpoint('message').tryAcquire()).toBe(true);
    expect(l.forCheckpoint('message').tryAcquire()).toBe(false);
    expect(l.forCheckpoint('agent_input').tryAcquire()).toBe(true);
    expect(l.tryAcquire()).toBe(true);
    expect(createSafetyRateLimiter({ SAFETY_MESSAGE_LLM_CALLS_PER_MINUTE: '7' }).forCheckpoint('message').perMinute).toBe(7);
    expect(createSafetyRateLimiter({}).forCheckpoint('message').perMinute).toBe(60);
    expect(createSafetyRateLimiter({}).forCheckpoint('final_decision').perMinute).toBe(120);
  });
});

describe('shared scan partition (b2b)', () => {
  it('registers one scan limiter under every scan checkpoint and reports it once', async () => {
    const { createSafetyRateLimiter } = await import('../llm-rate-limiter.js');
    const l = createSafetyRateLimiter({});
    const scan = l.forCheckpoint('listing');
    for (const cp of ['image', 'document', 'review']) expect(l.forCheckpoint(cp)).toBe(scan);
    expect(scan).not.toBe(l.forCheckpoint('message'));
    expect(scan).not.toBe(l.base);
    expect(scan.perMinute).toBe(30);
    expect(createSafetyRateLimiter({ SAFETY_SCAN_LLM_CALLS_PER_MINUTE: '9' }).forCheckpoint('image').perMinute).toBe(9);
    expect(Object.keys(l.stats().partitions).sort()).toEqual(['message', 'scan', 'trajectory']);
    expect(l.stats().partitions.scan).toEqual({ perMinute: 30, inWindow: 0 });
  });
  it('gives the trajectory judge its own limiter (F4), not the base (SAFETY_TRAJECTORY_LLM_CALLS_PER_MINUTE, default 10)', async () => {
    const { createSafetyRateLimiter } = await import('../llm-rate-limiter.js');
    const l = createSafetyRateLimiter({});
    expect(l.forCheckpoint('trajectory')).not.toBe(l.base);
    expect(l.forCheckpoint('trajectory').perMinute).toBe(10);
    expect(createSafetyRateLimiter({ SAFETY_TRAJECTORY_LLM_CALLS_PER_MINUTE: '4' }).forCheckpoint('trajectory').perMinute).toBe(4);
  });
});
