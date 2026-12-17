// Plan P2 rulings 3-8, 14: pure decision primitives. Money and mode paths get adversarial cases.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
  ACTIONS, OUTCOMES, HOLD_KINDS, LIABILITY_CARRIERS, PREVENTION_STATE_OF, STATE_RANK, outcomeFor, centsOf, usdOf, liabilityOf,
  validateActionsConfig, selectActions, expiresAtOf, holdActive, preventionStateOf, agentBand, canonicalInstant
} from '../actions.js';
import { FEATURE_IDS } from '../features.js';

const CFG = {
  version: 'pay-actions-test',
  rules: [
    { id: 'three_ds', action: 'require_3ds', bands: ['grey'], minAmount: 25 },
    { id: 'review', action: 'manual_review', bands: ['high'] },
    { id: 'decline', action: 'decline', bands: ['critical'] },
    { id: 'velocity_hold', action: 'velocity_hold', triggers: [
      { kind: 'device', feature: 'device_cards_h24', rawGte: 6, ttlMinutes: 1440 },
      { kind: 'bin', feature: 'bin_small_m15', rawGte: 10, ttlMinutes: 60, smallAmountOnly: true },
      { kind: 'card', feature: 'declines_card_h24', rawGte: 3, ttlMinutes: 1440 }
    ] }
  ]
};
const ok = () => validateActionsConfig(structuredClone(CFG), { featureIds: FEATURE_IDS });

describe('vocabulary and modes', () => {
  it('fixed vocabularies; every action has a prevention state; states are ranked', () => {
    expect(ACTIONS).toEqual(['require_3ds', 'manual_review', 'decline', 'velocity_hold']);
    expect(OUTCOMES).toEqual(['would_have', 'flagged', 'review_queued', 'executed']);
    expect(HOLD_KINDS).toEqual(['card', 'device', 'bin']);
    expect(LIABILITY_CARRIERS).toEqual(['issuer', 'merchant', 'none', 'pending']);
    expect(Object.keys(PREVENTION_STATE_OF).sort()).toEqual([...ACTIONS].sort());
    expect(STATE_RANK.declined > STATE_RANK.held && STATE_RANK.held > STATE_RANK.challenge_required && STATE_RANK.challenge_required > STATE_RANK.review_required).toBe(true);
  });
  it('outcomeFor maps each resolved mode; anything unknown is would_have (never executed)', () => {
    expect(['shadow', 'flag', 'escalate', 'block'].map(outcomeFor)).toEqual(['would_have', 'flagged', 'review_queued', 'executed']);
    for (const m of ['draft', 'retired', 'BLOCK', '', null, undefined, 'enforce']) expect(outcomeFor(m)).toBe('would_have');
  });
});

describe('money (adversarial)', () => {
  it('amounts become integer cents (nearest cent); invalid amounts are null, never negative or NaN', () => {
    expect(centsOf(12.35)).toBe(1235);
    expect(centsOf(19.999)).toBe(2000);
    expect(centsOf(0.1 + 0.2)).toBe(30);
    expect(centsOf(50000)).toBe(5000000);
    for (const bad of [0, -1, -0.01, NaN, Infinity, 50000.01, '12', null, undefined, {}]) expect(centsOf(bad)).toBeNull();
    expect(usdOf(1235)).toBe(12.35);
    expect(usdOf(null)).toBeNull();
    expect(usdOf(12.5)).toBeNull();
  });
});

describe('liability carrier under the 3-D Secure liability shift', () => {
  it('pending without an issuer result; none when not authorised; issuer only when authenticated and shifted', () => {
    expect(liabilityOf(null)).toEqual({ carrier: 'pending', basis: 'issuer_pending', threeDS: null });
    expect(liabilityOf({ decision: 'declined', responseCode: '59', threeDS: 'frictionless', liabilityShift: true })).toEqual({ carrier: 'none', basis: 'not_authorized', threeDS: 'frictionless' });
    expect(liabilityOf({ decision: 'not_authorized', threeDS: 'challenge_failed', liabilityShift: false }).carrier).toBe('none');
    expect(liabilityOf({ decision: 'approved', threeDS: 'challenge_passed', liabilityShift: true })).toEqual({ carrier: 'issuer', basis: 'three_ds_shift', threeDS: 'challenge_passed' });
    expect(liabilityOf({ decision: 'approved', threeDS: 'frictionless', liabilityShift: true }).carrier).toBe('issuer');
    expect(liabilityOf({ decision: 'approved', threeDS: 'not_attempted', liabilityShift: false })).toEqual({ carrier: 'merchant', basis: 'no_shift', threeDS: 'not_attempted' });
    // a forged flag without an authenticating outcome never shifts liability
    expect(liabilityOf({ decision: 'approved', threeDS: 'not_attempted', liabilityShift: true }).carrier).toBe('merchant');
    expect(liabilityOf({ decision: 'approved', threeDS: 'challenge_passed', liabilityShift: 'yes' }).carrier).toBe('merchant');
  });
});

describe('rules config validation', () => {
  it('accepts the test config and the committed pay-actions-v1', () => {
    expect(ok().version).toBe('pay-actions-test');
    const v1 = JSON.parse(readFileSync(new URL('../../../../services/payments/config/pay-actions-v1.json', import.meta.url), 'utf8'));
    expect(() => validateActionsConfig(v1, { featureIds: FEATURE_IDS })).not.toThrow();
  });
  it.each([
    ['no version', (c) => { delete c.version; }],
    ['unknown action', (c) => { c.rules[0].action = 'refund'; }],
    ['duplicate action', (c) => { c.rules.push({ id: 'x', action: 'decline', bands: ['high'] }); }],
    ['missing action', (c) => { c.rules.splice(1, 1); }],
    ['unknown band', (c) => { c.rules[0].bands = ['amber']; }],
    ['empty bands', (c) => { c.rules[1].bands = []; }],
    ['negative minAmount', (c) => { c.rules[0].minAmount = -1; }],
    ['unknown feature', (c) => { c.rules[3].triggers[0].feature = 'buyer_age'; }],
    ['unknown hold kind', (c) => { c.rules[3].triggers[0].kind = 'ip'; }],
    ['zero threshold', (c) => { c.rules[3].triggers[0].rawGte = 0; }],
    ['ttl too long', (c) => { c.rules[3].triggers[0].ttlMinutes = 20000; }],
    ['fractional ttl', (c) => { c.rules[3].triggers[0].ttlMinutes = 1.5; }],
    ['no triggers', (c) => { c.rules[3].triggers = []; }],
    ['bad rule id', (c) => { c.rules[0].id = 'Three DS'; }],
    ['duplicate rule id', (c) => { c.rules[1].id = 'three_ds'; }],
    ['decline listing low', (c) => { c.rules[2].bands = ['low', 'critical']; }],
    ['decline listing grey', (c) => { c.rules[2].bands = ['grey']; }],
    ['minAmount above the ceiling', (c) => { c.rules[0].minAmount = 50001; }],
    ['duplicate trigger kind', (c) => { c.rules[3].triggers[1].kind = 'device'; }]
  ])('rejects %s with code actions_schema', (_n, mutate) => {
    const c = structuredClone(CFG);
    mutate(c);
    expect(() => validateActionsConfig(c, { featureIds: FEATURE_IDS })).toThrow(expect.objectContaining({ code: 'actions_schema' }));
  });
});

describe('hardening (fix round 1)', () => {
  it('M1 sub-cent positive amounts are null, never 0 cents', () => {
    for (const a of [0.004, 1e-9, 0.0049]) expect(centsOf(a)).toBeNull();
    expect(centsOf(0.01)).toBe(1);
  });
  it('M2 an issuer object without a known decision is pending; approved without authentication is the merchant', () => {
    for (const i of [{}, [], { decision: 'APPROVED' }, { decision: 5 }]) expect(liabilityOf(i)).toEqual({ carrier: 'pending', basis: 'issuer_pending', threeDS: null });
    for (const t of ['abandoned', 'challenge_failed']) expect(liabilityOf({ decision: 'approved', threeDS: t, liabilityShift: true }).carrier).toBe('merchant');
  });
  it('M3 expiry and activity reject non-canonical input instead of throwing or guessing', () => {
    for (const bad of ['2026-12-10T12:00:00', '2026-12-10T12:00:00+02:00', 'garbage', null, 5]) expect(expiresAtOf(bad, 60)).toBeNull();
    const t = '2026-12-10T12:00:00.000Z';
    for (const ttl of [-60, 0, 1.5, '60', NaN, 10081, null]) expect(expiresAtOf(t, ttl)).toBeNull();
    expect(expiresAtOf(t, 10080)).toBe('2026-12-17T12:00:00.000Z');
    const h = { heldAt: t, expiresAt: '2026-12-10T13:00:00.000Z', smallAmountOnly: false };
    expect(() => holdActive(h, { ts: 'garbage', amount: 1, smallAmount: 5 })).not.toThrow();
    expect(holdActive(h, { ts: '2026-12-10T07:30:00-05:00', amount: 1, smallAmount: 5 })).toBe(false);
    expect(holdActive({ ...h, expiresAt: 'bogus' }, { ts: '2026-12-10T12:30:00.000Z', amount: 1, smallAmount: 5 })).toBe(false);
    expect(holdActive({ ...h, heldAt: '2026-12-10T12:00:00Z' }, { ts: '2026-12-10T12:00:00.500Z', amount: 1, smallAmount: 5 })).toBe(true);
  });
  it('M4 a missing featureIds is a clean schema error; inherited raw properties never fire', () => {
    expect(() => validateActionsConfig(structuredClone(CFG), {})).toThrow(expect.objectContaining({ code: 'actions_schema' }));
    expect(selectActions({ band: 'low', amount: 2, raw: Object.create({ declines_card_h24: 9 }) }, ok())).toEqual([]);
  });
  it('M6 amounts compare in integer cents', () => {
    const cfg = ok();
    expect(selectActions({ band: 'grey', amount: 24.999, raw: null }, cfg).length).toBe(1);   // rounds to 2500 cents
    expect(selectActions({ band: 'grey', amount: 'x', raw: null }, cfg)).toEqual([]);
    const h = { heldAt: '2026-12-10T12:00:00.000Z', expiresAt: '2026-12-10T13:00:00.000Z', smallAmountOnly: true };
    expect(holdActive(h, { ts: '2026-12-10T12:10:00.000Z', amount: 5.004, smallAmount: 5 })).toBe(true);
  });
});

describe('selectActions', () => {
  it('band rules fire on their band and amount; reason codes are code-shaped', () => {
    const cfg = ok();
    expect(selectActions({ band: 'grey', amount: 30, raw: null }, cfg)).toEqual([{ ruleId: 'three_ds', action: 'require_3ds', reasonCodes: ['band_grey', 'amount_gte_25'], holds: [] }]);
    expect(selectActions({ band: 'grey', amount: 24.99, raw: null }, cfg)).toEqual([]);
    expect(selectActions({ band: 'high', amount: 1, raw: null }, cfg).map(a => a.action)).toEqual(['manual_review']);
    expect(selectActions({ band: 'critical', amount: 1, raw: null }, cfg).map(a => a.action)).toEqual(['decline']);
    expect(selectActions({ band: 'low', amount: 1000, raw: null }, cfg)).toEqual([]);
    for (const a of selectActions({ band: 'grey', amount: 30, raw: { device_cards_h24: 9 } }, cfg)) for (const r of a.reasonCodes) expect(r).toMatch(/^[a-z0-9_]{1,64}$/);
  });
  it('velocity triggers fire at any band from raw values only; a missing or non-numeric raw never fires; raw null (pass 2) never fires', () => {
    const cfg = ok();
    const hold = (raw, band = 'low') => selectActions({ band, amount: 2, raw }, cfg).find(a => a.action === 'velocity_hold');
    expect(hold({ device_cards_h24: 6 })).toEqual({ ruleId: 'velocity_hold', action: 'velocity_hold', reasonCodes: ['trigger_device_cards_h24'], holds: [{ kind: 'device', ttlMinutes: 1440, smallAmountOnly: false }] });
    expect(hold({ device_cards_h24: 5.99 })).toBeUndefined();
    expect(hold({ bin_small_m15: 10, declines_card_h24: 3 }).holds.map(h => h.kind)).toEqual(['bin', 'card']);
    expect(hold({ bin_small_m15: 10 }).holds[0].smallAmountOnly).toBe(true);
    expect(hold({ device_cards_h24: '9' })).toBeUndefined();
    expect(hold({ device_cards_h24: null })).toBeUndefined();
    expect(hold({ device_cards_h24: NaN })).toBeUndefined();
    expect(selectActions({ band: 'high', amount: 2, raw: null }, cfg).some(a => a.action === 'velocity_hold')).toBe(false);
    expect(hold({ device_cards_h24: 6 }, 'critical')).toBeDefined();
  });
});

describe('holds and states', () => {
  it('expiry is event time + ttl; active is heldAt <= ts < expiresAt; small-only holds ignore larger amounts', () => {
    const heldAt = '2026-12-10T12:00:00.000Z';
    expect(expiresAtOf(heldAt, 60)).toBe('2026-12-10T13:00:00.000Z');
    const h = { heldAt, expiresAt: expiresAtOf(heldAt, 60), smallAmountOnly: true };
    const at = (ts, amount) => holdActive(h, { ts, amount, smallAmount: 5 });
    expect(at('2026-12-10T12:00:00.000Z', 2)).toBe(true);
    expect(at('2026-12-10T12:59:59.999Z', 5)).toBe(true);
    expect(at('2026-12-10T13:00:00.000Z', 2)).toBe(false);
    expect(at('2026-12-10T11:59:59.999Z', 2)).toBe(false);
    expect(at('2026-12-10T12:30:00.000Z', 5.01)).toBe(false);
    expect(holdActive({ ...h, smallAmountOnly: false }, { ts: '2026-12-10T12:30:00.000Z', amount: 900, smallAmount: 5 })).toBe(true);
    expect(holdActive(null, { ts: heldAt, amount: 1, smallAmount: 5 })).toBe(false);
  });
  it('preventionStateOf takes the strongest non-null state; would-have rows have none', () => {
    expect(preventionStateOf([])).toBeNull();
    expect(preventionStateOf([{ preventionState: null }, { preventionState: null }])).toBeNull();
    expect(preventionStateOf([{ preventionState: 'review_required' }, { preventionState: 'challenge_required' }])).toBe('challenge_required');
    expect(preventionStateOf([{ preventionState: 'held' }, { preventionState: 'declined' }, { preventionState: 'review_required' }])).toBe('declined');
    expect(preventionStateOf([{ preventionState: 'bogus' }])).toBeNull();
  });
  it('agentBand is raise-only: BLOCK lifts grey to high, nothing else changes a band, never critical, never lower', () => {
    expect(agentBand({ verdict: 'BLOCK', band: 'grey' })).toBe('high');
    for (const band of ['low', 'high', 'critical']) expect(agentBand({ verdict: 'BLOCK', band })).toBe(band);
    for (const verdict of ['APPROVE', 'CHALLENGE', null, 'block', 'ESCALATE']) expect(agentBand({ verdict, band: 'grey' })).toBe('grey');
  });
});

describe('domain neutrality', () => {
  it('actions.js never names the account roles or the marketplace', () => {
    expect(readFileSync(new URL('../actions.js', import.meta.url), 'utf8')).not.toMatch(/buyer|seller|marketplace/i);
  });
});

describe('canonical instants (Task 4 fix round 1, M1)', () => {
  it('canonicalInstant normalises the event grammar and rejects impossible calendar dates (V8 rolls Feb 31 over)', () => {
    expect(canonicalInstant('2026-12-10T12:00:00Z')).toBe('2026-12-10T12:00:00.000Z');
    expect(canonicalInstant('2026-12-10T12:00:00.5Z')).toBe('2026-12-10T12:00:00.500Z');
    for (const bad of ['2026-02-31T12:00:00.000Z', '2026-02-29T00:00:00.000Z', '2026-12-09T36:00:00.000Z', '2026-12-10T12:60:00.000Z', '2026-13-01T00:00:00.000Z', '2026-12-10 12:00:00', null, 5]) expect(canonicalInstant(bad)).toBeNull();
    expect(canonicalInstant('2028-02-29T00:00:00.000Z')).toBe('2028-02-29T00:00:00.000Z');
  });
  it('expiresAtOf and holdActive refuse a rolled-over date instead of mis-boxing a hold', () => {
    expect(expiresAtOf('2026-02-31T12:00:00.000Z', 60)).toBeNull();
    const h = { heldAt: '2026-03-03T11:00:00.000Z', expiresAt: '2026-03-03T13:00:00.000Z', smallAmountOnly: false };
    expect(holdActive(h, { ts: '2026-03-03T12:00:00.000Z', amount: 1, smallAmount: 5 })).toBe(true);
    expect(holdActive(h, { ts: '2026-02-31T12:00:00.000Z', amount: 1, smallAmount: 5 })).toBe(false);
    expect(holdActive({ ...h, heldAt: '2026-02-31T11:00:00.000Z' }, { ts: '2026-03-03T12:00:00.000Z', amount: 1, smallAmount: 5 })).toBe(false);
  });
});
