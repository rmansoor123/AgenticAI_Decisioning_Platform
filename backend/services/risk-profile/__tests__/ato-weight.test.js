// Spec §9 fix 4 / decision 8: one canonical ATO weight (0.14) shared by the risk-profile router and emitRiskEvent.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';

vi.mock('../../../shared/common/database.js', () => ({ db_ops: {} }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({}) }));

const { ATO_DOMAIN_WEIGHT } = await import('../weights.js');
const emit = await import('../emit-event.js');
const router = await import('../index.js');
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

describe('ATO domain weight', () => {
  it('is 0.14 in both weight tables', () => {
    expect(ATO_DOMAIN_WEIGHT).toBe(0.14);
    expect(emit.DOMAIN_WEIGHTS.ato).toBe(0.14);
    expect(router.DOMAIN_WEIGHTS.ato).toBe(0.14);
  });
  it('both tables import the constant instead of a literal', () => {
    for (const f of ['index.js', 'emit-event.js']) {
      expect(src(f)).toContain("import { ATO_DOMAIN_WEIGHT } from './weights.js'");
      expect(src(f)).toMatch(/\bato:\s*ATO_DOMAIN_WEIGHT\b/);
      expect(src(f)).not.toMatch(/\bato:\s*0\.\d+/);
    }
  });
});
