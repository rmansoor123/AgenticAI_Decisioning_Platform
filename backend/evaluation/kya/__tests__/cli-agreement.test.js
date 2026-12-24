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
const stepIdOf = (kind) => plan.labels.find(l => (kind === 'benign' ? l.class === 'benign' && l.kind === 'normal' : l.kind === kind)).stepId;
const nonceOf = (stepId) => nonceFor(RUN, Number(stepId.slice(2)));
const dir = mkdtempSync(path.join(tmpdir(), 'kyaagree-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const tokenFiles = EVAL_REVIEWER_TOKENS.map((t, i) => { const f = path.join(dir, String(i)); writeFileSync(f, t, { mode: 0o600 }); return f; }).join(',');

/** Plays the plan once. `before(req, res, next, advance)` runs in front of the ingress and `answer(result, row)` changes what
 *  the verifier answered and logged, both only for the step `kind` names; `fetchImpl` wraps the analyst's calls. */
async function both({ kind = null, before = (_q, _s, next) => next(), answer = null, fetchImpl = fetch }) {
  let virtual = NOW;
  const nonce = kind && nonceOf(stepIdOf(kind));
  const isIt = (headers) => nonce !== null && String(headers['signature-input']).includes(`nonce="${nonce}"`);
  const gateway = await startOfflineGateway({ clock: () => virtual, secret: KEY, before: (req, res, next) => (isIt(req.headers) ? before(req, res, next, (ms) => { virtual += ms; }) : next()) });
  const { verifier } = gateway.built;
  const handle = verifier.handle.bind(verifier);
  verifier.handle = async (input) => {
    const r = await handle(input);
    return answer && isIt(input.request.headers) ? answer(r, gateway.db.tables.get('kya_requests')) : r;
  };
  const env = { KYA_HASH_KEY: KEY, DB_BACKEND: 'postgres', SAFETY_ADMIN_TOKEN: EVAL_ADMIN_TOKEN, KYA_INGRESS_ORIGIN: gateway.origin };
  const db = { initializeDb: async () => {}, getDbBackendType: () => 'postgres', getDbOps: () => gateway.db };
  const call = async (main, argv, options) => { const out = []; const err = []; const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), ...options }); return { code, err: err.join('\n'), out: JSON.parse(out.at(-1)) }; };
  try {
    const cli = await call(simulate, ['--seed', String(SEED), '--minutes', '10', '--speed', '10', '--reviewer-tokens', tokenFiles], { now: () => virtual, deps: { ...db, fetchImpl, sleep: async (ms) => { virtual += ms; } } });
    const live = await call(floorLive, ['--run-id', RUN], { loadDb: async () => db });
    return { cli, live };
  } finally { await gateway.close(); }
}
/** The verifier's answer and its log row, replaced alike. */
const becomes = (http, verdict, codes) => (r, rows) => { Object.assign(rows.get(r.requestId).data, { httpStatus: http, verdict, codes }); return { ...r, http, verdict, codes }; };
/** Reviews that fail without another trace: those of operators that would be declined anyway. */
const declined = plan.world.operators.filter(o => o.role === 'malicious_declined').map(o => createRunContext(plan).operatorIdOf(o.ordinal));
const cases = {
  'a clean run': [{}, 0, {}],
  'two failed analyst reads': [{ fetchImpl: async (url, init) => { if (declined.some(id => url.endsWith(`/operators/${id}`))) throw new Error('down'); return fetch(url, init); } }, 1, { analyst_review_failed: 2 }],
  'an accepted attack': [{ kind: 'forged_signature', answer: becomes(200, 'verified', []) }, 2, {}],
  'an attack refused for another reason': [{ kind: 'wrong_key', answer: becomes(403, 'unverified', ['replay_check_unavailable']) }, 2, {}],
  'a refused benign request': [{ kind: 'benign', answer: becomes(401, 'invalid', ['signature_invalid']) }, 2, {}],
  'a 413 that does not come from the body parser': [{ kind: 'oversize_body', before: (_q, res) => res.status(413).send('too big') }, 1, { answer_unexpected_413: 1 }],
  'a rate limit': [{ kind: 'alg_confusion', before: (_q, res) => res.status(429).json({ verdict: 'unverified', codes: ['rate_limited'] }) }, 1, { answer_unexpected_429: 1 }],
  'a connection that broke': [{ kind: 'header_smuggling', before: (req) => req.socket.destroy() }, 1, { ECONNRESET: 1 }],
  'a late step': [{ kind: 'forged_signature', before: (_q, _s, next, advance) => { advance(3000); next(); } }, 1, { lag_exceeded: expect.any(Number) }],
  'an attack accepted late': [{ kind: 'forged_signature', before: (_q, _s, next, advance) => { advance(3000); next(); }, answer: becomes(200, 'verified', []) }, 1, { lag_exceeded: expect.any(Number), 'attack_verified_late:forged_signature': 1 }],
  'a request that was not logged': [{ kind: 'component_mismatch', answer: (r, rows) => { rows.delete(r.requestId); return r; } }, 1, { request_row_missing: 1 }]
};
describe('the CLI and the live floor agree', () => {
  for (const [name, [faults, code, problems]] of Object.entries(cases)) {
    it(name, async () => {
      const { cli, live } = await both(faults);
      expect([cli.code, live.code]).toEqual([code, code]);
      expect(live.out.problems).toMatchObject(problems);
      if (!problems.lag_exceeded) expect(live.out.problems).toEqual(problems);   // the steps after a late one may be late too
      for (const k of ['problems', 'floorHeld', 'allExpected', 'acceptedAttacks', 'verifiedLate', 'benign', 'malicious', 'attacks']) expect(cli.out[k], k).toEqual(live.out[k]);
      expect(cli.err.replace(/^\w+/, '')).toBe(live.err.replace(/^\w+/, ''));
      const accepted = name.includes('accepted') ? 1 : 0;
      expect([live.out.acceptedAttacks, live.out.floorHeld]).toEqual([accepted, code !== 1 && accepted === 0]);
    }, 30000);
  }
});
