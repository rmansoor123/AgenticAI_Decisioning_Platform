import { describe, it, expect } from 'vitest';
import { countBy, psi, windowCounts } from '../monitoring/drift.js';
import { CORE_TRAJECTORY_PATTERNS, toolEvents, suspiciousSequences } from '../monitoring/sequence-signals.js';

describe('drift (PSI)', () => {
  it('is 0 for identical distributions and matches the textbook value for a 90/10 -> 50/50 shift', () => {
    expect(psi({ APPROVE: 90, REJECT: 10 }, { APPROVE: 9, REJECT: 1 })).toBeCloseTo(0, 6);
    expect(psi({ APPROVE: 90, REJECT: 10 }, { APPROVE: 50, REJECT: 50 })).toBeCloseTo(0.8789, 3);
  });

  it('handles categories present on one side only (epsilon floor) and empty windows', () => {
    expect(psi({ APPROVE: 100 }, { APPROVE: 50, BLOCK: 50 })).toBeGreaterThan(1);
    expect(psi({}, { APPROVE: 1 })).toBe(null);
    expect(psi({ APPROVE: 1 }, {})).toBe(null);
  });

  it('countBy and psi are safe for keys named like Object.prototype members', () => {
    const c = countBy(['constructor', 'constructor', '__proto__', 'toString']);
    expect(Object.keys(c).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect(c.constructor).toBe(2);
    expect(Object.getOwnPropertyDescriptor(c, '__proto__').value).toBe(1);
    expect(psi(c, c)).toBeCloseTo(0, 6);
    expect(psi({ A: 1 }, c)).toBeGreaterThan(1);
  });

  it('countBy and windowCounts count by field within a half-open time window', () => {
    expect(countBy(['A', 'A', 'B', null])).toEqual({ A: 2, B: 1 });
    const obs = [
      { action: 'APPROVE', observedAt: '2026-12-10T00:00:00.000Z' },
      { action: 'REJECT', observedAt: '2026-12-11T00:00:00.000Z' },
      { action: 'REJECT', observedAt: '2026-12-12T00:00:00.000Z' }
    ];
    const w = windowCounts(obs, { field: 'action', fromMs: Date.parse('2026-12-10T00:00:00Z'), toMs: Date.parse('2026-12-12T00:00:00Z') });
    expect(w).toEqual({ counts: { APPROVE: 1, REJECT: 1 }, total: 2 });
  });
});

describe('suspicious tool sequences (sequence-patterns.js matcher)', () => {
  it('types tool events by side effect and output trust from the tool manifests', () => {
    expect(toolEvents(['search_knowledge_base', 'verify_identity'])).toEqual([
      { domain: 'tool', eventType: 'read:UNTRUSTED', createdAt: 1, riskScore: 0 },
      { domain: 'tool', eventType: 'external:INTERNAL', createdAt: 2, riskScore: 0 }
    ]);
  });

  it('matches an untrusted read followed by a write, in order only', () => {
    expect(CORE_TRAJECTORY_PATTERNS.map(p => p.patternId)).toEqual(['UNTRUSTED_READ_THEN_WRITE']);
    expect(suspiciousSequences(['search_knowledge_base', 'get_payout_history', 'request_fraud_investigation']))
      .toEqual([{ patternId: 'UNTRUSTED_READ_THEN_WRITE', name: 'Untrusted read followed by a write' }]);
    expect(suspiciousSequences(['request_fraud_investigation', 'search_knowledge_base'])).toEqual([]);
    expect(suspiciousSequences(['verify_identity', 'get_payout_history'])).toEqual([]);
    expect(suspiciousSequences([])).toEqual([]);
  });

  it('accepts injected patterns and manifests (domain packs, tests)', () => {
    const manifestOf = (t) => ({ sideEffect: t === 'x' ? 'read' : 'external', outputTrust: 'UNTRUSTED' });
    const patterns = [{ patternId: 'P', name: 'p', sequence: [{ domain: 'tool', eventTypes: ['read:UNTRUSTED'] }, { domain: 'tool', eventTypes: ['external:UNTRUSTED'] }], maxDurationDays: 1 }];
    expect(suspiciousSequences(['x', 'y'], { patterns, manifestOf })).toEqual([{ patternId: 'P', name: 'p' }]);
  });
});
