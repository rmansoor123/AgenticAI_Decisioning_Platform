// plan K1 Task 12 (R10, ruling 19): the label wall on the wire — no emitted request (path, headers, body) carries label
// vocabulary, the run tag is the same on benign and attack requests, ids are hash-derived, no private key material leaves.
import { describe, it, expect } from 'vitest';
import { planRun } from '../simulator/plan.js';
import { planK2Run } from '../simulator/plan-k2.js';
import { createRunContext, requestFor } from '../simulator/runner.js';
import { simRunIdFor } from '../simulator/ids.js';
import { OPERATOR_ID_RE, AGENT_ID_RE } from '../constants.js';

const START = Date.parse('2026-12-21T12:00:00.000Z');
const RUN = simRunIdFor(9311, START);
const plan = planRun({ runId: RUN, seed: 9311 });
const LABEL_WORDS = /attack|benign|malicious|sloppy|lookalike|declined|forg|impersonat|keyid_swap|wrong_key|replay|skew|confusion|smuggl|oversize|unregistered|high_volume|gift_purchase|mandate_edit|spare|short_key|rotated_out|expired_key|revoked_key|variant/i;
/** Every request of the plan as it would be sent, with a mandate id for every mandate. */
function emit(p) {
  const ctx = createRunContext(p);
  for (const s of p.steps.filter(x => x.kind === 'submit_mandate')) ctx.mandateIds.set(s.mandate, 'KMD-AAAAAAAAAAAAAAAA');
  const emitted = [];
  for (const s of p.steps) {
    const r = requestFor(s, ctx, { origin: 'http://localhost:3001', nowMs: START + s.atMs, toTime: (at) => START + at });
    if (r && !r.skipped && s.kind !== 'replay') { emitted.push({ s, r }); ctx.sent.set(s.stepId, r); }
  }
  return { ctx, emitted };
}
const { ctx, emitted } = emit(plan);
const json = (r) => (r.body ? JSON.parse(r.body.toString()) : null);

describe('simulator leakage', () => {
  it('label wall: no emitted request (path, headers, body) carries label vocabulary; ids are hash-derived', () => {
    expect(emitted.length).toBeGreaterThan(300);
    for (const { r } of emitted) {
      const text = JSON.stringify({ path: r.path, headers: r.headers, body: r.body ? r.body.toString() : null });
      expect(LABEL_WORDS.test(text), text.slice(0, 200)).toBe(false);
      expect(r.headers['x-kya-sim-run']).toBe(RUN);   // the same tag on benign and attack requests alike
      expect(text).not.toMatch(/"d":|PRIVATE KEY/);
    }
    for (let i = 0; i < plan.world.operators.length; i++) expect(OPERATOR_ID_RE.test(ctx.operatorIdOf(i))).toBe(true);
    for (let i = 0; i < plan.world.agents.length; i++) expect(AGENT_ID_RE.test(ctx.agentIdOf(i))).toBe(true);
  });
  it('N24: every checkout, attacks included, has one reference pattern, one set of fields, a mandate and a counterparty of the plan', () => {
    const checkouts = emitted.filter(({ r }) => r.path.endsWith('/checkout'));
    expect(checkouts.filter(({ s }) => s.kind === 'checkout_raw').map(({ s }) => s.variant).sort()).toEqual(['component_mismatch', 'component_mismatch', 'oversize_body', 'oversize_body']);
    const refs = new Set();
    for (const { s, r } of checkouts) {
      const body = json(r);
      expect(body.checkoutRef).toMatch(/^cr_[a-p]{16}$/);
      refs.add(body.checkoutRef);
      const { pad, ...fields } = body;
      expect(pad === undefined, s.variant).toBe(s.variant !== 'oversize_body');   // what that attack is
      expect(fields).toEqual({ mandateId: 'KMD-AAAAAAAAAAAAAAAA', checkoutRef: s.checkoutRef, amountCents: s.amountCents, currency: s.currency, counterparty: s.counterparty, category: s.category });
      expect(fields.counterparty).toMatch(/^SLR-[A-P]{8}$/);
    }
    expect(refs.size).toBe(checkouts.length);
  });
  it('a checkout whose mandate was never created is skipped, attacks included', () => {
    for (const kind of ['checkout', 'checkout_raw']) {
      const step = plan.steps.find(s => s.kind === kind);
      expect(requestFor(step, createRunContext(plan), { origin: 'http://localhost:3001', nowMs: START, toTime: (at) => START + at })).toEqual({ skipped: 'mandate_missing' });
    }
  });
  it('forged signatures and smuggled nonces are distinct within a run, full length, and shaped like the real ones', () => {
    const many = emit(planRun({ runId: RUN, seed: 9311, attacksPerKind: 12 })).emitted;
    const of = (variant) => many.filter(({ s }) => s.variant === variant).map(({ r }) => r);
    const forged = of('forged_signature');
    expect(forged).toHaveLength(12);
    expect(new Set(forged.map(r => r.path)).size).toBeLessThan(12);   // the same path more than once
    const bytes = forged.map(r => Buffer.from(/^sig1=:(.+):$/.exec(r.headers.signature)[1], 'base64'));
    for (const b of bytes) { expect(b).toHaveLength(64); expect(b.subarray(32).equals(Buffer.alloc(32))).toBe(false); }
    expect(new Set(bytes.map(b => b.toString('hex'))).size).toBe(12);
    const nonceOf = (line) => /nonce="([^"]+)"/.exec(line)[1];
    const smuggled = of('header_smuggling').map(r => r.headers['signature-input']);
    for (const [real, extra] of smuggled) {
      expect(extra.replace(nonceOf(extra), nonceOf(real))).toBe(real);
      expect(nonceOf(extra)).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect(nonceOf(real)).toMatch(/^[A-Za-z0-9_-]{24}$/);
    }
    expect(new Set(smuggled.flat().map(nonceOf)).size).toBe(24);
  });
  it('K2: no request of a K2 plan carries label vocabulary; a burst id never leaves; requests of one kind have one set of fields', () => {
    const k2 = planK2Run({ runId: RUN, seed: 9311 });
    const sent = emit(k2).emitted;
    const WORDS = new RegExp(`${LABEL_WORDS.source}|abuse|redirect|race|burst|imperative|quoted|injected|lookalike|expired|k2`, 'i');
    const shapes = new Map();
    for (const { r } of sent) {
      const body = json(r);
      const { mandate: _m, ...rest } = body ?? {};
      expect(WORDS.exec(JSON.stringify({ path: r.path, headers: { ...r.headers, signature: null, 'signature-input': null, 'content-digest': null }, body: rest }).replace(/"(nonce|principalSignature|x|kid)":"[^"]*"/g, ''))?.[0]).toBeUndefined();
      const route = r.path.split('/').at(-1);
      if (['browse', 'mandates'].includes(route)) shapes.set(route, (shapes.get(route) ?? new Set()).add(Object.keys(body).join()));
    }
    expect(Object.fromEntries([...shapes].map(([k, v]) => [k, [...v]]))).toEqual({ browse: ['pageIds'], mandates: ['mandate,principalSignature'] });
  });
});
