// plan K1 Task 12, fix round 1: the simulator CLI and the live floor reach the same verdict on the same run: a clean one and
// one with each kind of failure. The CLI plays a smoke seed against the in-process gateway; the live floor then reads what it
// stored.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { main as simulate } from '../../../services/kya/simulator/cli.js';
import { main as floorLive } from '../live-floor.js';
import { startOfflineGateway, EVAL_ADMIN_TOKEN, EVAL_REVIEWER_TOKENS } from '../replay.js';
import { planRun } from '../../../services/kya/simulator/plan.js';
import { createRunContext } from '../../../services/kya/simulator/runner.js';
import { simRunIdFor, nonceFor } from '../../../services/kya/simulator/ids.js';

const NOW = Date.parse('2026-12-21T12:00:30.000Z');
const SEED = 9317;
const KEY = 'ab'.repeat(32);
const RUN = simRunIdFor(SEED, NOW - 30000);
const plan = planRun({ runId: RUN, seed: SEED, minutes: 10, speed: 10 });
const stepIdOf = (kind) => (kind === 'rotate_key' ? plan.steps.find(s => s.kind === kind) : plan.labels.find(l => (kind === 'benign' ? l.class === 'benign' && l.kind === 'normal' : l.kind === kind))).stepId;
const original = plan.steps.find(s => s.stepId === stepIdOf('replay')).of;
const nonceOf = (stepId) => nonceFor(RUN, Number(stepId.slice(2)));
const dir = mkdtempSync(path.join(tmpdir(), 'kyaagree-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const tokenFiles = EVAL_REVIEWER_TOKENS.map((t, i) => { const f = path.join(dir, String(i)); writeFileSync(f, t, { mode: 0o600 }); return f; }).join(',');

/** Plays the plan once. `before(req, res, next, advance)` runs in front of the ingress and `answer(result, rows)` changes what
 *  the verifier answered and logged, both only for the step `kind` names; `also`: the same for further steps; `fetchImpl`
 *  wraps the analyst's calls; `scored(rows)` runs in each wait after the labels were stored. */
async function both({ kind = null, before, answer, also = [], fetchImpl = fetch, scored = () => {} }) {
  let virtual = NOW;
  let waits = 0;
  const faults = [{ kind, before, answer }, ...also].filter(f => f.kind).map(f => ({ ...f, nonce: `nonce="${nonceOf(['replay', 'replay_original'].includes(f.kind) ? original : stepIdOf(f.kind))}"`, turn: f.kind === 'replay' ? 2 : 1 }));
  const seen = new Map();   // how often each faulty nonce came by: a replay is the second request with its original's nonce
  const faultOf = (headers) => faults.find(f => String(headers['signature-input']).includes(f.nonce) && f.turn === seen.get(f.nonce));
  const count = (headers) => { for (const nonce of new Set(faults.map(f => f.nonce))) if (String(headers['signature-input']).includes(nonce)) seen.set(nonce, (seen.get(nonce) ?? 0) + 1); };
  const gateway = await startOfflineGateway({ clock: () => virtual, secret: KEY, before: (req, res, next) => { count(req.headers); const f = faultOf(req.headers); return f?.before ? f.before(req, res, next, (ms) => { virtual += ms; }) : next(); } });
  const { verifier } = gateway.built;
  const handle = verifier.handle.bind(verifier);
  verifier.handle = async (input) => {
    const r = await handle(input);
    return faultOf(input.request.headers)?.answer?.(r, gateway.db.tables.get('kya_requests')) ?? r;
  };
  const env = { KYA_HASH_KEY: KEY, DB_BACKEND: 'postgres', SAFETY_ADMIN_TOKEN: EVAL_ADMIN_TOKEN, KYA_INGRESS_ORIGIN: gateway.origin };
  const db = { initializeDb: async () => {}, getDbBackendType: () => 'postgres', getDbOps: () => gateway.db };
  const call = async (main, argv, options) => { const out = []; const err = []; const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), ...options }); return { code, err: err.join('\n'), out: JSON.parse(out.at(-1)) }; };
  const sleep = async (ms) => { virtual += ms; if (gateway.db.tables.get('kya_ground_truth')?.size) { waits++; scored(gateway.db.tables.get('kya_requests')); } };
  try {
    const cli = await call(simulate, ['--seed', String(SEED), '--minutes', '10', '--speed', '10', '--reviewer-tokens', tokenFiles], { now: () => virtual, deps: { ...db, fetchImpl, sleep } });
    const live = await call(floorLive, ['--run-id', RUN], { loadDb: async () => db });
    return { cli, live, waits };
  } finally { await gateway.close(); }
}
/** The verifier's answer and its log row, replaced alike. */
const becomes = (http, verdict, codes) => (r, rows) => { Object.assign(rows.get(r.requestId).data, { httpStatus: http, verdict, codes }); return { ...r, http, verdict, codes }; };
/** Only one of the two sides: what the simulator was told, or what was logged (null: nothing). */
const told = (http, verdict, codes) => (r) => ({ ...r, http, verdict, codes });
const logged = (row) => (r, rows) => { if (row === null) rows.delete(r.requestId); else Object.assign(rows.get(r.requestId).data, row); return r; };
const chain = (...steps) => (r, rows) => steps.reduce((x, f) => f(x, rows), r);
const VERIFIED = [200, 'verified', []];
const VERIFIED_ROW = { httpStatus: 200, verdict: 'verified', codes: [] };
const late = (_q, _s, next, advance) => { advance(3000); next(); };
const ANY = expect.any(Number);
/** Reviews that fail without another trace: those of operators that would be declined anyway. */
const declined = plan.world.operators.filter(o => o.role === 'malicious_declined').map(o => createRunContext(plan).operatorIdOf(o.ordinal));
const cases = {
  'a clean run': [{}, 0, {}],
  'two failed analyst reads': [{ fetchImpl: async (url, init) => { if (declined.some(id => url.endsWith(`/operators/${id}`))) throw new Error('down'); return fetch(url, init); } }, 1, { analyst_review_failed: 2 }],
  'an accepted attack': [{ kind: 'forged_signature', answer: becomes(...VERIFIED) }, 2, {}, 1],
  'an attack refused for another reason': [{ kind: 'wrong_key', answer: becomes(403, 'unverified', ['replay_check_unavailable']) }, 2, {}],
  'a refused benign request': [{ kind: 'benign', answer: becomes(401, 'invalid', ['signature_invalid']) }, 2, {}],
  'a 413 that does not come from the body parser': [{ kind: 'oversize_body', before: (_q, res) => res.status(413).send('too big') }, 1, { answer_unexpected_413: 1 }],
  'a rate limit': [{ kind: 'alg_confusion', before: (_q, res) => res.status(429).json({ verdict: 'unverified', codes: ['rate_limited'] }) }, 1, { answer_unexpected_429: 1 }],
  'a connection that broke': [{ kind: 'header_smuggling', before: (req) => req.socket.destroy() }, 1, { ECONNRESET: 1 }],
  'a late step': [{ kind: 'forged_signature', before: late }, 1, { lag_exceeded: ANY }],
  'an attack accepted late': [{ kind: 'forged_signature', before: late, answer: becomes(...VERIFIED) }, 1, { lag_exceeded: ANY, 'attack_verified_late:forged_signature': 1 }, 1],
  'a request that was not logged': [{ kind: 'component_mismatch', answer: (r, rows) => { rows.delete(r.requestId); return r; } }, 1, { request_row_missing: 1 }],
  'a rotated-out key accepted late, the rotation on time': [{ kind: 'rotated_out_key', before: late, answer: becomes(...VERIFIED) }, 1, { lag_exceeded: ANY, 'attack_verified_late:rotated_out_key': 1 }, 1],
  'a rotated-out key accepted after a late rotation': [{ kind: 'rotated_out_key', answer: becomes(...VERIFIED), also: [{ kind: 'rotate_key', before: late }] }, 1, { lag_exceeded: ANY, 'attack_verified_late:rotated_out_key': 1 }],
  'a replay accepted late': [{ kind: 'replay', before: late, answer: becomes(...VERIFIED) }, 1, { lag_exceeded: ANY, 'attack_verified_late:replay': 1 }, 1],
  'a replay accepted because its original never arrived': [{ kind: 'replay_original', before: (req) => req.socket.destroy() }, 1, { ECONNRESET: 1 }, 1],
  'a refused benign request whose row says verified': [{ kind: 'benign', answer: told(401, 'invalid', ['signature_invalid']) }, 1, { request_row_differs: 1 }, 0, 1],
  'a verified benign request whose row says refused': [{ kind: 'benign', answer: logged({ httpStatus: 401, verdict: 'invalid', codes: ['signature_invalid'] }) }, 1, { request_row_differs: 1 }, 0, 1],
  'a verified benign request that was not logged': [{ kind: 'benign', answer: logged(null) }, 1, { request_row_missing: 1 }, 0, 1]
};
// an attack the simulator saw verified, or whose row says so, is accepted, whatever the other side says
const SIDES = {
  'answered verified, not logged': [chain(told(...VERIFIED), logged(null)), 'request_row_missing'],
  'answered verified, logged as refused': [told(...VERIFIED), 'request_row_differs'],
  'answered refused, logged as verified': [logged(VERIFIED_ROW), 'request_row_differs'],
  'no usable answer, logged as verified': [chain(logged(VERIFIED_ROW), told(503, 'unverified', ['dependency_unavailable'])), 'answer_unexpected_503']
};
for (const [name, [answer, problem]] of Object.entries(SIDES)) {
  cases[`an attack ${name}`] = [{ kind: 'wrong_key', answer }, 1, { [problem]: 1 }, 1];
  cases[`a late attack ${name}`] = [{ kind: 'wrong_key', before: late, answer }, 1, problem.startsWith('answer') ? { [problem]: 1 } : { [problem]: 1, lag_exceeded: ANY, 'attack_verified_late:wrong_key': 1 }, 1, null];
}
describe('the CLI and the live floor agree', () => {
  for (const [name, [faults, code, problems, accepted = 0, benignLost = 0]] of Object.entries(cases)) {
    it(name, async () => {
      const { cli, live } = await both(faults);
      expect([cli.code, live.code]).toEqual([code, code]);
      expect(live.out.problems).toMatchObject(problems);
      if (!problems.lag_exceeded && benignLost !== null) expect(live.out.problems).toEqual(problems);   // the steps after a late one may be late too
      for (const k of ['problems', 'floorHeld', 'allExpected', 'acceptedAttacks', 'verifiedLate', 'benign', 'malicious', 'attacks']) expect(cli.out[k], k).toEqual(live.out[k]);
      expect(cli.err.replace(/^\w+/, '')).toBe(live.err.replace(/^\w+/, ''));
      if (accepted && code === 1) expect(live.err).toContain('acceptedAttacks=1');   // not hidden behind the reason the run is incomplete
      if (benignLost) expect(live.out.benign.sent - live.out.benign.verified).toBe(benignLost);
      expect([live.out.acceptedAttacks, live.out.floorHeld]).toEqual([accepted, code !== 1 && accepted === 0]);
    }, 30000);
  }
  it('a request row that lands just after the run is waited for, once', async () => {
    let row;
    const hide = (r, rows) => { row = [r.requestId, rows.get(r.requestId)]; rows.delete(r.requestId); return r; };
    const landed = await both({ kind: 'component_mismatch', answer: hide, scored: (rows) => rows.set(...row) });
    expect([landed.cli.code, landed.live.code, landed.waits, landed.cli.out.problems]).toEqual([0, 0, 1, {}]);
    // it is scored as what it says
    const accepted = await both({ kind: 'component_mismatch', answer: chain(logged(VERIFIED_ROW), hide), scored: (rows) => rows.set(...row) });
    expect([accepted.cli.code, accepted.cli.out.acceptedAttacks, accepted.cli.out.problems]).toEqual([1, 1, { request_row_differs: 1 }]);
    const never = await both({ kind: 'component_mismatch', answer: hide });
    expect([never.cli.code, never.waits, never.cli.out.problems]).toEqual([1, 1, { request_row_missing: 1 }]);
    expect((await both({})).waits).toBe(0);   // nothing missing, no wait
  }, 60000);
});
