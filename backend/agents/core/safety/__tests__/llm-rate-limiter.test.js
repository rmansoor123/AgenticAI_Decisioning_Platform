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
