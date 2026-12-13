// Plan ATO-3 ruling 14 / R7: deliveries retry with backoff, are bounded per attempt and in number, and never block or
// throw into the caller.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { DeliveryQueue, DELIVERY_DEFAULTS } from '../delivery-queue.js';
import { errorCode } from '../fields.js';
import { errorCode as atoErrorCode } from '../../../../services/ato/constants.js';

afterEach(() => vi.useRealTimers());
const job = (id) => ({ id, payload: 'x' });

describe('DeliveryQueue', () => {
  it('delivers and settles once (ok); enqueue is synchronous', async () => {
    const settled = [];
    const q = new DeliveryQueue({ deliver: async () => 'r1', onSettled: (j, o) => settled.push([j.id, o]) });
    expect(q.enqueue(job('a'))).toBe(true);
    expect(settled).toEqual([]);   // nothing ran before enqueue returned
    expect(await q.drain({ timeoutMs: 1000 })).toBe('drained');
    expect(settled).toEqual([['a', { ok: true, attempts: 1, result: 'r1' }]]);
    expect(q.status()).toMatchObject({ delivered: 1, failed: 0, queued: 0, inFlight: 0 });
  });

  it('retries a failing delivery with backoff, then fails with the error code after maxAttempts', async () => {
    vi.useFakeTimers();
    const deliver = vi.fn(async () => { throw Object.assign(new Error('nope'), { code: 'ECONNREFUSED' }); });
    const settled = [];
    const q = new DeliveryQueue({ deliver, onSettled: (j, o) => settled.push(o), config: { maxAttempts: 3, backoffMs: [100, 500] } });
    q.enqueue(job('b'));
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(deliver).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(deliver).toHaveBeenCalledTimes(2);   // second backoff not yet over
    await vi.advanceTimersByTimeAsync(1);
    expect(deliver).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([{ ok: false, attempts: 3, code: 'ECONNREFUSED' }]);
    expect(q.status()).toMatchObject({ retried: 2, failed: 1, lastFailureCode: 'ECONNREFUSED' });
  });

  it('a hung delivery times out per attempt (delivery_timeout) and never holds the caller', async () => {
    vi.useFakeTimers();
    const settled = [];
    const q = new DeliveryQueue({ deliver: () => new Promise(() => {}), onSettled: (j, o) => settled.push(o), config: { maxAttempts: 2, attemptTimeoutMs: 50, backoffMs: [10] } });
    const t0 = Date.now();
    expect(q.enqueue(job('c'))).toBe(true);
    expect(Date.now() - t0).toBe(0);
    await vi.advanceTimersByTimeAsync(50 + 10 + 50);
    expect(settled).toEqual([{ ok: false, attempts: 2, code: 'delivery_timeout' }]);
    expect(q.status().timeouts).toBe(2);
  });

  it('a full queue drops the job (queue_full, attempts 0); a duplicate id is refused', async () => {
    const settled = [];
    const q = new DeliveryQueue({ deliver: () => new Promise(() => {}), onSettled: (j, o) => settled.push([j.id, o]), config: { maxQueued: 2, concurrency: 1, attemptTimeoutMs: 60000 } });
    expect(q.enqueue(job('d1'))).toBe(true);
    expect(q.enqueue(job('d1'))).toBe(false);
    expect(q.enqueue(job('d2'))).toBe(true);
    expect(q.enqueue(job('d3'))).toBe(false);
    await Promise.resolve();
    expect(settled).toEqual([['d3', { ok: false, attempts: 0, code: 'queue_full' }]]);
    expect(q.status()).toMatchObject({ dropped: 1, duplicates: 1, inFlight: 1, queued: 1 });
    q.stop();
  });

  it('respects concurrency', async () => {
    let active = 0;
    let peak = 0;
    const q = new DeliveryQueue({ deliver: async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; }, config: { concurrency: 2 } });
    for (const id of ['e1', 'e2', 'e3', 'e4', 'e5']) q.enqueue(job(id));
    expect(await q.drain({ timeoutMs: 2000 })).toBe('drained');
    expect(peak).toBe(2);
  });

  it('a throwing onSettled is counted, never thrown; stop settles waiting retries and queued jobs as stopped', async () => {
    vi.useFakeTimers();
    const q = new DeliveryQueue({ deliver: async () => { throw new Error('x'); }, onSettled: () => { throw new Error('boom'); }, config: { maxAttempts: 1 } });
    q.enqueue(job('f'));
    await vi.advanceTimersByTimeAsync(0);
    expect(q.status()).toMatchObject({ failed: 1, settleFailed: 1 });
    const settled = [];
    const q2 = new DeliveryQueue({ deliver: async () => { throw new Error('x'); }, onSettled: (j, o) => settled.push(o), config: { maxAttempts: 3, backoffMs: [10000] } });
    q2.enqueue(job('g'));
    await vi.advanceTimersByTimeAsync(0);
    q2.stop();
    expect(settled).toEqual([{ ok: false, attempts: 1, code: 'stopped' }]);
    expect(q2.enqueue(job('h'))).toBe(false);
  });

  it('defaults match ruling 14; errorCode is defined once (core) and re-exported by the domain wiring', () => {
    expect(DELIVERY_DEFAULTS).toEqual({ maxQueued: 500, maxAttempts: 3, backoffMs: [2000, 10000, 60000], attemptTimeoutMs: 10000, concurrency: 2 });
    expect(atoErrorCode).toBe(errorCode);
    expect(errorCode(Object.assign(new Error('secret@example.test'), { code: 'EAUTH' }))).toBe('EAUTH');
    expect(errorCode(new TypeError('x'))).toBe('TypeError');
  });
});
