// seller plan S1 Task 3: what the present decision reads of the free tools is byte for byte what it was before the honest checks,
// but for the pattern named by the identity check, which has other rules since 8b9270e;
// what is new stands beside `data`, not in it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { TOOL_CASES, LISTED, START } from './helpers/tool-cases.js';

vi.mock('fs', async (original) => {
  const fs = await original();
  const isCache = (f) => String(f).endsWith('ofac-sdn-cache.json');
  const list = JSON.stringify({ downloadedAt: '2026-12-25T11:00:00.000Z', entryCount: 2, entries: (await import('./helpers/tool-cases.js')).LISTED });
  return { ...fs, existsSync: (f) => isCache(f) || fs.existsSync(f), readFileSync: (f, ...a) => (isCache(f) ? list : fs.readFileSync(f, ...a)), writeFileSync: () => {}, mkdirSync: () => {} };
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function runTools() {
  for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  const free = await import('../../../agents/tools/free-apis.js');
  await (await import('../../../agents/tools/ofac-screening.js')).initOFACScreening();
  const out = [];
  for (const [i, [tool, argument, answers, keys = {}]] of TOOL_CASES.entries()) {
    vi.setSystemTime(START + i * 60000);
    for (const k of ['ABUSEIPDB_API_KEY', 'EMAILREP_API_KEY', 'ABSTRACT_EMAIL_API_KEY', 'OPENCORPORATES_API_KEY']) vi.stubEnv(k, keys[k] ?? '');
    vi.stubGlobal('fetch', async (url) => {
      const host = new URL(url).hostname;
      if (!(host in answers)) throw new Error('no network in tests');
      return { ok: true, json: async () => structuredClone(answers[host]) };
    });
    out.push(await free[tool](structuredClone(argument)));
  }
  return out;
}

describe('the data of the free onboarding tools', () => {
  it('is byte for byte what it was, for every tool and answer, but for the updated pattern of the identity check', async () => {
    expect(LISTED).toHaveLength(2);
    const before = JSON.parse(readFileSync(new URL('./helpers/tool-data-before.json', import.meta.url), 'utf8'));
    const now = await runTools();
    expect(before).toHaveLength(TOOL_CASES.length);
    now.forEach(({ provenance: _p, ...rest }, i) => expect([i, JSON.stringify(rest)]).toEqual([i, before[i]]));
    expect(now.filter(r => r.provenance).length).toBeGreaterThan(15);
  });
});
