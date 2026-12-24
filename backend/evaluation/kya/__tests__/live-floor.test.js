// plan K1 Task 12 (N22): the live floor reads a run back from its labels and its request log. An empty or incomplete run is
// floor_eval_incomplete (exit 1), never a pass.
import { describe, it, expect, beforeAll } from 'vitest';
import { liveFloor, main } from '../live-floor.js';
import { GroundTruthStore } from '../../../services/kya/simulator/ground-truth-store.js';
import { playRun } from '../../../services/kya/__tests__/helpers/sim-run.js';

let base; let runId;
beforeAll(async () => {
  base = await playRun({ seed: 9315, speed: 10 });
  runId = base.plan.runId;
  await new GroundTruthStore({ getDb: base.getDb }).writeLabels(runId, base.plan.labels, base.outcomes, { problems: {} });
}, 30000);
const rowsOf = (table) => [...base.db.tables.get(table).values()].map(r => r.data);
/** main() on a copy of the run in which `change(tables)` altered something. */
let loads = 0;
async function floorOf(change = () => {}, argv = ['--run-id', runId], backend = 'postgres', env = { DB_BACKEND: 'postgres' }) {
  const { fakeQueryDb } = await import('../../shared/memory-query-db.js');
  const db = fakeQueryDb({ recordCalls: false });
  for (const [name, rows] of base.db.tables) db.tables.set(name, new Map([...rows].map(([id, r]) => [id, structuredClone(r)])));
  change(db.tables);
  const out = []; const err = [];
  const code = await main(argv, { out: (m) => out.push(m), err: (m) => err.push(m), env, loadDb: async () => { loads++; return { initializeDb: async () => {}, getDbBackendType: () => backend, getDbOps: () => db }; } });
  return { code, err: err.join('\n'), out: out.length ? JSON.parse(out[0]) : null };
}
const labelOf = (kind) => rowsOf('kya_ground_truth').find(l => l.kind === kind && l.class === 'attack');
const edit = (table, id, fields) => (t) => Object.assign(t.get(table).get(id).data, fields);

describe('KYA live floor', () => {
  it('a complete run scores as the offline floor does: exit 0, latency samples from the request log', async () => {
    const r = await liveFloor({ getDb: base.getDb, runId });
    expect(r.problems).toEqual([]);
    expect(r).toMatchObject({ labels: base.plan.labels.length, floorHeld: true, allExpected: true, acceptedAttacks: 0, benignVerifiedRate: 1 });
    expect(r.attacks.oversize_body).toMatchObject({ sent: 2, refused: 2, expectedMet: 2, codes: { body_too_large: 2 } });
    expect(r.verifyMs.samples).toBe(rowsOf('kya_requests').length);
    const { code, out, err } = await floorOf();
    expect([code, err]).toEqual([0, '']);
    expect(out).toMatchObject({ runId, problems: {}, floorHeld: true, allExpected: true, acceptedAttacks: 0 });
  });
  it('N22: a run without labels, or one that does not exist, is incomplete', async () => {
    for (const r of [await floorOf((t) => t.get('kya_ground_truth').clear()), await floorOf(undefined, ['--run-id', 'KSIM-9399_20261221T1200'])]) {
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/^floor_eval_incomplete: labels_missing=1/);
      expect(r.out).toMatchObject({ labels: 0, floorHeld: false, allExpected: false });
    }
  });
  it('N22: a missing label, a missing, foreign or different request row and a late step are incomplete', async () => {
    const l = labelOf('replay');
    const big = labelOf('oversize_body');
    const cases = {
      labels_incomplete: (t) => t.get('kya_ground_truth').delete(big.labelId),   // it has no request row that would give it away
      request_unlabelled: (t) => t.get('kya_ground_truth').delete(l.labelId),
      request_row_missing: (t) => t.get('kya_requests').delete(l.requestId),
      request_row_differs: edit('kya_requests', l.requestId, { httpStatus: 200, verdict: 'verified' }),
      lag_exceeded: edit('kya_ground_truth', l.labelId, { lagMs: 5000 }),
      lag_unrecorded: edit('kya_ground_truth', l.labelId, { lagMs: null }),
      run_fields_missing: edit('kya_ground_truth', l.labelId, { runProblems: undefined }),
      analyst_review_failed: (t) => { for (const r of t.get('kya_ground_truth').values()) r.data.runProblems = { analyst_review_failed: 2 }; },
      answer_unexpected_413: edit('kya_ground_truth', big.labelId, { codes: [] }),
      ECONNRESET: edit('kya_ground_truth', big.labelId, { status: 0, codes: [], problem: 'ECONNRESET' }),
      expected_code_missing: edit('kya_ground_truth', l.labelId, { expectedCode: null })
    };
    for (const [reason, change] of Object.entries(cases)) {
      const r = await floorOf(change);
      expect([reason, r.code]).toEqual([reason, 1]);
      expect(r.err).toMatch(new RegExp(`^floor_eval_incomplete: .*${reason}=`));
      expect(r.out).toMatchObject({ floorHeld: false, allExpected: false });
    }
    for (const field of ['codes', 'verdict', 'problem', 'runProblems']) {
      const r = await floorOf((t) => { for (const x of t.get('kya_ground_truth').values()) delete x.data[field]; });
      expect([field, r.code, r.out.problems.run_fields_missing]).toEqual([field, 1, 1]);
    }
    // a 413 is answered before the verifier: one with a request id contradicts its row
    const contradiction = await floorOf(edit('kya_ground_truth', l.labelId, { status: 413, codes: ['body_too_large'] }));
    expect([contradiction.code, contradiction.err]).toEqual([1, 'floor_eval_incomplete: request_row_differs=1']);
    expect((await floorOf(edit('kya_requests', l.requestId, { codes: ['signature_invalid'] }))).err).toBe('floor_eval_incomplete: request_row_differs=1');   // not what the simulator was told
    const foreign = await floorOf(edit('kya_requests', l.requestId, { runId: 'KSIM-9316_20261221T1200' }));
    expect([foreign.code, foreign.err]).toEqual([1, 'floor_eval_incomplete: request_row_missing=1']);
    expect((await floorOf(edit('kya_requests', l.requestId, { verdict: 'unverified' }))).err).toBe('floor_eval_incomplete: request_row_differs=1');   // the verdict alone
    const shared = await floorOf(edit('kya_ground_truth', l.labelId, { requestId: rowsOf('kya_requests')[0].requestId }));
    expect(shared.code).toBe(1);
  });
  it('an accepted attack, or a refusal for another reason, exits 2', async () => {
    const l = labelOf('replay');
    const accepted = await floorOf((t) => { edit('kya_requests', l.requestId, { httpStatus: 200, verdict: 'verified', codes: [] })(t); edit('kya_ground_truth', l.labelId, { status: 200, verdict: 'verified', codes: [] })(t); });
    expect([accepted.code, accepted.out.acceptedAttacks, accepted.out.floorHeld]).toEqual([2, 1, false]);
    const other = await floorOf((t) => { edit('kya_requests', l.requestId, { codes: ['signature_invalid'] })(t); edit('kya_ground_truth', l.labelId, { codes: ['signature_invalid'] })(t); });
    expect([other.code, other.out.floorHeld, other.out.allExpected]).toEqual([2, true, false]);
  });
  it('refused benign traffic exits 2, one request or all of them', async () => {
    const benign = rowsOf('kya_ground_truth').filter(l => l.class === 'benign');
    for (const some of [benign.slice(0, 1), benign]) {
      const r = await floorOf((t) => { for (const l of some) { edit('kya_requests', l.requestId, { httpStatus: 403, verdict: 'unverified', codes: ['replay_check_unavailable'] })(t); edit('kya_ground_truth', l.labelId, { status: 403, verdict: 'unverified', codes: ['replay_check_unavailable'] })(t); } });
      expect([r.code, r.out.floorHeld, r.out.allExpected, r.out.problems]).toEqual([2, true, true, {}]);
      expect(r.err).toMatch(/^floor_not_met: /);
      expect(r.out.benign.refusedCodes).toEqual({ replay_check_unavailable: some.length });
    }
  });
  it('without DB_BACKEND=postgres the database factory is not even loaded', async () => {
    loads = 0;
    for (const DB_BACKEND of [undefined, '', 'sqlite']) expect((await floorOf(undefined, undefined, 'postgres', { DB_BACKEND })).err).toBe('refused: db_backend_not_postgres');
    expect(loads).toBe(0);
  });
  it('refuses a bad run id, a reserved seed and another database before reading', async () => {
    expect((await floorOf(undefined, ['--run-id', 'KSIM-'])).err).toBe('refused: run_id_invalid');
    expect((await floorOf(undefined, ['--run-id', 'KSIM-3201_20261221T1200'])).err).toBe('failed: seed_reserved_for_k2_k4');
    expect((await floorOf(undefined, undefined, 'sqlite')).err).toBe('refused: db_backend_not_postgres');
    expect((await floorOf(undefined, ['--bogus'])).code).toBe(1);
  });
});
