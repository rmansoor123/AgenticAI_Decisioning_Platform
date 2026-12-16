// Ruling 13: the issuer simulator is a function of card state, holder relation, amount and card country only.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { issuerOutcome, CARD_STATES } from '../simulator/issuer.js';
import { createRng } from '../../ato/simulator/rng.js';
import { normalizeIssuerEvent } from '../../../agents/core/payment-risk/event-schema.js';
import { PATTERNS } from '../simulator/ground-truth-store.js';

const rng = () => createRng('issuer-test');
const asEvent = (o) => ({ schemaVersion: 1, eventId: 'PIE-T-1', checkoutId: 'CHK-T-1', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-T', simulated: true, buyerId: 'BYR-ABCD', decision: o.decision, responseCode: o.responseCode, threeDS: { outcome: o.threeDS }, liabilityShift: o.liabilityShift });

describe('issuerOutcome', () => {
  it('maps non-valid card states to their decline codes without 3-D Secure', () => {
    const r = rng();
    const code = (state) => issuerOutcome(r, { state, cardCountry: 'DE', amount: 100, holder: 'owner' });
    expect(code('invalid')).toEqual({ decision: 'declined', responseCode: '14', threeDS: 'not_attempted', liabilityShift: false });
    expect(code('expired').responseCode).toBe('54');
    expect(code('cvv_mismatch').responseCode).toBe('N7');
    expect(code('insufficient').responseCode).toBe('51');
    expect(code('do_not_honor').responseCode).toBe('05');
    expect(['41', '43']).toContain(code('reported_lost').responseCode);
    expect(() => code('stolen')).toThrow(/unknown card state/);
  });
  it('SCA countries above $30 always attempt 3-D Secure; small non-SCA amounts never do', () => {
    const r = rng();
    for (let i = 0; i < 200; i++) expect(issuerOutcome(r, { state: 'valid', cardCountry: 'DE', amount: 80, holder: i % 2 ? 'owner' : 'impostor' }).threeDS).not.toBe('not_attempted');
    for (let i = 0; i < 200; i++) expect(issuerOutcome(r, { state: 'valid', cardCountry: 'US', amount: 40, holder: 'impostor' }).threeDS).toBe('not_attempted');
  });
  it('impostors fail or abandon challenges far more often than owners; liability shifts only when authenticated', () => {
    const r = rng();
    const failRate = (holder) => {
      let f = 0;
      for (let i = 0; i < 1000; i++) {
        const o = issuerOutcome(r, { state: 'valid', cardCountry: 'FR', amount: 120, holder });
        expect(normalizeIssuerEvent(asEvent(o), { accountField: 'buyerId' }).ok).toBe(true);
        expect(o.liabilityShift).toBe(o.threeDS === 'frictionless' || o.threeDS === 'challenge_passed');
        if (o.decision === 'not_authorized') { f++; expect(o.responseCode).toBeNull(); }
      }
      return f / 1000;
    };
    expect(failRate('impostor')).toBeGreaterThan(0.6);
    expect(failRate('owner')).toBeLessThan(0.1);
  });
  it('never sees a pattern name (mechanism only)', () => {
    const src = readFileSync(new URL('../simulator/issuer.js', import.meta.url), 'utf8');
    for (const p of PATTERNS) expect(src).not.toContain(p);
    expect(CARD_STATES).toEqual(['valid', 'invalid', 'expired', 'cvv_mismatch', 'reported_lost', 'insufficient', 'do_not_honor']);
  });
});
