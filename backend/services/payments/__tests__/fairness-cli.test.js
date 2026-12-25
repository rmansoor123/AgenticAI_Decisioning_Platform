import { describe, it, expect, vi } from 'vitest';
import { main } from '../governance/fairness-cli.js';
import { resetGovernanceExtensions } from '../../trust-safety/governance/extensions.js';

const base = ['node', 'cli'];
function deps() {
  const logs = [];
  return { logs, initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => ({ query: async () => [], insert: async () => {}, getById: async () => null }), log: (m) => logs.push(m) };
}
describe('payments:fairness root (M2)', () => {
  it('defaults to the payments scope and says buyers', async () => {
    resetGovernanceExtensions();
    const d = deps();
    expect(await main([...base, '--dry-run'], d)).toBe(0);
    expect(d.logs[0]).toMatch(/^\[payments\]/);
    expect(d.logs[0]).toMatch(/buyers 0 .*buyers missing/);
    expect(d.logs[0]).not.toMatch(/sellers/);
  });
  it('refuses another scope before touching the database', async () => {
    resetGovernanceExtensions();
    const d = deps();
    await expect(main([...base, '--scope', 'marketplace'], d)).rejects.toThrow(/only audits --scope payments/);
    expect(d.initDb).not.toHaveBeenCalled();
  });
});
