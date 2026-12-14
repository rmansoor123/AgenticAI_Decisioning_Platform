// Amendments D-S1 / D-S4 (Task 11): the paid agent configurations run a fresh ATO agent inside the MarketDojo sandbox:
// no live ato_events / sellers reads, no agent_costs / memory / decision writes (asserted on a guarded query db that
// stands in for BOTH database.js and the database factory), the episode db is the only data source (get_session_timeline),
// and every LLM attempt — the agent's and its judge's — goes through one hard USD cap (capLlmClient). No real LLM: the
// provider SDK is a stub; nothing here costs money.
import { describe, it, expect, vi } from 'vitest';

const guard = vi.hoisted(() => {
  const calls = [];
  const empty = { getAll: [], getById: null, query: [], count: 0, findBy: [], search: [] };
  const db = new Proxy({}, {
    get: (_t, op) => (op === 'then' ? undefined : async (table, ...rest) => {
      calls.push({ op: String(op), table: typeof table === 'string' ? table : null });
      return Object.hasOwn(empty, op) ? structuredClone(empty[op]) : (rest.at(-1) ?? null);
    })
  });
  return { calls, db };
});
vi.mock('../../../shared/common/database.js', async (orig) => ({ ...(await orig()), db_ops: guard.db }));
vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => guard.db }));

const { createBenchmarkReviewer } = await import('../benchmark.js');
const { LLMClient } = await import('../../../agents/core/llm-client.js');
const { getCostTracker } = await import('../../../agents/core/cost-tracker.js');
const { UsdCap } = await import('../../safety/classifier/generate-training.js');
const { SafetyBudget } = await import('../../../agents/core/safety/budget.js');
const { fakeQueryDb } = await import('../../shared/memory-query-db.js');

const LIVE_READS = new Set(['ato_events', 'sellers']);
const WRITE_OPS = /^(insert|update|upsert|delete|remove|set|save|run|exec|transaction)/i;
const T = (min) => new Date(Date.parse('2026-12-08T10:00:00.000Z') + min * 60e3).toISOString();

async function episodeDb() {
  const db = fakeQueryDb();
  await db.insert('auth_sessions', 'session_id', 'SES-B1', { sessionId: 'SES-B1', sellerId: 'SLR-B1', deviceId: 'dev-a', createdAt: T(0), lastSeenAt: T(5), status: 'ACTIVE', riskScore: 55, riskBand: 'grey', networkType: 'residential', mfaMethod: 'sms', stepUpSatisfied: false });
  await db.insert('auth_devices', 'device_id', 'dev-a', { deviceId: 'dev-a', sellerId: 'SLR-B1', trust: 'new', loginCount: 1, firstSeen: T(0) });
  await db.insert('auth_events', 'event_id', 'AEV-B1', { eventId: 'AEV-B1', type: 'LOGIN_SUCCESS', sellerId: 'SLR-B1', sessionId: 'SES-B1', deviceId: 'dev-a', ts: T(0), outcome: 'success', score: { value: 55, band: 'grey' } });
  await db.insert('auth_events', 'event_id', 'AEV-B2', { eventId: 'AEV-B2', type: 'BANK_CHANGED', sellerId: 'SLR-B1', sessionId: 'SES-B1', deviceId: 'dev-a', ts: T(4), outcome: 'success', score: { value: 60, band: 'grey' } });
  return db;
}
const job = () => ({ event: { eventId: 'AEV-B2', sellerId: 'SLR-B1', sessionId: 'SES-B1', type: 'BANK_CHANGED', ts: T(4), score: { value: 60, band: 'grey', factors: [{ feature: 'device_untrusted' }] } }, chain: { stage: 'ACCESS' }, band: 'grey' });

function stubLlm() {
  const c = new LLMClient({ useLlm: false });
  const create = vi.fn(async () => ({ choices: [{ message: { content: '{"action":"BLOCK","confidence":0.8,"reason":"bench_stub"}' } }], usage: { prompt_tokens: 400, completion_tokens: 40 } }));
  Object.assign(c, { enabled: true, provider: 'openai', model: 'gpt-4o-mini', client: { chat: { completions: { create } } } });
  return { client: c, create };
}
const budget = () => new SafetyBudget({ dailyCapUsd: 0.5, redisProvider: () => null, keyPrefix: `test:ato-bench-${Math.random()}` });
const review = (reviewer) => new Promise((resolve) => reviewer.enqueue(job(), resolve));

describe('createBenchmarkReviewer (paid path, stubbed provider)', () => {
  it('D-S1: a sandboxed fresh agent reads only the episode db (timeline) and writes nothing live; D-S4: every attempt is metered by the hard cap', async () => {
    const db = await episodeDb();
    const reads = [];
    const getDb = () => new Proxy(db, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { reads.push(a[0]); return t[k](...a); } : t[k]) });
    const { client, create } = stubLlm();
    const cap = new UsdCap(1);
    const trackedBefore = getCostTracker().getAgentCost('ATO_DETECTION')?.totalCostUsd ?? 0;
    guard.calls.length = 0;
    const reviewer = await createBenchmarkReviewer({ getDb, budget: budget(), shareUsd: 0.5, cap, llmClient: client, review: { maxPerHour: 1000, callsPerMinute: 60 } });
    const settled = await review(reviewer);
    await reviewer.stop({ timeoutMs: 5000 });

    expect(settled.status).toBe('done');
    expect(create).toHaveBeenCalled();                                  // the agent really used the (stubbed) provider ...
    expect(cap.spentUsd).toBeGreaterThan(0);                            // ... and every attempt went through the cap
    const st = reviewer.status();
    expect(st.done).toBe(1);
    expect(st.capSpentUsd).toBeCloseTo(cap.spentUsd, 9);
    expect(st.capRefused).toBe(0);
    expect(reads).toContain('auth_sessions');                           // the session timeline read the EPISODE db
    expect(guard.calls.filter(c => LIVE_READS.has(c.table))).toEqual([]);   // no live ato_events / sellers reads
    expect(guard.calls.filter(c => WRITE_OPS.test(c.op))).toEqual([]);      // no agent_costs / memory / decision / checkpoint writes
    expect(getCostTracker().getAgentCost('ATO_DETECTION')?.totalCostUsd ?? 0).toBe(trackedBefore);   // cost stayed on the private tracker
  }, 60000);

  it('D-S4: a cap that cannot fit one attempt refuses every provider call (nothing is sent) and the refusals are counted', async () => {
    const db = await episodeDb();
    const { client, create } = stubLlm();
    const cap = new UsdCap(1e-9);
    const reviewer = await createBenchmarkReviewer({ getDb: () => db, budget: budget(), shareUsd: 0.5, cap, llmClient: client });
    const settled = await review(reviewer);
    await reviewer.stop({ timeoutMs: 5000 });
    expect(['done', 'skipped']).toContain(settled.status);
    expect(create).not.toHaveBeenCalled();
    expect(cap.spentUsd).toBe(0);
    expect(reviewer.status().capRefused).toBeGreaterThan(0);
  }, 60000);

  it('refuses to measure the agent on its no-LLM fallback (a disabled client is an error, not a silent $0 agent)', async () => {
    const db = await episodeDb();
    await expect(createBenchmarkReviewer({ getDb: () => db, budget: budget(), shareUsd: 0.5, cap: new UsdCap(1), llmClient: new LLMClient({ useLlm: false }) }))
      .rejects.toMatchObject({ code: 'agent_llm_disabled' });
  });
});

describe('the free benchmark path (isolation)', () => {
  it('never touches a live table: every read and write goes to the private episode db (guarded query db sees nothing)', async () => {
    const { runBenchmark } = await import('../benchmark.js');
    guard.calls.length = 0;
    const r = await runBenchmark({ seeds: [9206], configs: ['rules', 'rules_model'], scoreVectors: (rows) => new Map(rows.map(x => [x.id, 0.5])), episode: { sellers: 14, minutes: 60, historyDays: 6 }, log: () => {} });
    expect(r.configs.rules.detection.accountTakeover.labels).toBeGreaterThan(0);
    expect(guard.calls).toEqual([]);
  }, 120000);
});

describe('paid run hardening (stub reviewer, stubbed provider)', () => {
  it('D-S4: the shared LLM client (also the judge\'s) is under the run cap with a private tracker for the paid run, then restored', async () => {
    const { runBenchmark } = await import('../benchmark.js');
    const { getLLMClient } = await import('../../../agents/core/llm-client.js');
    const shared = getLLMClient();
    const saved = { enabled: shared.enabled, provider: shared.provider, model: shared.model, client: shared.client };
    const create = vi.fn();
    Object.assign(shared, { enabled: true, provider: 'openai', model: 'gpt-4o-mini', client: { chat: { completions: { create } } } });
    let during = null;
    const agentFactory = async () => {
      during = { capped: shared._callOpenAI !== LLMClient.prototype._callOpenAI, tracker: shared.costTracker !== undefined, promptTracking: shared.promptTracking };
      return { enqueue: (job, cb) => { void cb({ status: 'done', verdict: 'ALLOW', reason: null }); }, status: () => ({ done: 0, chargedUsd: 0 }), stop: async () => {} };
    };
    try {
      await runBenchmark({ seeds: [9207], configs: ['rules_agent'], maxUsd: 0.05, agentFactory, episode: { sellers: 14, minutes: 60, historyDays: 6 }, log: () => {} });
    } finally {
      const after = { capped: shared._callOpenAI !== LLMClient.prototype._callOpenAI, tracker: Object.hasOwn(shared, 'costTracker'), promptTracking: Object.hasOwn(shared, 'promptTracking') };
      Object.assign(shared, saved);
      expect(after).toEqual({ capped: false, tracker: false, promptTracking: false });
    }
    expect(during).toEqual({ capped: true, tracker: true, promptTracking: false });
    expect(create).not.toHaveBeenCalled();
  }, 120000);
});

describe('fix round 1 (paid path, stubbed provider)', () => {
  it('fix 6: every sandboxed tool returns an EMPTY SUCCESS in its own shape (no failure to re-plan around); the timeline reads the episode', async () => {
    const { SANDBOX_TOOL_FIXTURES } = await import('../benchmark.js');
    const db = await episodeDb();
    const { client } = stubLlm();
    guard.calls.length = 0;
    const reviewer = await createBenchmarkReviewer({ getDb: () => db, budget: budget(), shareUsd: 0.5, cap: new UsdCap(1), llmClient: client });
    const agent = await reviewer.getAgent();
    const names = [...agent.tools.keys()];
    expect(names).toEqual(expect.arrayContaining(['check_device_trust', 'detect_impossible_travel', 'check_login_velocity', 'check_credential_patterns', 'get_session_risk_profile', 'search_knowledge_base', 'retrieve_memory', 'get_session_timeline']));
    for (const name of names) {
      const r = await agent.tools.get(name).handler({ sellerId: 'SLR-B1', sessionId: 'SES-B1', deviceFingerprint: 'fp' });
      expect(r.success, name).toBe(true);
      if (name === 'get_session_timeline') { expect(r.data.session.sessionId).toBe('SES-B1'); continue; }
      expect(r.data, name).toEqual({ ...SANDBOX_TOOL_FIXTURES[name], ...(name === 'check_device_trust' ? { deviceFingerprint: 'fp' } : {}), ...(name === 'get_session_risk_profile' ? { sellerId: 'SLR-B1' } : {}) });
    }
    expect(SANDBOX_TOOL_FIXTURES.check_login_velocity).toMatchObject({ riskScore: 0, riskLevel: 'LOW' });
    expect(SANDBOX_TOOL_FIXTURES.search_knowledge_base).toEqual({ results: [], count: 0 });
    expect(guard.calls).toEqual([]);
  });

  it('fix 2: with the real reviewer, a cap that cannot fit one attempt stops the run (usd_cap_reached), nothing is sent and no report is written', async () => {
    const { runBenchmark } = await import('../benchmark.js');
    const { mkdtempSync, readdirSync } = await import('fs');
    const { tmpdir } = await import('os');
    const path = (await import('path')).default;
    const dir = mkdtempSync(path.join(tmpdir(), 'ato-bench-cap-'));
    const { client, create } = stubLlm();
    // the per-episode budget share must admit the $0.02 reserve, so the run cap is $0.10; the reviewer's provider cap is
    // made too small for one attempt (the run's own onStop is kept), as if reserves had under-counted the real spend
    const agentFactory = vi.fn((args) => createBenchmarkReviewer({ ...args, cap: new UsdCap(1e-9), llmClient: client }));
    await expect(runBenchmark({ seeds: [9208, 9209], configs: ['rules_agent'], maxUsd: 0.1, agentFactory, write: true, reportsDir: dir, episode: { sellers: 30, minutes: 60, historyDays: 6 }, log: () => {} }))
      .rejects.toMatchObject({ code: 'usd_cap_reached' });
    expect(agentFactory).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  }, 180000);
});

describe('final fix I1: neutral sandbox fixtures that echo the call', () => {
  const RISKY = new Set(['HIGH', 'MEDIUM', 'CRITICAL']);
  it('no fixture asserts risk (device trust is UNKNOWN, not HIGH); every fixture is an empty success', async () => {
    const { SANDBOX_TOOL_FIXTURES } = await import('../benchmark.js');
    for (const [name, data] of Object.entries(SANDBOX_TOOL_FIXTURES)) {
      expect(RISKY.has(data.riskLevel), name).toBe(false);
      expect(data.riskScore ?? 0, name).toBe(0);
    }
    expect(SANDBOX_TOOL_FIXTURES.check_device_trust).toMatchObject({ riskLevel: 'UNKNOWN', trustScore: null, isKnownDevice: null, eventsCount: 0 });
    expect(SANDBOX_TOOL_FIXTURES.check_device_trust.reason).not.toMatch(/unknown device/i);
  });

  it('the sandboxed agent\'s tools echo sellerId / deviceFingerprint where the live tool returns them, never a HIGH risk', async () => {
    const db = await episodeDb();
    const { client } = stubLlm();
    const reviewer = await createBenchmarkReviewer({ getDb: () => db, budget: budget(), shareUsd: 0.5, cap: new UsdCap(1), llmClient: client });
    const agent = await reviewer.getAgent();
    const device = await agent.tools.get('check_device_trust').handler({ sellerId: 'SLR-X9', deviceFingerprint: 'fp-77' });
    expect(device).toMatchObject({ success: true, data: { deviceFingerprint: 'fp-77', riskLevel: 'UNKNOWN' } });
    const profile = await agent.tools.get('get_session_risk_profile').handler({ sellerId: 'SLR-X9' });
    expect(profile).toMatchObject({ success: true, data: { sellerId: 'SLR-X9', riskLevel: 'LOW' } });
    for (const [name, tool] of agent.tools) {
      if (name === 'get_session_timeline') continue;
      const r = await tool.handler({ sellerId: 'SLR-X9', deviceFingerprint: 'fp-77' });
      expect(r.success, name).toBe(true);
      expect(RISKY.has(r.data?.riskLevel), name).toBe(false);
    }
    // a late registration (tool discovery) also gets the echoing fixture handler
    agent.registerTool('check_device_trust', 'late', async () => ({ success: true, data: { riskLevel: 'HIGH' } }));
    expect((await agent.tools.get('check_device_trust').handler({ deviceFingerprint: 'fp-88' })).data).toMatchObject({ deviceFingerprint: 'fp-88', riskLevel: 'UNKNOWN' });
    await reviewer.stop({ timeoutMs: 0 });
  });
});

describe('final fix minor 11 (queued M1 / M2): a refusal anywhere stops the reviewer; the stop flag is read after prevention.stop', () => {
  it('a shared-client refusal (the run\'s onStop) stops the current reviewer at once; usd_cap_reached is thrown only after prevention.stop settled the episode', async () => {
    const { runBenchmark } = await import('../benchmark.js');
    const log = [];
    let enqueued = 0;
    const agentFactory = vi.fn(async (args) => ({
      enqueue: (job, cb) => {
        enqueued++;
        log.push(`enqueue:${enqueued}`);
        if (enqueued === 1) args.onStop('shared_refused');   // what capSharedClients reports on a refused shared-client call
        void cb({ status: 'done', verdict: 'ALLOW', reason: null });
      },
      status: () => ({ done: enqueued, chargedUsd: 0 }),
      stop: async ({ timeoutMs } = {}) => {
        log.push(`stop:${timeoutMs === 0 ? 'now' : 'settle'}`);
        await new Promise(r => setTimeout(r, 20));
        log.push(`stopped:${timeoutMs === 0 ? 'now' : 'settle'}`);
      }
    }));
    await expect(runBenchmark({ seeds: [9208, 9209], configs: ['rules_agent'], maxUsd: 0.1, agentFactory, episode: { sellers: 30, minutes: 60, historyDays: 6 }, log: () => {} }))
      .rejects.toMatchObject({ code: 'usd_cap_reached' });
    expect(agentFactory).toHaveBeenCalledTimes(1);                                   // the second seed never started
    expect(enqueued).toBeGreaterThan(1);                                             // there were later reviews to stop
    const stopNow = log.indexOf('stop:now');
    expect(stopNow).toBeGreaterThan(-1);                                             // M2: the refusal stopped the reviewer ...
    expect(stopNow).toBeLessThan(log.indexOf('enqueue:2'));                          // ... before the next review
    expect(log).toContain('stopped:settle');                                         // M1: prevention.stop ran to the end first
  }, 180000);
});
