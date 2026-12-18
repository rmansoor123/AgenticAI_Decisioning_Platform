// Plan P3 Task 8 (R3, R4, R5): the drafter is one private, capped LLM call; off by default; every cap skips before the
// call and refunds its slots; reserve + late reconcile on the drafter's own cost entry; a timeout settles once and a late
// result is never settled; the prompt carries facts only.
import { describe, it, expect, vi } from 'vitest';
import { RepresentmentDrafter, DRAFTER_DEFAULTS, createRepresentmentDrafter } from '../disputes/drafter.js';
import { createDraftClient, DraftCapReached } from '../disputes/drafter-client.js';
import { buildDraftPrompt, parseDraftOutput } from '../disputes/drafter-prompt.js';
import { FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';

const facts = FACT_KINDS.map((kind, i) => ({ id: `F${i + 1}`, kind, field: `x.${kind}`, value: kind === 'amount' ? 49.99 : kind === 'three_ds' ? 'challenge_passed' : kind === 'delivery' ? 'unavailable' : 1, available: kind !== 'delivery' }));
const GOOD = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }, { text: '3-D Secure result: challenge passed.', cites: ['F1'] }] }] };
const BAD = { sections: [{ heading: 'Delivery', claims: [{ text: 'The parcel was delivered with tracking.', cites: ['F12'] }] }] };
const job = (over = {}) => ({ disputeId: 'PDS-a', runId: 'PSIM-T', prompt: buildDraftPrompt({ category: 'fraud', facts }), facts, ...over });
const okBudget = () => ({ canSpend: vi.fn(async () => true), record: vi.fn(async () => {}) });
const client = (content, cap = { refused: 0, spentUsd: 0.0012 }) => () => ({ llm: { enabled: true, complete: vi.fn(async () => (content === null ? null : { content })) }, cap });
function drafter(over = {}) {
  return new RepresentmentDrafter({ createClient: client(JSON.stringify(GOOD)), budget: okBudget(), limiter: { tryAcquire: () => true }, costProbe: null, enabled: true, config: { ...DRAFTER_DEFAULTS, lateReconcileMs: 0 }, log: () => {}, ...over });
}
const run = (d, j = job()) => new Promise((resolve) => {
  const seen = { started: [], settled: [] };
  d.enqueue(j, { onStart: async (id) => { seen.started.push(id); return true; }, onSettled: (r) => { seen.settled.push(r); resolve(seen); } });
});

describe('caps and skips (no call, slots refunded)', () => {
  it('is off unless enabled; a disabled drafter never starts', async () => {
    const d = drafter({ enabled: false });
    const seen = await run(d);
    expect(seen.started).toEqual([]);
    expect(seen.settled).toEqual([{ status: 'skipped', reason: 'disabled_by_env' }]);
    expect(createRepresentmentDrafter({ env: {} }).status().enabled).toBe(false);
    expect(createRepresentmentDrafter({ env: { PAYMENTS_DISPUTE_DRAFTER: 'TRUE' } }).status().enabled).toBe(false);
    expect(createRepresentmentDrafter({ env: { PAYMENTS_DISPUTE_DRAFTER: 'true' }, redisProvider: () => null }).status()).toMatchObject({ enabled: true, caps: { maxPerRun: 5, maxPerHour: 10, dailyBudgetUsd: 0.25, reserveUsd: 0.01, perDraftCapUsd: 0.02, maxAttempts: 2 } });
  });
  it('per-run and hourly caps', async () => {
    const d = drafter({ config: { ...DRAFTER_DEFAULTS, lateReconcileMs: 0, maxPerRun: 1, maxPerHour: 2 } });
    expect((await run(d)).settled[0].status).toBe('passed');
    expect((await run(d)).settled[0]).toEqual({ status: 'skipped', reason: 'run_cap' });
    expect((await run(d, job({ runId: 'PSIM-U' }))).settled[0].status).toBe('passed');
    expect((await run(d, job({ runId: 'PSIM-V' }))).settled[0]).toEqual({ status: 'skipped', reason: 'hourly_cap' });
  });
  it('budget exhausted and rate limited skip before the call and refund the slots; onStart refusing means not needed', async () => {
    const budget = { canSpend: vi.fn(async () => false), record: vi.fn() };
    const d = drafter({ budget });
    expect((await run(d)).settled[0]).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    expect(d.status().hourlyUsed).toBe(0);
    expect(budget.record).not.toHaveBeenCalled();
    const r = drafter({ limiter: { tryAcquire: () => false } });
    expect((await run(r)).settled[0]).toEqual({ status: 'skipped', reason: 'rate_limited' });
    const n = drafter();
    const settled = await new Promise((res) => n.enqueue(job(), { onStart: async () => false, onSettled: res }));
    expect(settled).toEqual({ status: 'skipped', reason: 'not_needed' });
    expect(n.status().runsTracked).toBe(0);
  });
});

describe('a draft', () => {
  it('passing the check settles passed with the sanitized output; the reserve is charged; the attempt id is the one onStart saw', async () => {
    const budget = okBudget();
    const d = drafter({ budget });
    const seen = await run(d);
    expect(seen.settled[0]).toMatchObject({ status: 'passed', codes: [], attemptId: seen.started[0], costUsd: 0.0012 });
    expect(seen.settled[0].output.sections[0].claims).toHaveLength(2);
    expect(budget.record).toHaveBeenCalledWith(0.01);
  });
  it('failing the check is still stored: rejected with its codes and the output', async () => {
    const seen = await run(drafter({ createClient: client(JSON.stringify(BAD)) }));
    expect(seen.settled[0]).toMatchObject({ status: 'rejected', reason: 'checks_failed', codes: ['unsupported_delivery_claim'] });
    expect(seen.settled[0].output.sections[0].claims[0].text).toMatch(/parcel/);
  });
  it('invalid JSON is rejected (invalid_json); a failed call is failed; a cap refusal is cap_reached', async () => {
    expect((await run(drafter({ createClient: client('not json') }))).settled[0]).toMatchObject({ status: 'rejected', codes: ['invalid_json'], output: null });
    expect((await run(drafter({ createClient: client(null) }))).settled[0]).toMatchObject({ status: 'failed', reason: 'llm_failed' });
    expect((await run(drafter({ createClient: client(null, { refused: 1, spentUsd: 0 }) }))).settled[0]).toMatchObject({ status: 'failed', reason: 'cap_reached' });
  });
  it('late reconcile charges the drafter cost entry delta above the reserve', async () => {
    let cost = 1;
    const budget = okBudget();
    const d = drafter({ budget, costProbe: async () => cost, createClient: () => ({ llm: { enabled: true, complete: async () => { cost = 1.05; return { content: JSON.stringify(GOOD) }; } }, cap: { refused: 0, spentUsd: 0.05 } }) });
    await run(d);
    await vi.waitFor(() => expect(d.status().chargedUsd).toBe(0.05));
    expect(budget.record.mock.calls.map(c => c[0])).toEqual([0.01, 0.04]);
  });
});

describe('timeouts never land late (R5)', () => {
  it('a timeout settles once; the late result is not settled again; the next draft waits for the old call', async () => {
    let release;
    const slow = new Promise((r) => { release = r; });
    const calls = [];
    const d = drafter({ config: { ...DRAFTER_DEFAULTS, lateReconcileMs: 0, timeoutMs: 20 }, createClient: () => ({ llm: { enabled: true, complete: async () => { calls.push('call'); await slow; return { content: JSON.stringify(GOOD) }; } }, cap: { refused: 0, spentUsd: 0 } }) });
    const settled = [];
    const first = new Promise((res) => d.enqueue(job(), { onStart: async () => true, onSettled: (r) => { settled.push(r); res(); } }));
    await first;
    expect(settled).toEqual([expect.objectContaining({ status: 'timeout' })]);
    const second = new Promise((res) => d.enqueue(job({ disputeId: 'PDS-b' }), { onStart: async () => true, onSettled: (r) => { settled.push(r); res(); } }));
    await new Promise(r => setTimeout(r, 30));
    expect(calls).toHaveLength(1);   // concurrency 1: the second draft has not started
    release();
    await second;
    expect(settled.filter(r => r.attemptId === settled[0].attemptId)).toHaveLength(1);
    expect(d.status().timeouts).toBe(1);
  });
});

describe('the private, capped client', () => {
  class FakeLLM {
    constructor({ agentId }) { this.agentId = agentId; this.enabled = true; this.client = { maxRetries: 2, timeout: 600000 }; this.calls = 0; }
    async _callOpenAI() { this.calls++; return { content: '{}', inputTokens: 100, outputTokens: 50 }; }
  }
  it('switches retries and prompt tracking off and caps every attempt (worst case, then actual)', async () => {
    const { llm, cap } = createDraftClient({ agentId: 'PAYMENTS_DRAFTER', capUsd: 0.02, maxAttempts: 2, LLMClientClass: FakeLLM });
    expect(llm.agentId).toBe('PAYMENTS_DRAFTER');
    expect(llm.client.maxRetries).toBe(0);
    expect(llm.promptTracking).toBe(false);
    expect(llm.logErrorDetail).toBe(false);
    await llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 });
    expect(cap.spentUsd).toBeCloseTo((100 * 0.15 + 50 * 0.6) / 1e6, 10);
    await llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 });
    await expect(llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 })).rejects.toBeInstanceOf(DraftCapReached);
    expect(cap).toMatchObject({ attempts: 2, refused: 1 });
    const tiny = createDraftClient({ agentId: 'PAYMENTS_DRAFTER', capUsd: 1e-7, maxAttempts: 2, LLMClientClass: FakeLLM });
    await expect(tiny.llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 })).rejects.toMatchObject({ code: 'cap_reached' });
    await expect(tiny.llm._callOpenAI('no-such-model', 0.2, 's', 'u', {})).rejects.toMatchObject({ code: 'pricing_unknown' });
    expect(new DraftCapReached('cap_reached').status).toBeUndefined();
  });
});

describe('the prompt', () => {
  it('carries the facts and the template only (no reason code, network, id or identity value)', () => {
    const p = buildDraftPrompt({ category: 'fraud', facts });
    expect(p.system).toMatch(/cite/i);
    expect(p.user).toMatch(/"F1"/);
    expect(JSON.parse(p.user)).toMatchObject({ reasonCategory: 'fraud', facts: expect.any(Array), sections: expect.any(Array) });
    expect(`${p.system}\n${p.user}`).not.toMatch(/CHK-|PDS-|PSIM-|BYR-|SLR-|ctok_|cfp_|adr_|dvk_|ipk_|10\.4|visa/);
    expect(findPanLike(p)).toBeNull();
  });
  it('parses JSON with or without a code fence', () => {
    expect(parseDraftOutput('```json\n{"sections":[]}\n```')).toEqual({ ok: true, packet: { sections: [] } });
    expect(parseDraftOutput('{"sections":[]}')).toEqual({ ok: true, packet: { sections: [] } });
    expect(parseDraftOutput('Sure! Here it is')).toEqual({ ok: false, code: 'invalid_json' });
  });
});

// Task 8 additions: a compliant draft must be possible under Task 7's stricter check (value phrases, topic words), and a
// disabled private client is skipped before any reserve.
import { EVIDENCE_PHRASES } from '../disputes/evidence-config.js';
import { checkPacket } from '../../../agents/core/payment-risk/representment.js';

describe('the prompt states the check rules', () => {
  it('lists every value phrase of the committed table and every topic word family with its fact kind', () => {
    const { system } = buildDraftPrompt({ category: 'fraud', facts });
    const phrases = Object.values(EVIDENCE_PHRASES).flatMap(t => Object.values(t).flat());
    expect(phrases.length).toBeGreaterThan(10);
    for (const p of phrases) expect(system).toContain(`"${p}"`);
    for (const kind of ['three_ds', 'cvv_result', 'avs_country', 'delivery', 'refund_processed', 'liability_shift', 'device_continuity', 'shipping_continuity', 'prior_undisputed']) expect(system).toMatch(new RegExp(`: [a-z_, ]*${kind}`));
    expect(system).toMatch(/chargeback/);
    expect(system).toMatch(/YYYY-MM-DD/);
  });
  it('a draft written with any listed phrase of the cited value passes the check; another value\'s phrase is contradicts_fact', () => {
    for (const p of EVIDENCE_PHRASES.three_ds.challenge_passed) {
      expect(checkPacket({ sections: [{ heading: 'Card checks', claims: [{ text: `3-D Secure result: ${p}.`, cites: ['F1'] }] }] }, facts, { phrases: EVIDENCE_PHRASES }).ok).toBe(true);
    }
    const bad = checkPacket({ sections: [{ heading: 'Card checks', claims: [{ text: '3-D Secure result: challenge failed.', cites: ['F1'] }] }] }, facts, { phrases: EVIDENCE_PHRASES });
    expect(bad.codes).toContain('contradicts_fact');
  });
});

describe('a disabled private client', () => {
  it('settles skipped llm_disabled with the attempt id, charges no reserve and refunds the slots', async () => {
    const budget = okBudget();
    const d = drafter({ budget, createClient: () => ({ llm: { enabled: false, complete: vi.fn() }, cap: { refused: 0, spentUsd: 0 } }) });
    const seen = await run(d);
    expect(seen.settled).toEqual([{ status: 'skipped', reason: 'llm_disabled', attemptId: seen.started[0] }]);
    expect(seen.started[0]).toMatch(/^PDA-[a-p]{16}$/);
    expect(budget.record).not.toHaveBeenCalled();
    expect(d.status()).toMatchObject({ hourlyUsed: 0, runsTracked: 0, reservedUsd: 0 });
  });
});
