// plan K1 Task 12 (R11): a replay that did not complete stops the floor evaluation: it throws floor_eval_incomplete and
// returns no report. The real replay runs; `alter` then changes its result. The answers are compared with the request rows one
// by one (as the CLI and the live floor do), so a log that has the right number of rows but says something else stops it too.
import { describe, it, expect, vi } from 'vitest';

const hook = vi.hoisted(() => ({ alter: (r) => r }));
vi.mock('../replay.js', async (original) => { const real = await original(); return { ...real, replayKyaPlan: async (...args) => hook.alter(await real.replayKyaPlan(...args)) }; });
const { runFloorEvaluation } = await import('../floor-eval.js');
const { main } = await import('../floor-eval-cli.js');

const evaluate = (alter) => { hook.alter = alter; return runFloorEvaluation({ seeds: [9311], write: false, minutes: 10 }); };
/** The same replay with its request rows changed: `change(rows, r)` returns the new list. */
const withRows = (change) => (r) => ({ ...r, stores: { ...r.stores, requests: { listSince: async (...a) => { const log = await r.stores.requests.listSince(...a); return { ...log, rows: change(log.rows, r) }; } } } });
const refused = (r) => r.outcomes.findLast(o => o.codes?.includes('signature_invalid'));
const verified = (r) => r.outcomes.findLast(o => o.verdict === 'verified');
/** The row of the outcome `pick` chooses, changed. */
const rowOf = (pick, change) => withRows((rows, r) => rows.map(x => (x.requestId === pick(r).requestId ? { ...x, ...change } : x)));
const cases = {
  'a step without an outcome': [(r) => ({ ...r, outcomes: r.outcomes.slice(1) }), /:missing/],
  'a transport error': [(r) => ({ ...r, outcomes: r.outcomes.map((o, i) => (i === 5 ? { ...o, status: 0, error: 'ECONNRESET' } : o)) }), /:ECONNRESET/],
  'a failed analyst review': [(r) => ({ ...r, analyst: { ...r.analyst, failed: 1 } }), /run:analyst_review_failed/],
  'a request that was not logged': [(r) => ({ ...r, outcomes: r.outcomes.map((o, i) => (i === 5 ? { ...o, requestId: null } : o)) }), /request_unlabelled.*S-\d+:request_row_missing/],
  'a request row that is missing': [withRows((rows, r) => rows.filter(x => x.requestId !== verified(r).requestId)), /S-\d+:request_row_missing/],
  'one row lost and a stranger in its place (the count is right)': [withRows((rows, r) => rows.map(x => (x.requestId === verified(r).requestId ? { ...x, requestId: 'KRQ-AAAAAAAAAAAAAAAA' } : x))), /KRQ-AAAAAAAAAAAAAAAA:request_unlabelled.*S-\d+:request_row_missing/],
  'an attack answered refused but logged verified': [rowOf(refused, { verdict: 'verified', httpStatus: 200, codes: [] }), /S-\d+:request_row_differs.*accepted attacks: 1/],
  'a verified request logged as refused': [rowOf(verified, { verdict: 'invalid', httpStatus: 401, codes: ['signature_invalid'] }), /S-\d+:request_row_differs.*accepted attacks: 0/],
  'a refusal logged with another reason': [rowOf(refused, { codes: ['key_expired'] }), /S-\d+:request_row_differs.*accepted attacks: 0/],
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
