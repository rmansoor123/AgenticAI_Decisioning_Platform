// Amendment A19: a bad rules file (actions-config.js throws at load) reached through the REAL lazy prevention loader leaves
// prevention OFF with config_invalid:<code>; ingestion and boot carry on. fs is mocked only for the active rules file.
import { describe, it, expect, vi } from 'vitest';

const reads = { rules: 0 };
vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal();
  const readFileSync = (p, ...rest) => {
    if (String(p?.pathname ?? p).includes('/config/pay-actions-')) { reads.rules++; throw Object.assign(new Error('missing rules file'), { code: 'ENOENT' }); }
    return fs.readFileSync(p, ...rest);
  };
  return { ...fs, readFileSync, default: { ...fs.default, readFileSync } };
});

const { startPaymentsServices, stopPaymentsServices } = await import('../boot.js');
const { TEST_KEY } = await import('./helpers/events.js');

describe('failure-isolated prevention boot (A19)', () => {
  it('a throwing rules loader disables prevention only; ingestion starts and boot resolves', async () => {
    const ing = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setPrevention: vi.fn(), status: () => ({ keyId: 'abcd1234' }) };
    const log = vi.fn();
    const rt = await startPaymentsServices({ env: { PAYMENTS_HASH_KEY: TEST_KEY }, getDb: () => ({ count: async () => 0 }), getStreaming: async () => ({ createConsumerGroup: vi.fn() }), getStreamingBackendType: () => 'kafka', createIngestion: () => ing, loadDisputes: async () => ({ startDisputes: async () => ({ status: { enabled: false, reason: 'test_stub' }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: null }) }), log });
    expect(reads.rules).toBeGreaterThan(0);   // the real loader ran and hit the throwing rules read (not vacuous)
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(ing.start).toHaveBeenCalledTimes(1);
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'config_invalid:ENOENT' });
    expect(rt.prevention).toBeNull();
    expect(ing.setPrevention).not.toHaveBeenCalledWith(expect.anything());
    expect(log).toHaveBeenCalledWith('[payments] prevention OFF: config_invalid:ENOENT');
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('stopped');
  });
});
