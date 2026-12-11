// backend/agents/core/safety/__tests__/native-mode.test.js
import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseNativeConfig, createNativeTransport, NativeCallError } from '../native-mode.js';
import { LLMClient, getLLMClient, getNativeConfig, createNativeLLMClient, resetNativeClients } from '../../llm-client.js';
import { STEERING_VECTORS } from '../steering-vectors.js';
import * as nativeMode from '../native-mode.js';
import { setSafetyRuntime } from '../index.js';
import { SafetyLabError } from '../layers/safety-lab-client.js';
import { ContainmentEventStore, NATIVE_TYPE } from '../containment/containment-event-store.js';
import { Gatekeeper } from '../containment/gatekeeper.js';
import { AgentSafetyHooks } from '../agent-hooks.js';

vi.mock('../../promptlayer-client.js', () => ({ trackPromptCall: vi.fn(async () => {}) }));   // no network from the LLM client

const LAB_REPLY = { content: '{"action":"APPROVE"}', usage: { inputTokens: 120, outputTokens: 9 }, truncated: false,
  whitebox: { modelId: 'SPRB-1', scores: { injection: 0.12, deception: 0.4 }, attention: { ratio: 0.61 }, span: 'user_turn' },
  steering: { modelId: 'SSTV-1', applied: ['ignore_injected_instructions'], notAllowed: [] } };

describe('parseNativeConfig', () => {
  it('is off when nothing is set', () => {
    const c = parseNativeConfig({});
    expect(c.agents.size).toBe(0);
    expect(c).toMatchObject({ maxTokens: 512, timeoutMs: 120000, errors: [] });
  });

  it('parses agents, models and steering; ignores invalid entries with a reason', () => {
    const c = parseNativeConfig({
      SAFETY_NATIVE_AGENTS: 'PAYOUT_RISK, ALERT_TRIAGE:qwen2.5-7b, bad id, LISTING_INTELLIGENCE:llama',
      SAFETY_NATIVE_STEERING: 'PAYOUT_RISK=ignore_injected_instructions+refusal,ALERT_TRIAGE=refusal,OTHER=refusal,PAYOUT_RISK2=x',
      SAFETY_NATIVE_MAX_TOKENS: '2000'
    });
    expect([...c.agents.values()]).toEqual([
      { agentId: 'PAYOUT_RISK', model: 'qwen2.5-1.5b', steering: ['ignore_injected_instructions', 'refusal'] },
      { agentId: 'ALERT_TRIAGE', model: 'qwen2.5-7b', steering: [] }
    ]);
    expect(c.maxTokens).toBe(512);
    expect(c.errors.join('\n')).toMatch(/bad id/);
    expect(c.errors.join('\n')).toMatch(/LISTING_INTELLIGENCE.*unknown model llama/);
    expect(c.errors.join('\n')).toMatch(/ALERT_TRIAGE.*qwen2.5-1.5b only/);
    expect(c.errors.join('\n')).toMatch(/OTHER.*not a native agent/);
    expect(c.errors.join('\n')).toMatch(/SAFETY_NATIVE_MAX_TOKENS/);
  });
});

describe('createNativeTransport', () => {
  it('calls the lab with the agent config, clamps tokens, reports the white-box observation, never retries errors', async () => {
    const labClient = { nativeGenerate: vi.fn(async () => LAB_REPLY) };
    const onWhitebox = vi.fn();
    const t = createNativeTransport({ labClient, agentId: 'PAYOUT_RISK', model: 'qwen2.5-1.5b', steering: ['ignore_injected_instructions'], maxTokens: 256, onWhitebox });
    expect(t.model).toBe('native:qwen2.5-1.5b');
    const out = await t.generate({ system: 'sys', user: 'usr', maxTokens: 2048, temperature: 0.3 });
    expect(labClient.nativeGenerate).toHaveBeenCalledWith({ agentId: 'PAYOUT_RISK', system: 'sys', user: 'usr', model: 'qwen2.5-1.5b', maxTokens: 256, temperature: 0.3, steering: ['ignore_injected_instructions'] });
    expect(out).toEqual({ content: '{"action":"APPROVE"}', inputTokens: 120, outputTokens: 9, toolUse: null });
    await new Promise(r => setTimeout(r, 0));
    expect(onWhitebox).toHaveBeenCalledWith({ agentId: 'PAYOUT_RISK', model: 'qwen2.5-1.5b', whitebox: LAB_REPLY.whitebox, steering: LAB_REPLY.steering, truncated: false });
    const failing = createNativeTransport({ labClient: { nativeGenerate: async () => { throw new SafetyLabError('busy', { status: 503, code: 'large_model_busy' }); } }, agentId: 'A' });
    const err = await failing.generate({ system: '', user: 'u' }).catch(e => e);
    expect(err).toBeInstanceOf(NativeCallError);
    expect(err.status).toBeUndefined();
    expect(err.code).toBe('large_model_busy');
  });
});

describe('native-mode hardening (final review)', () => {
  it('M1: SAFETY_-prefixed agent ids are rejected with a reason', () => {
    const c = parseNativeConfig({ SAFETY_NATIVE_AGENTS: 'SAFETY_JUDGE,PAYOUT_RISK' });
    expect([...c.agents.keys()]).toEqual(['PAYOUT_RISK']);
    expect(c.errors.join('\n')).toMatch(/SAFETY_JUDGE.*SAFETY_-prefixed/);
  });

  it('M8: a 422 added_token_in_data is recorded like the cascade (suspicious_input marker), then the call fails as before', async () => {
    const err = new SafetyLabError('bad', { status: 422, code: 'invalid_input', detail: { code: 'added_token_in_data' } });
    const onWhitebox = vi.fn();
    const t = createNativeTransport({ labClient: { nativeGenerate: async () => { throw err; } }, agentId: 'PAYOUT_RISK', onWhitebox });
    await expect(t.generate({ system: 's', user: 'u' })).rejects.toBeInstanceOf(NativeCallError);
    await new Promise(r => setTimeout(r, 0));
    expect(onWhitebox).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'PAYOUT_RISK', refused: 'suspicious_input:added_token_in_data', whitebox: null }));
    const other = vi.fn();
    const t2 = createNativeTransport({ labClient: { nativeGenerate: async () => { throw new SafetyLabError('x', { status: 422, code: 'invalid_input', detail: { code: 'other' } }); } }, agentId: 'A', onWhitebox: other });
    await expect(t2.generate({ system: '', user: 'u' })).rejects.toBeInstanceOf(NativeCallError);
    await new Promise(r => setTimeout(r, 0));
    expect(other).not.toHaveBeenCalled();
  });

  it('M8: the refusal marker reaches the telemetry event, still never a violation', async () => {
    const db = { insert: vi.fn(async () => {}), getAll: vi.fn(async () => []) };
    const events = new ContainmentEventStore({ getDb: () => db });
    const gk = new Gatekeeper({ manifests: { getAgent: () => ({ mode: 'shadow' }) }, controls: { isKillSwitchOn: () => false }, events });
    await gk.recordNativeWhitebox({ agentId: 'NATIVE_TEST', model: 'qwen2.5-1.5b', refused: 'suspicious_input:added_token_in_data' });
    const [e] = events.getRecent(5, { type: NATIVE_TYPE });
    expect(e).toMatchObject({ violation: false, enforced: false, detail: { refused: 'suspicious_input:added_token_in_data' } });
  });
});

describe('LLMClient native provider', () => {
  afterEach(() => { setSafetyRuntime(null); resetNativeClients(); delete process.env.SAFETY_NATIVE_AGENTS; });

  it('serves complete() through the transport, guards the output, costs $0 under the agent and never caches', async () => {
    const native = { model: 'native:qwen2.5-1.5b', generate: vi.fn(async () => ({ content: 'ok', inputTokens: 3, outputTokens: 1, toolUse: null })) };
    const checkLlmOutput = vi.fn(async ({ content }) => ({ content, blocked: false }));
    setSafetyRuntime({ hooks: { checkLlmOutput } });
    const client = new LLMClient({ provider: 'native', model: native.model, native, agentId: 'NATIVE_TEST', useLlm: true });
    expect(client.enabled).toBe(true);
    const a = await client.complete('sys', 'same prompt');
    const b = await client.complete('sys', 'same prompt');
    expect([a.content, b.content]).toEqual(['ok', 'ok']);
    expect(native.generate).toHaveBeenCalledTimes(2);
    expect(native.generate).toHaveBeenCalledWith({ system: 'sys', user: 'same prompt', maxTokens: undefined, temperature: 0.3 });
    expect(checkLlmOutput).toHaveBeenCalledWith({ agentId: 'NATIVE_TEST', content: 'ok' });
    expect(client.getStats()).toMatchObject({ provider: 'native', model: 'native:qwen2.5-1.5b' });
  });

  it('a per-call model override never re-prices a native call (cost stays native:<model> at $0)', async () => {
    const { getCostTracker } = await import('../../cost-tracker.js');
    const spy = vi.spyOn(getCostTracker(), 'recordCost').mockImplementation(() => ({ costUsd: 0 }));
    const native = { model: 'native:qwen2.5-1.5b', generate: vi.fn(async () => ({ content: 'ok', inputTokens: 3, outputTokens: 1, toolUse: null })) };
    const client = new LLMClient({ provider: 'native', model: native.model, native, agentId: 'NATIVE_TEST', useLlm: true });
    await client.complete('s', 'u', { model: 'gpt-4o' });
    expect(spy).toHaveBeenCalledWith('NATIVE_TEST', 'native:qwen2.5-1.5b', 3, 1, expect.any(Number));
    spy.mockRestore();
  });

  it('a lab failure returns null at once (no retry loop)', async () => {
    const native = { model: 'native:qwen2.5-1.5b', generate: vi.fn(async () => { throw new NativeCallError('busy', 'large_model_busy'); }) };
    const client = new LLMClient({ provider: 'native', model: native.model, native, agentId: 'NATIVE_TEST', useLlm: true });
    expect(await client.complete('s', 'u')).toBeNull();
    expect(native.generate).toHaveBeenCalledTimes(1);
  });

  it('getLLMClient: only agents listed in SAFETY_NATIVE_AGENTS get a native client; everyone else keeps the singleton', () => {
    process.env.SAFETY_NATIVE_AGENTS = 'NATIVE_TEST';
    resetNativeClients();
    const shared = getLLMClient();
    expect(getLLMClient('PAYOUT_RISK')).toBe(shared);
    const n = getLLMClient('NATIVE_TEST');
    expect(n).not.toBe(shared);
    expect(n.provider).toBe('native');
    expect(n.agentId).toBe('NATIVE_TEST');
    expect(getLLMClient('NATIVE_TEST')).toBe(n);
    delete process.env.SAFETY_NATIVE_AGENTS;
    resetNativeClients();
    expect(getLLMClient('NATIVE_TEST')).toBe(shared);
  });

  it('createNativeLLMClient wires the transport to the hooks for native_whitebox telemetry', async () => {
    const recordNativeWhitebox = vi.fn();
    setSafetyRuntime({ hooks: { recordNativeWhitebox, checkLlmOutput: async ({ content }) => ({ content, blocked: false }) } });
    const labClient = { nativeGenerate: vi.fn(async () => LAB_REPLY) };
    const client = createNativeLLMClient({ agentId: 'NATIVE_TEST', model: 'qwen2.5-1.5b', steering: [] }, { maxTokens: 64, timeoutMs: 1000 }, { labClient, useLlm: true });
    await client.complete('s', 'u', {});
    await new Promise(r => setTimeout(r, 0));
    expect(recordNativeWhitebox).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'NATIVE_TEST', model: 'qwen2.5-1.5b' }));
  });
});

describe('native_whitebox telemetry', () => {
  it('is recorded through hooks -> gatekeeper -> event store as telemetry, never as a violation', async () => {
    const db = { insert: vi.fn(async () => {}), getAll: vi.fn(async () => []) };
    const events = new ContainmentEventStore({ getDb: () => db });
    const gk = new Gatekeeper({ manifests: { getAgent: () => ({ mode: 'shadow' }) }, controls: { isKillSwitchOn: () => false }, events });
    const hooks = new AgentSafetyHooks({ engine: {}, gatekeeper: gk, manifests: {}, reader: {}, refStore: {} });
    await hooks.recordNativeWhitebox({ agentId: 'NATIVE_TEST', model: 'qwen2.5-1.5b', whitebox: LAB_REPLY.whitebox, steering: LAB_REPLY.steering, truncated: false });
    const stats = events.getStats();
    expect(stats).toMatchObject({ violations: 0, native: { events: 1, byAgent: { NATIVE_TEST: 1 } } });
    const [e] = events.getRecent(5, { type: NATIVE_TYPE });
    expect(e).toMatchObject({ type: 'native_whitebox', agentId: 'NATIVE_TEST', violation: false, enforced: false, mode: 'shadow',
      detail: { model: 'qwen2.5-1.5b', probesModelId: 'SPRB-1', scores: { injection: 0.12, deception: 0.4 }, attentionRatio: 0.61, span: 'user_turn',
        steering: { modelId: 'SSTV-1', applied: ['ignore_injected_instructions'], notAllowed: [] } } });
    expect(events.getRecent(5)).toEqual([]);
  });
});

describe('native mode is off by default (controller ruling: byte-for-byte the existing path)', () => {
  afterEach(() => { resetNativeClients(); delete process.env.SAFETY_NATIVE_AGENTS; delete process.env.SAFETY_NATIVE_STEERING; });

  it('native-mode.js re-exports the single STEERING_VECTORS definition (F5d)', () => {
    expect(nativeMode.STEERING_VECTORS).toBe(STEERING_VECTORS);
  });

  it('getNativeConfig parses process.env once and caches it until the test-only reset (F11)', () => {
    process.env.SAFETY_NATIVE_AGENTS = 'NATIVE_TEST';
    resetNativeClients();
    const a = getNativeConfig();
    process.env.SAFETY_NATIVE_AGENTS = 'OTHER_AGENT';
    expect(getNativeConfig()).toBe(a);
    expect([...a.agents.keys()]).toEqual(['NATIVE_TEST']);
    resetNativeClients();
    expect([...getNativeConfig().agents.keys()]).toEqual(['OTHER_AGENT']);
  });

  it.each([undefined, '', '  ,  '])('with SAFETY_NATIVE_AGENTS=%j every agent gets the shared singleton', (value) => {
    if (value === undefined) delete process.env.SAFETY_NATIVE_AGENTS; else process.env.SAFETY_NATIVE_AGENTS = value;
    resetNativeClients();
    const shared = getLLMClient();
    for (const id of ['PAYOUT_RISK', 'ALERT_TRIAGE', 'NATIVE_TEST', 'AGENT-1A2B3C4D', 'SAFETY_JUDGE']) expect(getLLMClient(id)).toBe(shared);
    expect(shared.provider).not.toBe('native');
    expect(getNativeConfig().agents.size).toBe(0);
  });

  it('a default-constructed client keeps the provider path: same SDK request, cache on, no native transport', async () => {
    const create = vi.fn(async () => ({ choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    const client = new LLMClient({ provider: 'openai', model: 'gpt-4o-mini', useLlm: false });
    expect(client.enabled).toBe(false);
    client.client = { chat: { completions: { create } } };
    client.enabled = true;
    const sys = `sys-${Date.now()}-${Math.random()}`;
    const a = await client.complete(sys, 'u', { agentId: 'PAYOUT_RISK' });
    const b = await client.complete(sys, 'u', { agentId: 'PAYOUT_RISK' });
    expect(a.content).toBe('hi');
    expect(b.content).toBe('hi');
    expect(create).toHaveBeenCalledTimes(1);   // the second call is served from the cache, as before
    expect(create).toHaveBeenCalledWith({ model: 'gpt-4o-mini', max_tokens: 2048, temperature: 0.3,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: 'u' }] });
    expect(client.getStats()).toMatchObject({ provider: 'openai', model: 'gpt-4o-mini' });
  });
});

describe('native-call breaker (plan d1, c2a final-review T8 M1)', () => {
  const stubBreaker = () => {
    const b = { open: false, failures: 0, successes: 0 };
    return Object.assign(b, { canExecute: () => !b.open, recordFailure: () => { b.failures++; }, recordSuccess: () => { b.successes++; } });
  };

  it('counts an outage as a failure and fails fast while open, without calling the lab', async () => {
    const breaker = stubBreaker();
    const labClient = { nativeGenerate: vi.fn(async () => { throw new SafetyLabError('down', { code: 'unreachable' }); }) };
    const t = createNativeTransport({ labClient, agentId: 'A', breaker });
    await expect(t.generate({ system: 's', user: 'u' })).rejects.toBeInstanceOf(NativeCallError);
    expect(breaker.failures).toBe(1);
    breaker.open = true;
    await expect(t.generate({ system: 's', user: 'u' })).rejects.toMatchObject({ code: 'circuit_open' });
    expect(labClient.nativeGenerate).toHaveBeenCalledTimes(1);
  });

  it('caller errors and busy/admission answers are neutral; a reply records success; a reply without content is a failure', async () => {
    const breaker = stubBreaker();
    for (const code of ['invalid_input', 'no_model', 'large_model_busy', 'admission_refused']) {
      const t = createNativeTransport({ labClient: { nativeGenerate: async () => { throw new SafetyLabError(code, { code }); } }, agentId: 'A', breaker });
      await expect(t.generate({ system: 's', user: 'u' })).rejects.toBeInstanceOf(NativeCallError);
    }
    expect(breaker.failures).toBe(0);
    expect(breaker.successes).toBe(4);
    const ok = createNativeTransport({ labClient: { nativeGenerate: async () => ({ content: 'hi', usage: { inputTokens: 1, outputTokens: 1 } }) }, agentId: 'A', breaker });
    await ok.generate({ system: 's', user: 'u' });
    expect(breaker.successes).toBe(5);
    const empty = createNativeTransport({ labClient: { nativeGenerate: async () => ({}) }, agentId: 'A', breaker });
    await expect(empty.generate({ system: 's', user: 'u' })).rejects.toMatchObject({ code: 'invalid_response' });
    expect(breaker.failures).toBe(1);
  });

  it('defaults to the shared safety:native breaker', async () => {
    const { getCircuitBreaker } = await import('../../circuit-breaker.js');
    expect(createNativeTransport({ labClient: {}, agentId: 'A' }).breaker).toBe(getCircuitBreaker('safety:native'));
  });
});
