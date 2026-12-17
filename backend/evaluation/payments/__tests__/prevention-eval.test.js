// Plan P2 rulings 17-18 (R4): the real ingestion + prevention on a private in-memory registry; enforced = every TS-PAY policy
// at block, as_configured = the pack's own modes (shadow). Deterministic; never touches Postgres, Kafka or an LLM.
import { describe, it, expect } from 'vitest';
import { runEpisode, privateRegistry, POSTURES, OFFLINE_BREAKER, PRIVATE_CONTROLS } from '../prevention-eval.js';
import { replayPaymentsPlan } from '../replay.js';
import { planFor } from '../datasets.js';
import { PAY_PREVENTION_HELD_OUT_SEEDS, PAY_PREVENTION_SELECTION_SEEDS, PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_SPENT_HELD_OUT_SEEDS, PAY_HELD_OUT_SEEDS, PAY_HELD_OUT_SETS, EVAL_SECRET } from '../seeds.js';
import { ACTIONS_V1 } from '../../../services/payments/__tests__/helpers/actions-v1.js';
import { OWNER_3DS, IMPOSTOR_3DS } from '../../../services/payments/simulator/issuer.js';
import { createPaymentsPrevention } from '../../../services/payments/prevention.js';
import { PAYMENTS_WEIGHTS } from '../../../services/payments/scoring.js';

const SMALL = { buyers: 60, merchants: 6, minutes: 30, historyDays: 3 };

describe('seeds (ruling 18)', () => {
  it('prevention held-out 1501-1506 are fresh and disjoint; selection uses the calibration seeds; P1 sets unchanged', () => {
    expect([...PAY_PREVENTION_HELD_OUT_SEEDS]).toEqual([1501, 1502, 1503, 1504, 1505, 1506]);
    expect(PAY_PREVENTION_SELECTION_SEEDS).toBe(PAY_CALIBRATION_SEEDS);
    const others = new Set([...PAY_CALIBRATION_SEEDS, ...PAY_REFERENCE_SEEDS, ...PAY_SPENT_HELD_OUT_SEEDS, ...PAY_HELD_OUT_SEEDS]);
    for (const s of PAY_PREVENTION_HELD_OUT_SEEDS) expect(others.has(s)).toBe(false);
    expect(Object.keys(PAY_HELD_OUT_SETS)).toEqual(['pay-calibration-v1', 'pay-calibration-v2']);
  });
  it('the simulator 3-D Secure tables are exported unchanged', () => {
    expect(OWNER_3DS).toEqual([['frictionless', 70], ['challenge_passed', 25], ['abandoned', 4], ['challenge_failed', 1]]);
    expect(IMPOSTOR_3DS).toEqual([['frictionless', 15], ['challenge_passed', 5], ['abandoned', 35], ['challenge_failed', 45]]);
  });
});

describe('runEpisode', () => {
  it('private registry: enforced = all four at block; as_configured = shadow; nothing else is registered', async () => {
    expect(POSTURES).toEqual(['as_configured', 'enforced']);
    const e = await privateRegistry('enforced');
    expect(e.list().map(p => [p.policyId, p.mode])).toEqual([['TS-PAY-3DS', 'block'], ['TS-PAY-DECLINE', 'block'], ['TS-PAY-VELOCITY-HOLD', 'block'], ['TS-PAY-REVIEW', 'block']]);
    expect((await privateRegistry('as_configured')).list().every(p => p.mode === 'shadow')).toBe(true);
    await expect(privateRegistry('block')).rejects.toThrow(/posture/);
  });
  it('as_configured writes would-have rows only and stops nothing; enforced executes; both are deterministic', async () => {
    const shadow = await runEpisode({ seed: 1104, posture: 'as_configured', config: ACTIONS_V1, dataset: SMALL });
    expect(shadow.rows.length).toBeGreaterThan(50);
    expect(shadow.rows.some(r => r.fired.length > 0)).toBe(true);                                    // non-vacuous
    expect(shadow.rows.every(r => r.fired.every(f => f.outcome === 'would_have') && !r.stopped && r.challenge === null)).toBe(true);
    const a = await runEpisode({ seed: 1104, posture: 'enforced', config: ACTIONS_V1, dataset: SMALL });
    const b = await runEpisode({ seed: 1104, posture: 'enforced', config: ACTIONS_V1, dataset: SMALL });
    expect(a.rows).toEqual(b.rows);
    expect(a.rows.some(r => r.fired.some(f => f.outcome === 'executed'))).toBe(true);
    expect(a.rows.some(r => r.stopped)).toBe(true);
    expect(a.rows.filter(r => r.pattern !== null).length).toBeGreaterThan(0);
    // Every ingested checkout is a row, and every row reached pass 1 (the prevention ran for all of them).
    expect(a.prevention).toMatchObject({ skippedBreaker: 0, skippedQueueFull: 0, issuersSkipped: 0, breakerTrips: 0, failed: 0 });
    expect(a.prevention.checkouts).toBe(a.rows.length);
  });
});

describe('the circuit breaker never silently skips an offline checkout', () => {
  it('the eval disables it explicitly (no queue bound, no slow-step trips)', () => {
    expect(OFFLINE_BREAKER.maxQueueDepth).toBe(Infinity);
    expect(OFFLINE_BREAKER.failuresToOpen).toBe(Infinity);
  });
  it('a replay whose prevention skipped any checkout fails loudly instead of producing metrics', async () => {
    const { plan, fixture } = planFor(1104, SMALL);
    const registry = await privateRegistry('enforced');
    const run = replayPaymentsPlan({
      plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows,
      // A queue bound of 0 makes the REAL breaker skip every step (queue_full): the replay must refuse the result.
      prevention: ({ getDb, clock }) => createPaymentsPrevention({ getDb, clock, getRegistry: () => registry, getControls: () => PRIVATE_CONTROLS, config: ACTIONS_V1, log: () => {}, breaker: { maxQueueDepth: 0 } })
    });
    await expect(run).rejects.toMatchObject({ code: 'prevention_incomplete' });
    await expect(run).rejects.toThrow(/skippedQueueFull/);
  });
  it('a tripped breaker fails the replay too', async () => {
    const { plan, fixture } = planFor(1104, SMALL);
    const registry = await privateRegistry('enforced');
    // The REAL breaker with its default config: every decision counts an executor failure -> three consecutive failed steps
    // open it -> later checkouts are skipped. The replay must refuse the result (and name the trip).
    const run = replayPaymentsPlan({
      plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows,
      prevention: ({ getDb, clock }) => {
        const p = createPaymentsPrevention({ getDb, clock, getRegistry: () => registry, getControls: () => PRIVATE_CONTROLS, config: ACTIONS_V1, log: () => {} });
        p.executor.decide = async () => { p.executor.stats.failed++; return []; };
        return p;
      }
    });
    await expect(run).rejects.toMatchObject({ code: 'prevention_incomplete' });
    await expect(run).rejects.toThrow(/breakerTrips/);
  });
});
