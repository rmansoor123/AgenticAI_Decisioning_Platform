// plan K1 Task 12 (R10, ruling 19): the signing client, the transport, the runner's lag and the simulated analyst. What fails
// here must never look like a refused attack.
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import http from 'http';
import net from 'net';
import { signedRequest, httpTransport } from '../simulator/agent-client.js';
import { answerClass, outcomeProblem, runPlan, createRunContext, requestFor } from '../simulator/runner.js';
import { createHttpAnalyst } from '../simulator/analyst-client.js';
import { deriveKeyPair } from '../simulator/keys.js';
import { lagLimitMs, planRun } from '../simulator/plan.js';
import { planK2Run } from '../simulator/plan-k2.js';
import { scoreOutcomes } from '../../../evaluation/kya/floor-eval.js';
import { playRun } from './helpers/sim-run.js';

const RUN = 'KSIM-9311_20261221T1200';
const key = (label) => deriveKeyPair(RUN, label);
const base = { origin: 'http://localhost:3001', method: 'POST', path: '/api/kya/agent/checkout', body: { a: 1 }, operatorId: 'KOP-AAAAAAAAAAAAAAAA', signer: key('a'), nowMs: Date.parse('2026-12-21T12:00:00.000Z'), nonce: 'n'.repeat(24), runId: RUN };
const listen = async (server) => { server.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r)); return `http://127.0.0.1:${server.address().port}`; };

describe('signing client', () => {
  it('an attack that would go out as a valid request throws instead', () => {
    const none = expect.objectContaining({ code: 'attack_without_effect' });
    expect(() => signedRequest({ ...base, variant: 'wrong_key' })).toThrow(none);
    expect(() => signedRequest({ ...base, variant: 'impersonation' })).toThrow(none);
    expect(() => signedRequest({ ...base, variant: 'keyid_swap' })).toThrow(none);
    expect(() => signedRequest({ ...base, variant: 'keyid_swap', swapTo: key('a') })).toThrow(none);
    expect(() => signedRequest({ ...base, variant: 'component_mismatch', method: 'GET', body: null })).toThrow(none);
    expect(() => signedRequest({ ...base, claimed: key('b') })).toThrow(none);   // and no benign step signs with another key
    expect(signedRequest({ ...base, variant: 'wrong_key', claimed: key('b') }).headers['signature-input']).toContain(key('b').keyid);
  });
});

describe('transport', () => {
  const get = (origin, timeoutMs) => httpTransport(origin, { timeoutMs })({ method: 'GET', path: '/x', headers: {}, body: null });
  it('a refused connection, a connection cut inside the answer and a slow answer resolve as errors, never as answers', async () => {
    expect(await get('http://127.0.0.1:1', 1000)).toMatchObject({ status: 0, json: null, error: 'ECONNREFUSED' });
    const cut = net.createServer(s => { s.on('error', () => {}); s.once('data', () => { s.write('HTTP/1.1 401 Unauthorized\r\ncontent-length: 500\r\n\r\n{"verdict"'); setTimeout(() => s.destroy(), 20); }); });
    const drip = http.createServer((_q, res) => { res.writeHead(401); const t = setInterval(() => res.write(' '), 20); res.on('close', () => clearInterval(t)); });
    try {
      expect(await get(await listen(cut), 1000)).toMatchObject({ status: 0, json: null, error: 'ECONNRESET' });
      const r = await get(await listen(drip), 200);   // never idle for long, never done
      expect(r).toMatchObject({ status: 0, json: null, error: 'timeout' });
      expect(r.ms).toBeLessThan(2000);
    } finally { cut.close(); drip.close(); drip.closeAllConnections(); }
  });
});

describe('outcomes', () => {
  const ok = { stepId: 'S-000001', status: 401, verdict: 'invalid', codes: ['replay'], lagMs: 0, lagLimitMs: 1000 };
  it('only a verdict that fits its status is an answer', () => {
    expect(answerClass(ok)).toBe('invalid');
    expect(answerClass({ status: 200, verdict: 'verified', codes: [] })).toBe('verified');
    expect(answerClass({ status: 413, verdict: 'invalid', codes: ['body_too_large'] })).toBe('refused');
    for (const o of [{ status: 413, verdict: null, codes: [] }, { status: 200, verdict: 'invalid', codes: [] }, { status: 200, verdict: null, codes: [] }, { status: 429, verdict: 'unverified', codes: ['rate_limited'] }, { status: 503, verdict: 'unverified', codes: ['kya_unavailable'] }, { status: 'constructor', verdict: null }]) expect(answerClass(o)).toBe(null);
  });
  it('names why an outcome cannot be scored', () => {
    expect(outcomeProblem(ok)).toBe(null);
    expect(outcomeProblem(undefined)).toBe('missing');
    expect(outcomeProblem({ skipped: 'mandate_missing' })).toBe('mandate_missing');
    expect(outcomeProblem({ ...ok, status: 0 })).toBe('transport_error');
    expect(outcomeProblem({ ...ok, status: 0, error: 'timeout' })).toBe('timeout');
    expect(outcomeProblem({ ...ok, status: 429, verdict: 'unverified' })).toBe('answer_unexpected_429');
    expect(outcomeProblem({ ...ok, lagMs: undefined })).toBe('lag_unrecorded');
    expect(outcomeProblem({ ...ok, lagMs: 1000 })).toBe('lag_exceeded');
  });
});

describe('runner', () => {
  it('uses a mandate only when its submission verified, and sends nothing for a step that needs it', async () => {
    const plan = planRun({ runId: RUN, seed: 9311, minutes: 10 });
    const sent = [];
    const refusing = async (req) => { sent.push(req.path); return { status: 403, json: { verdict: 'unverified', codes: ['operator_not_active'], ref: 'KMD-AAAAAAAAAAAAAAAA' }, ms: 1 }; };
    let t = 0;
    const outcomes = await runPlan({ plan, origin: base.origin, send: refusing, clock: { now: () => t, until: async (ms) => { t = ms; } }, toTime: (at) => at, analyst: { review: async () => ({ activated: false }) }, principals: { enroll: async () => {} } });
    expect(sent.filter(p => p.endsWith('/checkout'))).toEqual([]);
    expect(outcomes).toHaveLength(plan.labels.length);
    const s = scoreOutcomes(plan, outcomes);
    expect(new Set(s.problems.map(p => p.split(':')[1]))).toEqual(new Set(['mandate_missing', 'replay_source_missing']));
    expect(s.floorHeld).toBe(false);
  });
});

describe('lag', () => {
  it('the limits by value: set-up and shopping, slow and fast', () => {
    const at = (atMs) => [1, 10, 29, 30].map(speed => lagLimitMs({ atMs }, speed));
    expect(at(50000)).toEqual([14000, 14000, 8275, 8000]);
    expect(at(120000)).toEqual([2000, 1000, 689, 666]);
  });
  it('a lag just inside the limit changes no answer, whichever steps are late', async () => {
    const seen = [];
    for (const [i, speed] of [1, 7, 10, 29, 30].entries()) {
      const limit = (s) => lagLimitMs(s, speed) - 2;
      const shop = (s) => s.atMs >= 120000;
      const patterns = {
        rotation: (s) => (s.kind === 'rotate_key' ? limit(s) : 0),
        others: (s) => (shop(s) && s.kind !== 'rotate_key' ? limit(s) : 0),
        setUp: (s) => (shop(s) ? 0 : Math.min(limit(s), 40000 / speed))   // caught up before shopping starts
      };
      for (const [name, late] of Object.entries(patterns)) {
        for (const seed of [9311 + i, 9341 + i]) {
          const { plan, outcomes } = await playRun({ seed, speed, late });
          const s = scoreOutcomes(plan, outcomes);
          expect(s.problems, `${name} ${speed} ${seed}`).toEqual([]);
          expect([s.floorHeld, s.allExpected, s.benignVerifiedRate], `${name} ${speed} ${seed}`).toEqual([true, true, 1]);
          seen.push(Math.max(...outcomes.map(o => o.lagMs)));
        }
      }
    }
    expect(Math.min(...seen)).toBeGreaterThan(600);
  }, 120000);
  it('a rotation that arrives late lets a dead key back in: lag_exceeded, not an accepted attack', async () => {
    let wouldAccept = 0;
    for (const seed of [9311, 9312, 9313, 9314, 9315, 9316]) {
      const { plan, outcomes } = await playRun({ seed, speed: 29, transit: (s) => (s.kind === 'rotate_key' ? 6000 : 0) });
      const attack = new Map(plan.labels.filter(l => l.class === 'attack').map(l => [l.stepId, l]));
      if (outcomes.some(o => attack.has(o.stepId) && o.verdict === 'verified')) wouldAccept++;
      const s = scoreOutcomes(plan, outcomes);
      const rotation = plan.steps.find(x => x.kind === 'rotate_key').stepId;
      expect(s.problems).toContain(`${rotation}:lag_exceeded`);
      expect([s.floorHeld, s.allExpected, s.acceptedAttacks]).toEqual([false, false, 0]);
    }
    expect(wouldAccept).toBeGreaterThan(0);   // the guard is needed: without it these read as detection failures
  }, 60000);
  it('a benign step that is late next to a key\'s end is lag_exceeded too, not a refusal', async () => {
    const { plan, outcomes } = await playRun({ seed: 9311, speed: 30, late: (s) => (s.key?.endsWith(':kt') && s.kind === 'whoami' && !s.variant ? 6000 : 0) });
    const id = plan.labels.find(l => l.kind === 'short_key_before_expiry').stepId;
    expect(outcomes.find(o => o.stepId === id)).toMatchObject({ verdict: 'invalid', codes: ['key_expired'] });
    expect(scoreOutcomes(plan, outcomes).problems).toContain(`${id}:lag_exceeded`);
  }, 30000);
});

describe('simulated analyst', () => {
  const TOKENS = ['reviewer-token-aaaaaaaaaa', 'reviewer-token-bbbbbbbbbb'];
  const analystWith = (answers) => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); const a = answers[calls.length - 1]; if (a instanceof Error) throw a; return { status: a.status ?? 200, json: async () => { if (a.text) throw new SyntaxError('x'); return a.json; } }; };
    return { calls, analyst: createHttpAnalyst({ origin: 'http://127.0.0.1:9', adminToken: 'admin', reviewerTokens: TOKENS, fetchImpl }) };
  };
  const rec = (recommendation) => ({ json: { data: { operator: { kyb: { recommendation } } } } });
  const done = (status, pendingSecondReview) => ({ json: { data: { status, pendingSecondReview } } });
  it('activates, asks the other reviewer for a second review, never activates a decline', async () => {
    const one = analystWith([rec('approve'), done('active', false)]);
    expect(await one.analyst.review('KOP-A')).toEqual({ activated: true });
    const two = analystWith([rec('review'), done('pending', true), done('active', false)]);
    expect(await two.analyst.review('KOP-A')).toEqual({ activated: true });
    expect(two.calls.map(c => c.init.headers['x-safety-reviewer-token'])).toEqual([undefined, ...TOKENS]);
    expect(two.calls.every(c => c.init.redirect === 'error' && c.init.signal)).toBe(true);
    expect(two.analyst.stats).toEqual({ reviewed: 1, activated: 1, declined: 0, secondReviews: 1, failed: 0 });
    const no = analystWith([rec('decline')]);
    expect(await no.analyst.review('KOP-A')).toEqual({ activated: false });
    expect(no.calls).toHaveLength(1);
    expect(no.analyst.stats).toMatchObject({ declined: 1, failed: 0 });
  });
  it('anything but an activated operator is a failed review; review never throws', async () => {
    for (const answers of [
      [new Error(`bad header ${TOKENS[0]}`)], [{ status: 500, json: {} }], [{ text: true }], [rec('constructor')], [rec('approve'), { status: 401, json: {} }], [rec('approve'), { json: null }],
      [rec('approve'), done('pending', false)], [rec('review'), done('active', false)], [rec('review'), done('pending', true), done('pending', true)], [rec('review'), done('pending', true), done('active', true)], [rec('review'), done('pending', true), { status: 409, json: {} }]
    ]) {
      const { analyst } = analystWith(answers);
      expect(await analyst.review('KOP-A')).toEqual({ activated: false });
      expect(analyst.stats).toMatchObject({ activated: 0, failed: 1 });
    }
  });
});

describe('K2: bursts, pages, short mandates and the hand-over queue', () => {
  const T0 = Date.parse('2026-12-21T12:00:00.000Z');
  const clockAt = () => { let t = T0; return { now: () => t, until: async (ms) => { t = Math.max(t, ms); } }; };
  /** The set-up verifies; every checkout gets its own request id. */
  const answering = (log, delay = () => 0) => async (req) => {
    const n = log.push(req);
    log.open = (log.open ?? 0) + 1; log.most = Math.max(log.most ?? 0, log.open);
    const ms = delay(req, n);
    await new Promise(r => (ms ? setTimeout(r, ms) : setImmediate(r)));
    log.open--;
    return { status: 200, json: { verdict: 'verified', codes: [], requestId: `R${n}`, ref: 'KMD-AAAAAAAAAAAAAAAA' }, ms: 1 };
  };
  const play = (plan, send, over = {}) => runPlan({ plan, origin: 'http://127.0.0.1:1', send, clock: clockAt(), toTime: (at) => T0 + at / plan.speed, analyst: { review: async () => ({ activated: true }) }, principals: { enroll: async () => {} }, ...over });
  const k2 = planK2Run({ runId: RUN, seed: 9311, minutes: 10, speed: 10 });

  it('a K1 plan gives the outcome list it gave before K2', async () => {
    const { outcomes } = await playRun({ seed: 9311 });
    expect(createHash('sha256').update(JSON.stringify(outcomes.map(({ ms: _m, requestId: _r, ref: _f, ...o }) => o))).digest('hex')).toBe('c34ef075859c00c5e08939656bb7dff908bf4047624ce4f0292d1bbb90d1d1b7');
  }, 30000);
  it('the steps of a burst are under way together, all others one by one; outcomes keep the plan order', async () => {
    const log = [];
    const order = [];
    const outcomes = await play(k2, answering(log, (req, n) => (req.path.endsWith('/checkout') ? n % 7 : 0)), { onOutcome: (o) => order.push(o.stepId) });
    expect(log.most).toBe(6);
    expect(outcomes.map(o => o.stepId)).toEqual(k2.steps.filter(s => !['enroll', 'analyst_review'].includes(s.kind)).map(s => s.stepId));
    expect(order).toEqual(outcomes.map(o => o.stepId));
    const flat = [];
    await play({ ...k2, steps: k2.steps.map(({ burst: _b, ...s }) => s) }, answering(flat));
    expect(flat.most).toBe(1);
  }, 30000);
  it('a browse sends exactly its page ids; a mandate with lifetimeMs ends at a planned time, however late it is submitted', () => {
    const ctx = createRunContext(k2);
    const at = (step, nowMs) => JSON.parse(requestFor(step, ctx, { origin: 'http://127.0.0.1:1', nowMs, toTime: (t) => T0 + t / k2.speed }).body.toString());
    const browse = k2.steps.find(s => s.kind === 'browse');
    expect(at(browse, T0)).toEqual({ pageIds: browse.pageIds });
    const short = k2.world.principals.flatMap(p => p.mandates).find(m => m.lifetimeMs);
    const step = k2.steps.find(s => s.kind === 'submit_mandate' && s.mandate === short.key);
    for (const late of [0, 1500]) expect(at(step, T0 + step.atMs / 10 + late).mandate.expiresAt).toBe(new Date(T0 + (step.atMs + short.lifetimeMs) / 10).toISOString());
  });
  it('onCheckout gets every checkout with a request id, four at a time, does not hold up the plan, and is waited for at the end', async () => {
    const log = [];
    const seen = []; let open = 0; let most = 0; let sentAtFirstEnd = null;
    const outcomes = await play(k2, answering(log), {
      onCheckout: async ({ step, outcome, request }) => {
        most = Math.max(most, ++open);
        await new Promise(r => setTimeout(r, 20));
        sentAtFirstEnd ??= log.length;
        open--; seen.push(outcome.requestId);
        expect(request.path).toBe('/api/kya/agent/checkout');
        expect(outcome.stepId).toBe(step.stepId);
        if (seen.length % 5 === 0) throw new Error('a failed hand-over stops nothing');
      }
    });
    const checkouts = log.map((r, i) => [r, `R${i + 1}`]).filter(([r]) => r.path.endsWith('/checkout')).map(([, id]) => id);
    expect([...seen].sort()).toEqual(checkouts.sort());
    expect([most, open]).toEqual([4, 0]);
    expect(sentAtFirstEnd).toBeGreaterThan(5);
    expect(outcomes.length).toBe(log.length);
  });
  it('a hand-over that never ends is given up after drainMs; a checkout without a request id is not handed over', async () => {
    let calls = 0;
    const started = Date.now();
    const outcomes = await play(k2, answering([]), { drainMs: 50, onCheckout: () => { calls++; return new Promise(() => {}); } });
    expect(calls).toBe(4);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(outcomes.length).toBeGreaterThan(300);
    const none = await play(k2, async (req) => ({ status: 200, json: { verdict: 'verified', codes: [], ref: 'KMD-AAAAAAAAAAAAAAAA' }, ms: 1, req }), { onCheckout: () => { throw new Error('called'); } });
    expect(none.every(o => o.requestId === null)).toBe(true);
  });
});
