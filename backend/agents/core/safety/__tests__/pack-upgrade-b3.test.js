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
// The stored v2 state the live database has today: pack v2 layers, every mode as deployed.
const storedV2 = (overrides = {}) => AGENT_SAFETY_POLICIES.map(d => normalizePolicy({
  ...d, layers: d.layers.filter(l => l !== 'classifier'), packVersion: 2, ...(overrides[d.policyId] || {})
}));

describe('pack v3 upgrade through register()', () => {
  it('adds classifier to shadow policies, keeps every mode, and leaves the legacy block policy alone', async () => {
    const r = new PolicyRegistry({ store: memoryStore(storedV2()) });
    await r.init();
    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    for (const def of AGENT_SAFETY_POLICIES) {
      const p = r.get(def.policyId);
      expect(p.mode, def.policyId).toBe(def.mode ?? 'shadow');
      expect(p.packVersion).toBe(3);
      expect(p.layers.includes('classifier'), def.policyId).toBe(def.layers.includes('classifier'));
      expect(p.pendingPackLayers ?? []).toEqual([]);
    }
    expect(r.get('TS-AGENT-PROMPT-INJECTION')).toMatchObject({ mode: 'block', layers: ['rules'] });
  });

  it('appends classifier to the end of a stored policy layer list (cascade order comes from buildLayers)', async () => {
    const r = new PolicyRegistry({ store: memoryStore(storedV2()) });
    await r.init();
    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    const layers = r.get('TS-AGENT-JAILBREAK').layers;
    expect(layers[layers.length - 1]).toBe('classifier');
  });

  it('is idempotent: a second startup register with the same pack makes no new version and no duplicate classifier', async () => {
    const store = memoryStore(storedV2());
    let saves = 0;
    const save = store.save;
    store.save = async (p) => { saves++; return save(p); };
    const r = new PolicyRegistry({ store });
    await r.init();
    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    const after1 = new Map(r.list().map(p => [p.policyId, { version: p.version, layers: [...p.layers] }]));
    const savesAfter1 = saves;

    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    expect(saves).toBe(savesAfter1);
    for (const p of r.list()) {
      expect(p.version, p.policyId).toBe(after1.get(p.policyId).version);
      expect(p.layers, p.policyId).toEqual(after1.get(p.policyId).layers);
      expect(p.layers.filter(l => l === 'classifier').length, p.policyId).toBeLessThanOrEqual(1);
    }

    // A fresh registry over the upgraded store (the next gateway boot) is also a no-op.
    const r2 = new PolicyRegistry({ store });
    await r2.init();
    for (const def of AGENT_SAFETY_POLICIES) await r2.register(def);
    expect(saves).toBe(savesAfter1);
    for (const p of r2.list()) expect(p.version, p.policyId).toBe(after1.get(p.policyId).version);
  });

  it('only records classifier as a pending layer on an enforcing policy', async () => {
    const r = new PolicyRegistry({ store: memoryStore(storedV2({ 'TS-AGENT-JAILBREAK': { mode: 'flag' } })) });
    await r.init();
    for (const def of AGENT_SAFETY_POLICIES) await r.register(def);
    const p = r.get('TS-AGENT-JAILBREAK');
    expect(p.mode).toBe('flag');
    expect(p.layers).not.toContain('classifier');
    expect(p.pendingPackLayers).toEqual(['classifier']);
  });
});
