// Grey-zone reviewer (R6; plan ATO-2 ruling 12): own budget + rate limiter, $0.02 reserve per started review, hourly cap,
// per-session dedupe, queue max, timeout, concurrency 1; every skip recorded; the LLM is a stub.
// Controller rulings (Task 9): M3 a budget/rate skip refunds the session dedupe mark and the hourly slot; P0 raise-only
// (ALLOW never lowers, including a dedupe-reused verdict); every settled reason is code-shaped (passes agentReviewOf).
import { describe, it, expect, vi } from 'vitest';
import { GreyZoneReviewer, REVIEW_DEFAULTS, reviewInput, verdictOf, createGreyZoneReviewer, EVALUATE_EVENT_PREFIX, REVIEW_BUDGET_PREFIX } from '../review.js';
import { AtoPrevention, agentReviewOf, REVIEW_REASON_RE } from '../prevention.js';
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { inPrivateScope } from '../../../agents/core/private-scope.js';

const job = (n, over = {}) => ({ event: { eventId: `AEV-R-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-R1', sessionId: `SES-R-${n}`, ts: '2026-12-10T10:00:00.000Z', userAgent: 'UA-SECRET', ip: '198.19.0.7', deviceId: 'dev', score: { value: 45, band: 'grey', factors: [{ feature: 'device_new' }, { feature: 'network_risk' }] }, ...over }, chain: { stage: 'ACCESS' }, band: 'grey' });
const budget = (ok = true) => ({ canSpend: vi.fn(async () => ok), record: vi.fn(async () => {}) });
const limiter = (ok = true) => ({ tryAcquire: vi.fn(() => ok) });
const agentWith = (fn) => ({ evaluateEvent: vi.fn(fn) });
const done = (action) => async () => ({ result: { recommendation: { action } } });
const settled = () => { const got = []; return { got, cb: (r) => { got.push(r); } }; };
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const make = (over = {}) => new GreyZoneReviewer({ getAgent: over.getAgent ?? (() => over.agent ?? agentWith(done('CHALLENGE'))), budget: over.budget ?? budget(), limiter: over.limiter ?? limiter(), costProbe: over.costProbe, enabled: over.enabled ?? true, config: { ...REVIEW_DEFAULTS, ...(over.config || {}) }, clock: over.clock ?? (() => Date.parse('2026-12-10T10:00:00.000Z')), log: vi.fn() });

describe('reviewInput / verdictOf', () => {
  it('the agent input carries ids, score, band, stage and factor names, never userAgent, fingerprint or IP', () => {
    const input = reviewInput(job(1));
    expect(input).toEqual({ type: 'ato_grey_review', sellerId: 'SLR-R1', sessionId: 'SES-R-1', eventId: 'AEV-R-1', eventType: 'LOGIN_SUCCESS', score: 45, band: 'grey', killChainStage: 'ACCESS', factors: ['device_new', 'network_risk'], submittedAt: '2026-12-10T10:00:00.000Z' });
    expect(JSON.stringify(input)).not.toMatch(/UA-SECRET|198\.19|deviceFingerprint|userAgent|"ip"/);
  });
  it('maps the agent decision (recommendation or decision); containment REVIEW passes through; junk is null', () => {
    expect(verdictOf({ result: { recommendation: { action: 'BLOCK' } } })).toBe('BLOCK');
    expect(verdictOf({ result: { decision: { action: 'ALLOW' } } })).toBe('ALLOW');
    expect(verdictOf({ result: { decision: 'REVIEW' } })).toBe('REVIEW');
    expect(verdictOf({ result: { decision: { action: 'drop table' } } })).toBeNull();
    expect(verdictOf(null)).toBeNull();
  });
});

describe('GreyZoneReviewer', () => {
  it('reviews with the agent, reserves $0.02 first, and settles done with the verdict (no free LLM text)', async () => {
    const b = budget();
    const agent = agentWith(async () => ({ result: { recommendation: { action: 'BLOCK', reason: 'seller x@example.test hijacked' }, reasoning: 'free text' } }));
    const r = make({ agent, budget: b });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    expect(s.got).toEqual([{ status: 'done', verdict: 'BLOCK' }]);
    expect(b.canSpend).toHaveBeenCalledWith(0.02);
    expect(b.record).toHaveBeenCalledWith(0.02);
    expect(agent.evaluateEvent).toHaveBeenCalledWith('SLR-R1', expect.objectContaining({ type: 'ato_grey_review', eventId: 'AEV-R-1' }), { evaluationType: 'ato_grey_review', entityId: 'AEV-R-1' });
    expect(r.status()).toMatchObject({ done: 1, skipped: 0, reservedUsd: 0.02 });
  });
  it('final fix I1: the agent call runs inside the core private scope, including its fire-and-forget work; the reviewer itself stays public', async () => {
    const seen = {};
    let late;
    const agent = agentWith(async () => {
      seen.inCall = inPrivateScope();
      late = new Promise(r => setTimeout(() => r(inPrivateScope()), 2));   // e.g. a verdict publish or eval call not awaited
      return { result: { recommendation: { action: 'ALLOW' } } };
    });
    const r = make({ agent });
    const s = settled();
    r.enqueue(job(1), (rv) => { seen.inSettle = inPrivateScope(); s.cb(rv); });
    await flush();
    expect(s.got).toEqual([{ status: 'done', verdict: 'ALLOW' }]);
    expect(seen.inCall).toBe(true);
    expect(await late).toBe(true);
    expect(seen.inSettle).toBe(false);   // the decision path (executor, records) runs outside the scope
    expect(inPrivateScope()).toBe(false);
  });
  it('one review per session per 24 h: later grey events reuse the verdict; after 24 h it reviews again', async () => {
    const agent = agentWith(done('ALLOW'));
    let now = Date.parse('2026-12-10T10:00:00.000Z');
    const r = make({ agent, clock: () => now });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    r.enqueue(job(2, { sessionId: 'SES-R-1' }), s.cb);
    expect(s.got[1]).toEqual({ status: 'skipped', reason: 'session_reviewed', verdict: 'ALLOW' });
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(1);
    now += REVIEW_DEFAULTS.sessionDedupeMs;
    r.enqueue(job(3, { sessionId: 'SES-R-1' }), s.cb);
    await flush();
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(2);
  });
  it('caps: hourly, queue size; budget and rate exhaustion skip without calling the agent', async () => {
    // one collector per reviewer: a late timeout of one scenario can never be read as another scenario's result
    const h = settled();
    const hourly = make({ config: { maxPerHour: 1 } });
    hourly.enqueue(job(1), h.cb);
    hourly.enqueue(job(2), h.cb);
    expect(h.got).toEqual([{ status: 'skipped', reason: 'hourly_cap' }]);
    const q = settled();
    const slow = make({ agent: agentWith(() => new Promise(() => {})), config: { queueMax: 1, timeoutMs: 60000 } });
    slow.enqueue(job(3), q.cb); slow.enqueue(job(4), q.cb); slow.enqueue(job(5), q.cb);
    expect(q.got).toEqual([{ status: 'skipped', reason: 'queue_full' }]);
    await slow.stop({ timeoutMs: 1 });
    const agent = agentWith(done('BLOCK'));
    const b = settled();
    make({ agent, budget: budget(false) }).enqueue(job(6), b.cb);
    await flush();
    expect(b.got).toEqual([{ status: 'skipped', reason: 'budget_exhausted' }]);
    const l = settled();
    make({ agent, limiter: limiter(false) }).enqueue(job(7), l.cb);
    await flush();
    expect(l.got).toEqual([{ status: 'skipped', reason: 'rate_limited' }]);
    expect(agent.evaluateEvent).not.toHaveBeenCalled();
  });
  it('M3: a budget skip refunds the session dedupe mark and the hourly slot (the session is reviewed once budget returns)', async () => {
    let ok = false;
    const b = { canSpend: vi.fn(async () => ok), record: vi.fn(async () => {}) };
    const agent = agentWith(done('BLOCK'));
    const r = make({ agent, budget: b, config: { maxPerHour: 1 } });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    expect(s.got).toEqual([{ status: 'skipped', reason: 'budget_exhausted' }]);
    expect(r.status().hourlyUsed).toBe(0);
    expect(b.record).not.toHaveBeenCalled();
    ok = true;
    r.enqueue(job(2, { sessionId: 'SES-R-1' }), s.cb);   // same session: not session_reviewed; not hourly_cap (slot refunded)
    await flush();
    expect(s.got[1]).toEqual({ status: 'done', verdict: 'BLOCK' });
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(1);
    expect(r.status().hourlyUsed).toBe(1);
  });
  it('fix m4: agent_unavailable refunds the session mark and the hourly slot (and takes no rate-limit token)', async () => {
    let agent = null;
    const lim = limiter();
    const r = make({ getAgent: () => agent, limiter: lim, config: { maxPerHour: 1 } });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    expect(s.got).toEqual([{ status: 'skipped', reason: 'agent_unavailable' }]);
    expect(r.status().hourlyUsed).toBe(0);
    expect(lim.tryAcquire).not.toHaveBeenCalled();
    agent = agentWith(done('BLOCK'));
    r.enqueue(job(2, { sessionId: 'SES-R-1' }), s.cb);
    await flush();
    expect(s.got[1]).toEqual({ status: 'done', verdict: 'BLOCK' });
    expect(r.status().hourlyUsed).toBe(1);
  });
  it('M3: a rate-limit skip refunds the session dedupe mark and the hourly slot', async () => {
    let ok = false;
    const lim = { tryAcquire: vi.fn(() => ok) };
    const agent = agentWith(done('CHALLENGE'));
    const r = make({ agent, limiter: lim, config: { maxPerHour: 1 } });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    expect(s.got).toEqual([{ status: 'skipped', reason: 'rate_limited' }]);
    expect(r.status().hourlyUsed).toBe(0);
    ok = true;
    r.enqueue(job(2, { sessionId: 'SES-R-1' }), s.cb);
    await flush();
    expect(s.got[1]).toEqual({ status: 'done', verdict: 'CHALLENGE' });
    expect(r.status().hourlyUsed).toBe(1);
  });
  it('timeout, agent errors (code only), a missing agent, the /evaluate path and ATO_AGENT_REVIEW=false are recorded skips', async () => {
    const s = settled();
    const t = make({ agent: agentWith(() => new Promise(() => {})), config: { timeoutMs: 5 } });
    t.enqueue(job(1), s.cb);
    await new Promise(r => setTimeout(r, 30));
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'timeout' });
    const e = make({ agent: agentWith(async () => { throw Object.assign(new Error('401 sk-live-secret'), { code: 'ERR_LLM' }); }) });
    e.enqueue(job(2), s.cb);
    await flush();
    // deviation (agentReviewOf accepts only /^[a-z0-9_]{1,64}$/): the settled reason is the code agent_error; the error
    // code itself is counted in status().skippedBy and logged
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'agent_error' });
    expect(e.status().skippedBy).toMatchObject({ 'agent_error:ERR_LLM': 1 });
    const none = new GreyZoneReviewer({ getAgent: () => null, budget: budget(), limiter: limiter(), config: REVIEW_DEFAULTS, log: vi.fn() });
    none.enqueue(job(3), s.cb);
    await flush();
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'agent_unavailable' });
    make().enqueue(job(4, { eventId: `${EVALUATE_EVENT_PREFIX}abc` }), s.cb);
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'evaluate_path' });
    make({ enabled: false }).enqueue(job(5), s.cb);
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'disabled_by_env' });
    expect(JSON.stringify(s.got)).not.toContain('sk-live');
    // every settled review passes agentReviewOf unchanged (code-shaped reasons only)
    for (const rv of s.got) {
      expect(rv.reason).toMatch(REVIEW_REASON_RE);
      expect(agentReviewOf(rv)).toEqual({ status: rv.status, verdict: rv.verdict ?? null, reason: rv.reason });
    }
  });
  it('runs one review at a time; stop settles the queue as stopped and waits for the one in flight', async () => {
    let release;
    const agent = agentWith(() => new Promise(r => { release = () => r({ result: { recommendation: { action: 'CHALLENGE' } } }); }));
    const r = make({ agent });
    const s = settled();
    r.enqueue(job(1), s.cb); r.enqueue(job(2), s.cb);
    await flush();
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(1);
    expect(r.status()).toMatchObject({ inFlight: 1, queued: 1 });
    const stopping = r.stop({ timeoutMs: 1000 });
    expect(s.got).toEqual([{ status: 'skipped', reason: 'stopped' }]);
    release();
    await stopping;
    expect(s.got[1]).toEqual({ status: 'done', verdict: 'CHALLENGE' });
    r.enqueue(job(3), s.cb);
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'stopped' });
  });
  it('a timed-out review keeps the single slot until the agent settles (bounded): no second agent call overlaps it', async () => {
    let release;
    const agent = agentWith(() => new Promise(r => { release = () => r({ result: { recommendation: { action: 'ALLOW' } } }); }));
    const r = make({ agent, config: { timeoutMs: 20 } });
    const s = settled();
    r.enqueue(job(1), s.cb); r.enqueue(job(2), s.cb);
    await new Promise(res => setTimeout(res, 30));
    expect(s.got).toEqual([{ status: 'skipped', reason: 'timeout' }]);
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(1);   // the timed-out call still holds the slot
    release();
    await flush();
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(2);
  });
  it('a throwing onSettled never breaks the reviewer', async () => {
    const r = make();
    r.enqueue(job(1), () => { throw new Error('x'); });
    await flush();
    expect(r.status().done).toBe(1);
  });
});

describe('fix m8: reserve, then reconcile with the actual cost from the cost tracker', () => {
  const realBudget = () => new SafetyBudget({ dailyCapUsd: 0.5, redisProvider: () => null, keyPrefix: REVIEW_BUDGET_PREFIX, clock: () => Date.parse('2026-12-10T10:00:00.000Z') });
  // the probe returns the reviewing agent's cumulative tracked cost; each agent call adds `per` dollars to it
  const tracked = (per) => { let total = 1.234; return { probe: vi.fn(async () => total), agent: agentWith(async () => { total += per; return { result: { recommendation: { action: 'CHALLENGE' } } }; }) }; };
  it('a review the tracker prices at $0.05 consumes $0.05 of the $0.50 budget (reserve $0.02 + reconcile $0.03)', async () => {
    const b = realBudget();
    const t = tracked(0.05);
    const r = make({ agent: t.agent, budget: b, costProbe: t.probe });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    expect(s.got).toEqual([{ status: 'done', verdict: 'CHALLENGE' }]);
    expect(await b.spentToday()).toBeCloseTo(0.05, 6);
    expect(r.status()).toMatchObject({ reservedUsd: 0.02, chargedUsd: 0.05 });
  });
  it('never charges less than the reserve; an unavailable tracker falls back to the reserve', async () => {
    const cheap = realBudget();
    const t = tracked(0.004);
    const r = make({ agent: t.agent, budget: cheap, costProbe: t.probe });
    r.enqueue(job(1), () => {});
    await flush();
    expect(await cheap.spentToday()).toBeCloseTo(0.02, 6);
    const down = realBudget();
    const r2 = make({ agent: agentWith(done('ALLOW')), budget: down, costProbe: async () => { throw new Error('tracker down'); } });
    r2.enqueue(job(2), () => {});
    await flush();
    expect(await down.spentToday()).toBeCloseTo(0.02, 6);
    const nan = realBudget();
    let n = 0;
    const r3 = make({ agent: agentWith(done('ALLOW')), budget: nan, costProbe: async () => (n++ === 0 ? 1 : 'x') });
    r3.enqueue(job(3), () => {});
    await flush();
    expect(await nan.spentToday()).toBeCloseTo(0.02, 6);
  });
  it('the daily cap holds on actual spend: once actual spend exceeds the cap no review starts', async () => {
    const b = realBudget();
    const t = tracked(0.2);
    const r = make({ agent: t.agent, budget: b, costProbe: t.probe });
    const s = settled();
    for (let i = 1; i <= 4; i++) { r.enqueue(job(i), s.cb); await flush(); }
    // 0.2, 0.4, then 0.42 <= 0.5 lets the third start (overshoot bounded by one review), 0.62 > 0.5 stops the fourth
    expect(s.got.map(x => x.status)).toEqual(['done', 'done', 'done', 'skipped']);
    expect(s.got[3]).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    expect(await b.spentToday()).toBeCloseTo(0.6, 6);
    expect(t.agent.evaluateEvent).toHaveBeenCalledTimes(3);
  });
});

describe('raise-only with the real reviewer (controller ruling P0)', () => {
  const tracker = { advance: vi.fn(async () => ({ stage: 'NONE', band: 'low', score: 0, reasons: [] })) };
  const ev = (n) => ({ eventId: `AEV-P-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-R1', sessionId: 'SES-P', ts: '2026-12-10T10:00:00.000Z', score: { value: 45, band: 'grey', factors: [], critical: [], weightsVersion: 'w' } });
  const run = async (action) => {
    const executor = { execute: vi.fn(async () => ({})), status: () => ({}) };
    const reviewer = make({ agent: agentWith(done(action)) });
    const p = new AtoPrevention({ tracker, executor, reviewer, log: vi.fn() });
    await p.handle(ev(1)); await flush();
    await p.handle(ev(2)); await flush();
    const byEvent = new Map();   // one decision per event (a high band fires more than one rule)
    for (const [a] of executor.execute.mock.calls) if (!byEvent.has(a.event.eventId)) byEvent.set(a.event.eventId, a.decision);
    expect([...byEvent.keys()]).toEqual(['AEV-P-1', 'AEV-P-2']);
    expect(reviewer.status().done).toBe(1);   // the second event reused the session's verdict
    return [...byEvent.values()];
  };
  it('ALLOW (fresh and dedupe-reused) never lowers the grey band', async () => {
    const [first, reused] = await run('ALLOW');
    expect(first).toMatchObject({ effectiveBand: 'grey', agentReview: { status: 'done', verdict: 'ALLOW', reason: null } });
    expect(reused).toMatchObject({ effectiveBand: 'grey', agentReview: { status: 'skipped', verdict: 'ALLOW', reason: 'session_reviewed' } });
  });
  it('BLOCK (fresh and dedupe-reused) raises the band to high', async () => {
    const [first, reused] = await run('BLOCK');
    expect(first.effectiveBand).toBe('high');
    expect(reused).toMatchObject({ effectiveBand: 'high', agentReview: { status: 'skipped', verdict: 'BLOCK', reason: 'session_reviewed' } });
  });
});

describe('createGreyZoneReviewer (env, bounded)', () => {
  it('reads the documented env vars within bounds; the budget is its own Redis partition', () => {
    const r = createGreyZoneReviewer({ env: { ATO_REVIEW_MAX_PER_HOUR: '5', ATO_REVIEW_DAILY_BUDGET_USD: '9', ATO_REVIEW_CALLS_PER_MINUTE: '0' }, getAgent: () => null, redisProvider: () => null, log: vi.fn() });
    expect(r.config).toMatchObject({ maxPerHour: 5, dailyBudgetUsd: 0.5, callsPerMinute: 6, reserveUsd: 0.02, sessionDedupeMs: 86400000, queueMax: 50, timeoutMs: 60000 });
    expect(r.budget.keyPrefix).toBe(REVIEW_BUDGET_PREFIX);
    expect(r.budget.dailyCapUsd).toBe(0.5);
    expect(r.limiter.perMinute).toBe(6);
    expect(typeof r.costProbe).toBe('function');
    expect(createGreyZoneReviewer({ env: { ATO_AGENT_REVIEW: 'false' }, getAgent: () => null, redisProvider: () => null }).enabled).toBe(false);
  });
});
