// Ruling 19 (paid agent path sandboxed), with a STUBBED provider (no real LLM, $0): a fresh grey-review agent in the MarketDojo
// sandbox reads only the episode db through the review context, writes nothing live (a guarded query db stands in for BOTH
// database.js and the database factory), records cost on a private tracker, and every provider attempt is reserved in the
// durable ledger on disk. The shared clients are capped for a paid run and restored afterwards.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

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
vi.mock('../../../shared/common/redis-client.js', () => ({ getRedisClient: () => { throw new Error('live redis touched'); }, isRedisAvailable: () => false }));

const { createBenchmarkReviewer, capSharedClients, waitForAgentIdle } = await import('../benchmark.js');
const { FileUsdCap, readLedger } = await import('../paid-ledger.js');
const { LLMClient, getLLMClient } = await import('../../../agents/core/llm-client.js');
const { getCostTracker, modelPricing } = await import('../../../agents/core/cost-tracker.js');
const { GREY_REVIEW_JUDGE } = await import('../../../services/payments/review.js');
const { BOUNDED_TOOL_NAMES } = await import('../../../services/payments/agent/bounded-tools.js');
const { fakeQueryDb } = await import('../../shared/memory-query-db.js');

const WRITE_OPS = /^(insert|update|upsert|delete|remove|set|save|run|exec|transaction)/i;
const ledger = () => path.join(mkdtempSync(path.join(tmpdir(), 'pay-bench-paid-')), 'paid-ledger.json');

async function episodeDb() {
  const db = fakeQueryDb();
  await db.insert('pay_checkouts', 'checkout_id', 'CHK-BENCHPAIDAAAA', { checkoutId: 'CHK-BENCHPAIDAAAA', eventId: 'PEV-BENCHPAIDAAAA', ts: '2026-12-10T11:40:00.000Z', amount: 180, resaleClass: 'high', cardType: 'credit', networkType: 'residential', channel: 'web', accountCreatedAt: '2026-12-01T00:00:00.000Z', billingHash: 'adr_aaaa', billingCountry: 'US', shippingHash: 'adr_bbbb', shippingCountry: 'US' });
  await db.insert('pay_scores', 'checkout_id', 'CHK-BENCHPAIDAAAA', { checkoutId: 'CHK-BENCHPAIDAAAA', value: 45, band: 'grey', factors: [{ feature: 'device_cards_h24' }] });
  return db;
}
function stubLlm() {
  const c = new LLMClient({ useLlm: false });
  const create = vi.fn(async () => ({ choices: [{ message: { content: '{"action":"BLOCK","confidence":0.8,"reason":"bench_stub"}' } }], usage: { prompt_tokens: 400, completion_tokens: 40 } }));
  Object.assign(c, { enabled: true, provider: 'openai', model: 'gpt-4o-mini', client: { chat: { completions: { create } } } });
  return { client: c, create };
}
const job = () => ({ checkoutId: 'CHK-BENCHPAIDAAAA', runId: 'PCAL-9801', raw: { device_cards_h24: 3, small_device_h1: 4, card_type: 'credit' } });

describe('createBenchmarkReviewer (stubbed provider)', () => {
  it('reviews a grey checkout from the episode db only, writes nothing live, keeps cost private and reserves every attempt in the ledger on disk', async () => {
    const db = await episodeDb();
    const reads = [];
    const getDb = () => new Proxy(db, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { reads.push(a[0]); return t[k](...a); } : t[k]) });
    const { client, create } = stubLlm();
    const file = ledger();
    const cap = new FileUsdCap({ file, runId: 'PBR-SANDBOX', maxUsd: 0.5 });
    const trackedBefore = getCostTracker().getAgentCost('PAYMENT_RISK')?.totalCostUsd ?? 0;
    guard.calls.length = 0;
    const stops = [];
    const reviewer = await createBenchmarkReviewer({ getDb, cap, llmClient: client, onStop: (r) => stops.push(r) });
    const agent = await reviewer.getAgent();
    expect(agent.agentJudge).toBe(GREY_REVIEW_JUDGE);                     // A22: no judge LLM call on a grey review
    expect([...agent.tools.keys()].sort()).toEqual([...BOUNDED_TOOL_NAMES].sort());
    expect(await agent.tools.get('detect_card_testing').handler({})).toEqual({ success: false, error: 'no_review_context' });   // bounded handler, not a fixture
    const settled = await new Promise((resolve) => reviewer.enqueue(job(), resolve));
    await reviewer.stop({ timeoutMs: 5000 });
    reviewer.restoreLlm();

    expect(settled.status).toBe('done');
    expect(create).toHaveBeenCalled();                                     // the agent really used the (stubbed) provider ...
    expect(cap.spentUsd).toBeGreaterThan(0);                               // ... through the cap
    expect(readLedger(file).runs['PBR-SANDBOX'].spentUsd).toBeCloseTo(cap.spentUsd, 9);   // on disk
    expect(readLedger(file).totalUsd).toBeCloseTo(cap.spentUsd, 9);
    expect(reviewer.status()).toMatchObject({ done: 1, capRefused: 0 });
    expect(stops).toEqual([]);
    expect(reads).toEqual(expect.arrayContaining(['pay_checkouts', 'pay_scores']));   // the review context read the EPISODE db
    expect(guard.calls.filter(c => WRITE_OPS.test(c.op))).toEqual([]);     // no agent_costs / memory / decision / checkpoint writes
    expect(guard.calls.filter(c => /^pay_/.test(c.table ?? ''))).toEqual([]);   // no live payments table read
    expect(getCostTracker().getAgentCost('PAYMENT_RISK')?.totalCostUsd ?? 0).toBe(trackedBefore);   // cost stayed private
    expect(client._callOpenAI).toBe(LLMClient.prototype._callOpenAI);      // restored after the episode
  }, 120000);
  it('refuses the no-LLM fallback and an unpriced model (the cap needs real prices)', async () => {
    const cap = new FileUsdCap({ file: ledger(), runId: 'PBR-REFUSE', maxUsd: 0.1 });
    await expect(createBenchmarkReviewer({ getDb: () => null, cap, llmClient: new LLMClient({ useLlm: false }) })).rejects.toMatchObject({ code: 'agent_llm_disabled' });
    const { client } = stubLlm();
    client.model = 'no-such-model-x';
    await expect(createBenchmarkReviewer({ getDb: () => null, cap, llmClient: client })).rejects.toMatchObject({ code: 'agent_llm_unpriced' });
  });
});

describe('I1: a timed-out review cannot escape the cap', () => {
  it('the slow call and every attempt after the timeout stay capped and land in the ledger; the wrappers are refused removal while the agent is busy; positive control: late attempts really happened after the timeout', async () => {
    const db = await episodeDb();
    const { client, create } = stubLlm();
    const fast = create.getMockImplementation();
    let first = true;
    create.mockImplementation(async (...a) => {
      if (first) { first = false; await new Promise(r => setTimeout(r, 400)); }   // the first provider call outlives the review timeout
      return fast(...a);
    });
    const file = ledger();
    const cap = new FileUsdCap({ file, runId: 'PBR-SLOW', maxUsd: 0.5 });
    const reviewer = await createBenchmarkReviewer({ getDb: () => db, cap, llmClient: client, reviewConfig: { timeoutMs: 50 } });
    const settled = await new Promise((resolve) => reviewer.enqueue(job(), resolve));
    expect(settled).toMatchObject({ status: 'skipped', reason: 'timeout' });
    await reviewer.stop({ timeoutMs: 0 });
    const callsAtTimeout = create.mock.calls.length;
    const spentAtTimeout = readLedger(file).runs['PBR-SLOW'].spentUsd;
    expect(reviewer.agentBusy).toBe(true);                                 // the agent call is still running
    expect(reviewer.restoreLlm()).toBe(false);                             // ... so the cap wrappers stay installed
    expect(client._callOpenAI).not.toBe(LLMClient.prototype._callOpenAI);
    expect(await waitForAgentIdle(reviewer, 30000)).toBe(true);
    const calls = create.mock.calls.length;
    expect(calls).toBeGreaterThan(callsAtTimeout);                         // positive control: provider attempts AFTER the timeout
    expect(reviewer.status().capAttempts).toBe(calls);                     // every provider call went through the cap
    const spent = readLedger(file).runs['PBR-SLOW'].spentUsd;
    // At the timeout the ledger held the slow call's worst-case reservation; once everything settled it holds exactly the
    // reported usage of EVERY call, the late ones included (stub usage 400 in / 40 out each).
    expect(spentAtTimeout).toBeGreaterThan(0);
    const p = modelPricing('gpt-4o-mini');
    expect(spent).toBeCloseTo(calls * (400 * p.input + 40 * p.output) / 1e6, 9);
    expect(spent).toBeCloseTo(cap.spentUsd, 9);
    expect(reviewer.restoreLlm()).toBe(true);                              // an injected client is restored once idle
    expect(client._callOpenAI).toBe(LLMClient.prototype._callOpenAI);
  }, 60000);
});

describe('capSharedClients (defence in depth)', () => {
  it('caps the shared LLM client on a private tracker for the run and restores it exactly', async () => {
    const shared = getLLMClient();
    const saved = { enabled: shared.enabled, provider: shared.provider, model: shared.model, client: shared.client };
    const create = vi.fn();
    Object.assign(shared, { enabled: true, provider: 'openai', model: 'gpt-4o-mini', client: { chat: { completions: { create } } } });
    const stops = [];
    try {
      const cap = new FileUsdCap({ file: ledger(), runId: 'PBR-SHARED', maxUsd: 0.000001 });
      const undo = await capSharedClients(cap, (r) => stops.push(r));
      expect(shared._callOpenAI).not.toBe(LLMClient.prototype._callOpenAI);
      expect(shared.promptTracking).toBe(false);
      await expect(shared._callOpenAI('gpt-4o-mini', 0, 'system', 'user', { maxTokens: 100 })).rejects.toThrow(/cap/);
      expect(create).not.toHaveBeenCalled();
      expect(stops).toEqual(['cap']);
      for (const fn of undo.reverse()) fn();
      expect(shared._callOpenAI).toBe(LLMClient.prototype._callOpenAI);
      expect(Object.hasOwn(shared, 'costTracker')).toBe(false);
      expect(Object.hasOwn(shared, 'promptTracking')).toBe(false);
    } finally {
      Object.assign(shared, saved);
    }
  });
});
