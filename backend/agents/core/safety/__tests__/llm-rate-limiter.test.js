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
