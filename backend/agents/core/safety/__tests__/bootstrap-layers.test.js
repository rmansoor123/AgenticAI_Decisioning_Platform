import { describe, it, expect, vi } from 'vitest';
import { buildLayers } from '../bootstrap.js';

const okVector = { health: async () => ({ status: 'ok' }) };
const downVector = { health: async () => { throw new Error('ECONNREFUSED'); } };
const budget = { canSpend: async () => true, record: async () => {} };
const costTracker = { recordCost: () => ({ costUsd: 0 }) };
const makeOpenAI = vi.fn((opts) => ({ opts }));
const moderation = () => ({ name: 'moderation', expensive: false, supports: () => true, evaluate: async () => ({}) });

describe('buildLayers', () => {
  it('installs every layer in cascade order when everything is available', async () => {
    const { layers, layerStatus } = await buildLayers({
      env: { OPENAI_API_KEY: 'sk-test', SAFETY_LLAMA_GUARD_MODEL: 'llama-guard3:8b', OLLAMA_BASE_URL: 'http://localhost:11434/v1' },
      vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: moderation
    });
    expect(layers.map(l => l.name)).toEqual(['rules', 'moderation', 'similarity', 'llama_guard', 'llm_judge', 'grounding']);
    expect(layerStatus.every(s => s.installed)).toBe(true);
    expect(makeOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'http://localhost:11434/v1' }));
  });

  it('skips Llama Guard with a pull hint when the model is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers, layerStatus } = await buildLayers({
      env: { OPENAI_API_KEY: 'sk-test' }, vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => false, moderationFactory: moderation
    });
    expect(layers.map(l => l.name)).not.toContain('llama_guard');
    expect(layerStatus.find(s => s.name === 'llama_guard')).toMatchObject({ installed: false });
    expect(layerStatus.find(s => s.name === 'llama_guard').reason).toContain('ollama pull llama-guard3:8b');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps similarity installed behind its breaker when the vector service is down at startup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers, layerStatus } = await buildLayers({
      env: { OPENAI_API_KEY: 'sk-test' }, vectorClient: downVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: moderation
    });
    expect(layers.map(l => l.name)).toContain('similarity');
    expect(layerStatus.find(s => s.name === 'similarity').reason).toContain('unreachable');
    warn.mockRestore();
  });

  it('skips the judge and grounding without an OpenAI key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers } = await buildLayers({
      env: {}, vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: () => null
    });
    expect(layers.map(l => l.name)).toEqual(['rules', 'similarity', 'llama_guard']);
    warn.mockRestore();
  });
});
