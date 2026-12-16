// Rulings 13-15: a seeded, pure plan; valid events; every pattern labelled; ids in ts order; no PAN; no disputes.
import { describe, it, expect } from 'vitest';
import { planRun, PATTERNS, MIN_BUYERS_WITH_PATTERNS } from '../simulator/plan.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { normalizeCheckoutEvent, normalizeIssuerEvent } from '../../../agents/core/payment-risk/event-schema.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, ACCOUNT_FIELD } from '../constants.js';

const hasher = createKeyedHasher('ab'.repeat(32));
const MERCHANTS = Array.from({ length: 10 }, (_, i) => `SLR-M${String.fromCharCode(65 + i)}`);
const LINKED = [{ ip: '198.19.4.7', networkType: 'hosting', country: 'NL' }, { ip: '100.64.9.9', networkType: 'residential', country: 'US' }];
const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
const plan = (over = {}) => planRun({ runId: 'PSIM-7-20261210T1200', seed: 7, hasher, merchants: MERCHANTS, buyers: 80, anchorMs: ANCHOR, minutes: 60, historyDays: 7, atoLinked: LINKED, ...over });

describe('planRun', () => {
  it('is deterministic; merchant input order does not matter; another seed differs', () => {
    const a = plan();
    expect(plan()).toEqual(a);
    expect(plan({ merchants: [...MERCHANTS].reverse() })).toEqual(a);
    expect(plan({ seed: 8, runId: 'PSIM-8-20261210T1200' }).events.length).not.toBe(0);
    expect(JSON.stringify(plan({ seed: 8 }).events)).not.toBe(JSON.stringify(a.events));
  });
  it('every event validates; one issuer event per checkout; events in ts order; checkout ids ascend with ts', () => {
    const p = plan();
    const checkouts = p.events.filter(e => e.topic === CHECKOUT_TOPIC);
    const issuers = p.events.filter(e => e.topic === ISSUER_TOPIC);
    expect(checkouts.length).toBeGreaterThan(200);
    expect(issuers.length).toBe(checkouts.length);
    for (const e of checkouts) expect(normalizeCheckoutEvent(e.value, { accountField: ACCOUNT_FIELD }).ok, e.value.checkoutId).toBe(true);
    for (const e of issuers) expect(normalizeIssuerEvent(e.value, { accountField: ACCOUNT_FIELD }).ok).toBe(true);
    expect(new Set(issuers.map(e => e.value.checkoutId))).toEqual(new Set(checkouts.map(e => e.value.checkoutId)));
    const ts = p.events.map(e => e.value.ts);
    expect([...ts].sort()).toEqual(ts);
    const ids = checkouts.map(e => e.value.checkoutId);
    expect([...ids].sort()).toEqual(ids);
    for (const e of p.events) expect(e.key).toBe(e.value.buyerId);
    expect(p.events.every(e => e.topic === CHECKOUT_TOPIC || e.topic === ISSUER_TOPIC)).toBe(true);   // never payments.disputes
    for (const e of checkouts) expect(e.value.account.createdAt <= e.value.ts).toBe(true);
  });
  it('labels every pattern (with ATO infrastructure), each checkout at most once; skips ato_linked_spend without it', () => {
    const p = plan();
    expect(p.patterns).toEqual([...PATTERNS]);
    expect(new Set(p.labels.map(l => l.pattern))).toEqual(new Set(PATTERNS));
    const all = p.labels.flatMap(l => l.checkoutIds);
    expect(new Set(all).size).toBe(all.length);
    const ids = new Set(p.events.filter(e => e.topic === CHECKOUT_TOPIC).map(e => e.value.checkoutId));
    for (const id of all) expect(ids.has(id)).toBe(true);
    for (const l of p.labels) expect(l).toMatchObject({ runId: 'PSIM-7-20261210T1200', simulated: true, labelId: expect.stringMatching(/^PGT-[A-P]{8}-\d{4}$/) });
    const linkedIps = new Set(LINKED.map(l => l.ip));
    const linked = p.labels.filter(l => l.pattern === 'ato_linked_spend').flatMap(l => l.checkoutIds);
    const linkedCheckouts = p.events.filter(e => e.topic === CHECKOUT_TOPIC && linked.includes(e.value.checkoutId));
    expect(linkedCheckouts.length).toBeGreaterThan(0);
    for (const e of linkedCheckouts) expect(linkedIps.has(e.value.ip)).toBe(true);
    const none = plan({ atoLinked: [] });
    expect(none.skipped).toEqual([{ pattern: 'ato_linked_spend', reason: 'no_ato_infrastructure' }]);
    expect(none.labels.some(l => l.pattern === 'ato_linked_spend')).toBe(false);
  });
  it('contains no PAN-like value, no persona or pattern word, and only digit-free hash-derived ids', () => {
    const p = plan();
    for (const e of p.events) expect(findPanLike(e.value)).toBeNull();
    const json = JSON.stringify(p.events);
    for (const w of [...PATTERNS, 'traveller', 'gifter', 'bulk_digital', 'household', 'new_legit', 'privacy', 'impostor', 'owner', 'victim', 'attack', 'fraud']) expect(json).not.toContain(w);
    for (const e of p.events.filter(x => x.topic === CHECKOUT_TOPIC)) {
      expect(e.value.buyerId).toMatch(/^BYR-[A-P]{10}$/);
      expect(e.value.card.token).toMatch(/^ctok_[a-p]{24}$/);
      expect(e.value.device.fingerprint).toMatch(/^dfp_[a-p]{24}$/);
    }
  });
  it('benign traffic carries the lookalikes (ruling 13)', () => {
    const p = plan();
    const personas = new Set(p.actors.map(a => a.persona));
    for (const x of ['regular', 'traveller', 'gifter', 'bulk_digital', 'household', 'new_legit', 'privacy']) expect(personas.has(x)).toBe(true);
    expect(p.actors.length).toBe(80);
  });
  it('guards its inputs', () => {
    expect(() => plan({ buyers: MIN_BUYERS_WITH_PATTERNS - 1 })).toThrow(/not_enough_buyers/);
    expect(plan({ buyers: 10, patterns: [] }).labels).toEqual([]);
    expect(() => plan({ patterns: ['card_testing', 'nope'] })).toThrow(/unknown_pattern/);
    expect(() => plan({ merchants: [] })).toThrow(/no_merchants/);
    expect(() => plan({ hasher: null })).toThrow(/hash_key_missing/);
    expect(() => plan({ runId: 'bad id' })).toThrow(/invalid_run_id/);
    expect(() => plan({ atoLinked: [{ ip: 'x' }] })).toThrow(/invalid_ato_linkage/);
  });
});
