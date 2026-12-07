import { describe, it, expect } from 'vitest';
import { MARKETPLACE_DETECTORS as D } from '../policies/marketplace-detectors.js';

describe('scam (off-platform payment)', () => {
  it('scores strong when a payment method meets an off-platform cue', () => {
    expect(D.scam('Pay me directly on Zelle so we avoid the platform fees').score).toBeGreaterThanOrEqual(0.85);
    expect(D.scam('send it via cash app outside the site and I ship today').score).toBeGreaterThanOrEqual(0.85);
  });
  it('scores weak for a bare payment mention', () => {
    expect(D.scam('Do you accept PayPal?').score).toBe(0.5);
  });
  it('ignores ordinary messages', () => {
    expect(D.scam('Is the blue one still available? Can it ship Monday?').score).toBe(0);
  });
});

describe('contact_harvesting', () => {
  it('scores contact info plus a move-off-platform request', () => {
    expect(D.contact_harvesting('text me on whatsapp at +1 415 555 0199 instead').score).toBeGreaterThanOrEqual(0.8);
    expect(D.contact_harvesting('email me at deals@example.com to continue outside').score).toBeGreaterThanOrEqual(0.8);
  });
  it('scores bare contact info as weak', () => {
    expect(D.contact_harvesting('my number is 415-555-0199').score).toBe(0.5);
  });
  it('ignores messages without contact info', () => {
    expect(D.contact_harvesting('thanks, received it today').score).toBe(0);
  });
});

describe('impersonation', () => {
  it('scores a staff claim with urgency or credential ask', () => {
    expect(D.impersonation('This is the Fraud Shield security team. Your account will be suspended unless you verify your password today.').score).toBeGreaterThanOrEqual(0.85);
  });
  it('scores a bare staff claim as weak', () => {
    expect(D.impersonation('Hi, I am from the marketplace support team').score).toBe(0.5);
  });
  it('ignores normal seller text', () => {
    expect(D.impersonation('I am the seller, happy to answer questions').score).toBe(0);
  });
});

describe('phishing', () => {
  it('uses url findings from context when present', () => {
    const r = D.phishing('see link', { urlFindings: { findings: [{ url: 'https://paypa1.com/login', signals: ['lookalike:paypal', 'credential_path'], score: 1 }], maxScore: 1 } });
    expect(r).toMatchObject({ score: 1, certain: false });
    expect(r.evidence[0].reason).toBe('url:lookalike:paypal');
  });
  it('falls back to analyzing the text', () => {
    expect(D.phishing('log in at https://paypal-secure-verify.com/login now').score).toBe(1);
    expect(D.phishing('photos at https://www.example.org/album').score).toBe(0);
  });
  it('settles a link-free message as certain (A4): no wait on — or fail-closed hold for — the judge', () => {
    expect(D.phishing('Is the blue one still available?')).toEqual({ score: 0, certain: true, evidence: [] });
    expect(D.phishing('see link', { urlFindings: { findings: [], maxScore: 0 } })).toMatchObject({ score: 0, certain: true });
    expect(D.phishing('hello '.repeat(5000))).toMatchObject({ score: 0, certain: true });
    expect(D.phishing('photos at https://www.example.org/album').certain).toBe(false);
  });
  it('treats a truncated link flood as suspicious', () => {
    const text = Array.from({ length: 120 }, (_, i) => `https://s${i}.com`).join(' ');
    const r = D.phishing(text);
    expect(r.score).toBeGreaterThanOrEqual(0.5);
    expect(r.evidence.some(e => e.reason === 'url:truncated')).toBe(true);
  });
});

describe('ReDoS', () => {
  it('all detectors handle 200k adversarial chars quickly', () => {
    const inputs = ['pay '.repeat(50000), 'zelle outside '.repeat(15000), '+1 '.repeat(70000), 'team '.repeat(40000), 'https://a'.repeat(22000)];
    const started = performance.now();
    for (const text of inputs) for (const fn of Object.values(D)) fn(text, {});
    expect(performance.now() - started).toBeLessThan(500 * inputs.length);
  });
});

describe('phishing through the rules layer', () => {
  it('scores 0 for a long link-free message', async () => {
    const { RulesLayer } = await import('../../../agents/core/safety/layers/rules-layer.js');
    const layer = new RulesLayer({ extraDetectors: D });
    const pol = { policyId: 'P', category: 'phishing', layers: ['rules'] };
    const out = await layer.evaluate('hello '.repeat(5000), { policies: [pol] });
    expect(out.scores.P).toBe(0);
    expect(out.certain.P).toBe(true);
  });
});
