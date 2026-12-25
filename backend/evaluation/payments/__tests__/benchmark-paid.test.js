import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createBenchmarkReviewer } from '../benchmark.js';
import { FileUsdCap } from '../paid-ledger.js';

describe('the paid reviewer is capped on every provider attempt (ruling 19)', () => {
  it('an attempt whose worst case does not fit is refused, stops the reviewer and never reaches the provider', async () => {
    const calls = [];
    const fake = { enabled: true, model: 'gpt-4o-mini', client: { maxRetries: 3, timeout: 1 }, async _callOpenAI() { calls.push(1); return { content: '{}', inputTokens: 10, outputTokens: 10 }; }, async complete() { return null; } };
    const cap = new FileUsdCap({ file: path.join(mkdtempSync(path.join(tmpdir(), 'pay-bench-')), 'l.json'), runId: 'PBR-UNIT', maxUsd: 0.000001 });
    const stops = [];
    const reviewer = await createBenchmarkReviewer({ getDb: () => null, cap, llmClient: fake, onStop: (r) => stops.push(r) });
    await expect(fake._callOpenAI('gpt-4o-mini', 0, 'system', 'user', { maxTokens: 100 })).rejects.toThrow(/cap/);
    expect(calls).toEqual([]);
    expect(stops).toEqual(['cap']);
    expect(fake.client.maxRetries).toBe(0);                       // SDK retries off while capped
    await reviewer.stop({ timeoutMs: 0 });
  });
  it('refuses without a cap', async () => {
    await expect(createBenchmarkReviewer({ getDb: () => null, cap: null })).rejects.toMatchObject({ code: 'cap_required' });
  });
});
