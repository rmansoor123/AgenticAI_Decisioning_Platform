// Simulator-side step-up responder (R5; spec §5 actor rules). It may read labels; detection only ever sees the outcome.
import { describe, it, expect } from 'vitest';
import { createStepUpResponder, RESPONDER_RULES } from '../simulator/step-up-responder.js';
import { challengeIdFor } from '../../../agents/core/account-security/step-up.js';

const labels = [
  { attackType: 'phishing', eventIds: Array.from({ length: 2000 }, (_, i) => `PH-${i}`), sessionIds: ['SES-PH'] },
  { attackType: 'sim_swap', eventIds: ['SS-1', 'SS-2'], sessionIds: ['SES-SS'] },
  { attackType: 'mfa_fatigue', eventIds: ['MF-1', 'MF-2'], sessionIds: ['SES-MF'] },
  { attackType: 'session_hijack', eventIds: Array.from({ length: 400 }, (_, i) => `HJ-${i}`), sessionIds: ['SES-VICTIM'] },
  { attackType: 'credential_stuffing', eventIds: ['CS-1'], sessionIds: [] }
];
const ch = (eventId, method = 'totp') => ({ challengeId: challengeIdFor(eventId), eventId, sessionId: 'SES-X', method });
const r = createStepUpResponder({ labels, seed: 7 });
const passRate = (ids, method) => ids.filter(id => r.respond(ch(id, method)).outcome === 'PASSED').length / ids.length;

describe('createStepUpResponder', () => {
  it('legitimate sellers pass about 98 %', () => {
    const rate = passRate(Array.from({ length: 3000 }, (_, i) => `LEGIT-${i}`), 'totp');
    expect(rate).toBeGreaterThan(0.96);
    expect(rate).toBeLessThan(0.995);
  });
  it('phishers fail about 90 %; hijackers about 95 %', () => {
    const ph = passRate(labels[0].eventIds, 'totp');
    expect(ph).toBeGreaterThan(0.06);
    expect(ph).toBeLessThan(0.14);
    expect(passRate(labels[3].eventIds, 'sms')).toBeLessThan(0.1);
  });
  it('SIM-swap attackers pass SMS only; MFA-fatigue victims approve push only; stuffing never passes', () => {
    expect(r.respond(ch('SS-1', 'sms')).outcome).toBe('PASSED');
    expect(r.respond(ch('SS-2', 'totp')).outcome).toBe('FAILED');
    expect(r.respond(ch('MF-1', 'push')).outcome).toBe('PASSED');
    expect(r.respond(ch('MF-2', 'sms')).outcome).toBe('FAILED');
    expect(r.respond(ch('CS-1', 'sms')).outcome).toBe('FAILED');
  });
  it('the victim\'s own (unlabelled) event in a hijacked session is answered as legitimate', () => {
    expect(passRate(Array.from({ length: 500 }, (_, i) => `VICTIM-LOGIN-${i}`), 'push')).toBeGreaterThan(0.95);
  });
  it('is deterministic, answers only { outcome, delayMs }, and the delay never depends on the actor (no timing leak)', () => {
    const a = r.respond(ch('PH-5'));
    expect(createStepUpResponder({ labels, seed: 7 }).respond(ch('PH-5'))).toEqual(a);
    expect(Object.keys(a).sort()).toEqual(['delayMs', 'outcome']);
    const delays = (ids) => ids.map(id => r.respond(ch(id)).delayMs);
    const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
    const legit = delays(Array.from({ length: 2000 }, (_, i) => `LG-${i}`));
    const attack = delays(labels[0].eventIds);
    const [lo, hi] = RESPONDER_RULES.responseDelayMs;
    for (const d of [...legit, ...attack]) { expect(d).toBeGreaterThanOrEqual(lo); expect(d).toBeLessThan(hi); }
    expect(Math.abs(mean(legit) - mean(attack))).toBeLessThan((hi - lo) * 0.05);
  });
});
