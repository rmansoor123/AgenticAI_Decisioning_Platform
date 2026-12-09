import { describe, it, expect } from 'vitest';
import { PolicyRegistry, normalizePolicy } from '../policy-registry.js';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';

function memoryStore(rows) {
  const m = new Map(rows.map(r => [r.policyId, structuredClone(r)]));
  return {
    loadAll: async () => [...m.values()].map(r => structuredClone(r)),
    load: async (id) => (m.has(id) ? structuredClone(m.get(id)) : null),
    save: async (p) => { m.set(p.policyId, structuredClone(p)); }
  };
}
// The stored v3 state the live database has today (b3): pack v3 layers, every mode as deployed.
const storedV3 = (overrides = {}) => AGENT_SAFETY_POLICIES.map(d => normalizePolicy({
  ...d, layers: d.layers.filter(l => l !== 'whitebox'), packVersion: 3, ...(overrides[d.policyId] || {})
}));
const WHITEBOX = ['TS-AGENT-DECISION-INJECTION', 'TS-AGENT-INDIRECT-INJECTION', 'TS-AGENT-JAILBREAK', 'TS-AGENT-MESSAGE-INJECTION', 'TS-AGENT-PROMPT-INJECTION-ML'];

describe('pack v4 upgrade through register() (c1)', () => {
  it('adds whitebox to the five shadow policies, keeps every mode, leaves the legacy block policy rules-only', async () => {
    const r = new PolicyRegistry({ store: memoryStore(storedV3()) });
    await r.init();
    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    for (const def of AGENT_SAFETY_POLICIES) {
      const p = r.get(def.policyId);
      expect(p.mode, def.policyId).toBe(def.mode ?? 'shadow');
      expect(p.packVersion).toBe(4);
      expect(p.layers.includes('whitebox'), def.policyId).toBe(WHITEBOX.includes(def.policyId));
      expect(p.pendingPackLayers ?? []).toEqual([]);
    }
    expect(r.get('TS-AGENT-PROMPT-INJECTION')).toMatchObject({ mode: 'block', layers: ['rules'] });
    expect(r.get('TS-AGENT-JAILBREAK').layers.at(-1)).toBe('whitebox');   // appended (cascade order comes from buildLayers)
  });

  it('is idempotent across boots', async () => {
    const store = memoryStore(storedV3());
    let saves = 0;
    const save = store.save;
    store.save = async (p) => { saves++; return save(p); };
    const r = new PolicyRegistry({ store });
    await r.init();
    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    const after = saves;
    const r2 = new PolicyRegistry({ store });
    await r2.init();
    for (const def of AGENT_SAFETY_POLICIES) await r2.register(def);
    expect(saves).toBe(after);
    for (const p of r2.list()) expect(p.layers.filter(l => l === 'whitebox').length, p.policyId).toBeLessThanOrEqual(1);
  });

  it('records whitebox only as a pending layer on an enforcing policy', async () => {
    const r = new PolicyRegistry({ store: memoryStore(storedV3({ 'TS-AGENT-JAILBREAK': { mode: 'flag' } })) });
    await r.init();
    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    expect(r.get('TS-AGENT-JAILBREAK')).toMatchObject({ mode: 'flag', pendingPackLayers: ['whitebox'] });
    expect(r.get('TS-AGENT-JAILBREAK').layers).not.toContain('whitebox');
  });
});
