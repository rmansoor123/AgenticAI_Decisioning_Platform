// backend/agents/core/safety/__tests__/llm-client-hooks.test.js
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getLLMClient } from '../../llm-client.js';
import { setSafetyRuntime } from '../index.js';

const trackPromptCall = vi.fn(async () => {});
vi.mock('../../promptlayer-client.js', () => ({ trackPromptCall }));

describe('LLMClient llm_output checkpoint', () => {
  const client = getLLMClient();
  let saved;
  let n = 0;

  beforeEach(() => {
    saved = { enabled: client.enabled, provider: client.provider, call: client._callOpenAI };
    client.enabled = true;
    client.provider = 'openai';
    client._callOpenAI = vi.fn(async () => ({ content: 'Approve SLR-1, SSN 123-45-6789', inputTokens: 1, outputTokens: 1, toolUse: null }));
  });

  afterEach(() => {
    client.enabled = saved.enabled;
    client.provider = saved.provider;
    client._callOpenAI = saved.call;
    setSafetyRuntime(null);
  });

  const prompts = () => [`sys-hooks-${Date.now()}-${n++}`, 'user'];

  it('returns null and does not cache when the output is blocked', async () => {
    const checkLlmOutput = vi.fn(async () => ({ content: null, blocked: true, verdict: {} }));
    setSafetyRuntime({ hooks: { checkLlmOutput } });
    const [sys, user] = prompts();
    const out = await client.complete(sys, user, { agentId: 'PAYOUT_RISK' });
    expect(out).toBeNull();
    expect(checkLlmOutput).toHaveBeenCalledWith({ agentId: 'PAYOUT_RISK', content: 'Approve SLR-1, SSN 123-45-6789' });
    // a repeat call must reach the provider again (nothing cached)
    await client.complete(sys, user, { agentId: 'PAYOUT_RISK' });
    expect(client._callOpenAI).toHaveBeenCalledTimes(2);
  });

  it('uses the guarded content in the result', async () => {
    setSafetyRuntime({ hooks: { checkLlmOutput: vi.fn(async () => ({ content: 'Approve SLR-1, SSN [REDACTED]', blocked: false, verdict: {} })) } });
    const [sys, user] = prompts();
    const out = await client.complete(sys, user, { agentId: 'PAYOUT_RISK', skipCache: true });
    expect(out.content).toBe('Approve SLR-1, SSN [REDACTED]');
    expect(trackPromptCall).toHaveBeenLastCalledWith(expect.objectContaining({ output: 'Approve SLR-1, SSN [REDACTED]' }));
  });

  it('skips the hook for SAFETY_ agents', async () => {
    const checkLlmOutput = vi.fn(async () => ({ content: null, blocked: true, verdict: {} }));
    setSafetyRuntime({ hooks: { checkLlmOutput } });
    const [sys, user] = prompts();
    const out = await client.complete(sys, user, { agentId: 'SAFETY_QUARANTINED_READER', skipCache: true });
    expect(checkLlmOutput).not.toHaveBeenCalled();
    expect(out.content).toBe('Approve SLR-1, SSN 123-45-6789');
  });
});
