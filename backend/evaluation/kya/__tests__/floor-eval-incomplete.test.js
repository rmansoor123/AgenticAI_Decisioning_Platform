// plan K1 Task 12 (R11): a replay that did not complete stops the floor evaluation: it throws floor_eval_incomplete and
// returns no report. The real replay runs; `alter` then changes its result.
import { describe, it, expect, vi } from 'vitest';

const hook = vi.hoisted(() => ({ alter: (r) => r }));
vi.mock('../replay.js', async (original) => { const real = await original(); return { ...real, replayKyaPlan: async (...args) => hook.alter(await real.replayKyaPlan(...args)) }; });
const { runFloorEvaluation } = await import('../floor-eval.js');
const { main } = await import('../floor-eval-cli.js');

const evaluate = (alter) => { hook.alter = alter; return runFloorEvaluation({ seeds: [9311], write: false, minutes: 10 }); };
const cases = {
  'a step without an outcome': [(r) => ({ ...r, outcomes: r.outcomes.slice(1) }), /:missing/],
  'a transport error': [(r) => ({ ...r, outcomes: r.outcomes.map((o, i) => (i === 5 ? { ...o, status: 0, error: 'ECONNRESET' } : o)) }), /:ECONNRESET/],
  'a failed analyst review': [(r) => ({ ...r, analyst: { ...r.analyst, failed: 1 } }), /run:analyst_review_failed/],
  'a request that was not logged': [(r) => ({ ...r, outcomes: r.outcomes.map((o, i) => (i === 5 ? { ...o, requestId: null } : o)) }), /run:request_log_incomplete/],
  'a request log that was cut off': [(r) => ({ ...r, stores: { ...r.stores, requests: { listSince: async (...a) => ({ ...await r.stores.requests.listSince(...a), truncated: true }) } } }), /run:request_log_incomplete/],
  'an attack that verified late': [(r) => { const o = r.outcomes.findLast(x => x.codes?.includes('signature_invalid')); return { ...r, outcomes: r.outcomes.map(x => (x === o ? { ...x, status: 200, verdict: 'verified', codes: [], lagMs: 9e9 } : x)) }; }, /attack_verified_late:\w+.*accepted attacks: 1/]
};
describe('KYA floor evaluation, incomplete runs', () => {
  it('the same replay unchanged is complete', async () => expect((await evaluate((r) => r)).floorHeld).toBe(true));
  for (const [name, [alter, reason]] of Object.entries(cases)) {
    it(`${name} throws`, async () => {
      await expect(evaluate(alter)).rejects.toMatchObject({ code: 'floor_eval_incomplete', message: expect.stringMatching(reason) });
      const err = [];
      expect(await main(['--seeds', '9311', '--minutes', '10'], { out: () => { throw new Error('nothing may be printed'); }, err: (m) => err.push(m) })).toBe(1);
      expect(err[0]).toMatch(/^floor_eval_incomplete: seed 9311/);
    });
  }
});
