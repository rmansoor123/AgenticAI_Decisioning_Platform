// plan K3 Task 3, label wall of the commerce plan: nothing KYA or Payments can read says which checkout belongs to a farm or to
// one of its lookalikes, both are made from the same pools by the same code, and no detection module reaches either file.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { planRun } from '../simulator/plan.js';
import { AMOUNT_RANGES, COMMERCE_LOOKALIKES, FARM_KINDS, PURPOSES } from '../simulator/commerce-world.js';
import { COUNTERPARTY_POOL_SIZE } from '../simulator/catalog.js';
import { counterpartyFor, simRunIdFor } from '../simulator/ids.js';
import { ANCHOR, observedOf } from './helpers/commerce-rows.js';
import { requestsOf } from './helpers/plan-pins.js';

const WORDS = /farm|testing|scalp|abuse|resell|resale|lookalike|busy|household|office|gift_buying|public|launch|group|kiosk|earlier|malicious|benign|normal|cover|dead|"works|label/i;
/** Without the protocol's field `publicKey`, random letters (ids, hashes) and base64 (nonces, signatures, keys): they may spell anything. */
const plain = (v) => JSON.stringify(v).replaceAll('publicKey', '').replace(/\\?"(nonce|principalSignature|x)\\?":\\?"[^"\\]*\\?"/g, '').replace(/[a-p]{10,}|[A-P]{8,}/g, '');
const plan = planRun({ runId: simRunIdFor(2111, ANCHOR), seed: 2111, minutes: 10, commerce: {} });
const own = new Set(plan.labels.filter(l => l.groupId !== undefined).map(l => l.stepId));
const seen = observedOf(plan).filter(o => o.step.payment);
const isFarm = (o) => FARM_KINDS.includes(o.label.kind);
const farms = seen.filter(isFarm); const others = seen.filter(o => !isFarm(o));
const uniq = (xs) => [...new Set(xs)];

describe('what a commerce run sends', () => {
  it('no path, header, body, payment event or name holds a farm or lookalike word', () => {
    const sent = requestsOf(plan).filter(({ step }) => own.has(step.stepId));
    expect(uniq(sent.map(({ step }) => step.kind)).sort()).toEqual(['apply', 'checkout', 'register_agent', 'register_key', 'submit_mandate']);
    for (const { request: r } of sent) expect(WORDS.exec(plain([r.path, Object.keys(r.headers), r.headers['signature-agent'], r.headers['x-kya-sim-run'], r.body?.toString('utf8') ?? null]))?.[0]).toBeUndefined();
    for (const { event, issuer } of seen) expect(WORDS.exec(plain([event, issuer]).replace('"resaleClass"', ''))?.[0]).toBeUndefined();
    for (const k of [...FARM_KINDS, ...COMMERCE_LOOKALIKES]) expect(JSON.stringify([sent.map(({ request }) => request.body?.toString('utf8')), seen.map(o => o.event)])).not.toContain(k);
  });
  it('a step holds no label and no group: they are on the label rows only', () => {
    const groups = uniq(plan.labels.map(l => l.groupId).filter(Boolean));
    expect(groups.length).toBeGreaterThan(30);
    const visible = JSON.stringify([plan.steps, plan.world.principals, plan.world.agents, plan.world.infrastructure]);
    for (const g of groups) expect(visible).not.toContain(g);
    expect(WORDS.exec(plain(plan.steps.filter(s => own.has(s.stepId))))?.[0]).toBeUndefined();
  });
  it('every checkout has one set of fields; the promo code is the only optional one, on both sides, with one shape', () => {
    const shape = (list) => uniq(list.map(o => Object.keys(o.step).filter(k => k !== 'promoCode').join())).sort();
    expect(shape(farms)).toEqual(shape(others));
    expect(shape(farms)).toHaveLength(1);
    for (const list of [farms, others]) {
      const codes = list.map(o => o.step.promoCode).filter(Boolean);
      expect(codes.length).toBeGreaterThan(5);
      expect(codes.length).toBeLessThan(list.length);
      for (const c of codes) expect(c).toMatch(/^prm_[a-p]{16}$/);
    }
    const eventShape = (list) => uniq(list.map(o => JSON.stringify(o.event, (k, v) => (v && typeof v === 'object' ? v : typeof v)))).sort();
    expect(eventShape(farms)).toEqual(eventShape(others));
  });
  it('ordinals do not follow the order in which groups were made', () => {
    // the mean position of farm values among all is near the middle, not at an end
    for (const [name, of] of [['principal', o => o.step.principal], ['instrument', o => o.step.payment.instrument], ['device', o => o.step.payment.device], ['destination', o => o.step.payment.destination]]) {
      const all = uniq(seen.map(of)).sort((a, b) => a - b);
      const at = uniq(farms.map(of)).map(v => all.indexOf(v) / (all.length - 1));
      const mean = at.reduce((a, b) => a + b, 0) / at.length;
      expect(mean, name).toBeGreaterThan(0.25); expect(mean, name).toBeLessThan(0.75);
    }
  });
});

describe('shared pools', () => {
  it('amounts of both classes come from the same ranges and are whole or not on both sides', () => {
    const [lo, hi] = [Math.min(...Object.values(AMOUNT_RANGES).flat()), Math.max(...Object.values(AMOUNT_RANGES).flat())];
    for (const list of [farms, others]) {
      const cents = list.map(o => o.step.amountCents);
      expect(Math.min(...cents)).toBeGreaterThanOrEqual(lo); expect(Math.max(...cents)).toBeLessThanOrEqual(hi);
      const whole = cents.filter(c => c % 100 === 0).length / cents.length;
      expect(whole).toBeGreaterThan(0.3); expect(whole).toBeLessThan(0.7);
      for (const [a, b] of Object.values(AMOUNT_RANGES)) expect(cents.some(c => c >= a && c <= b)).toBe(true);
    }
  });
  it('counterparties, categories, purposes, issuer ranges and arrival times of a farm occur among the others too', () => {
    const shops = new Set(Array.from({ length: COUNTERPARTY_POOL_SIZE }, (_, i) => counterpartyFor(i)));
    expect(seen.every(o => shops.has(o.step.counterparty))).toBe(true);
    for (const of of [o => o.step.category, o => o.event.card.bin, o => plan.world.agents[o.step.agent].purpose]) {
      const elsewhere = new Set(others.map(of));
      expect(uniq(farms.map(of)).filter(v => !elsewhere.has(v))).toEqual([]);
    }
    expect(seen.every(o => PURPOSES.includes(plan.world.agents[o.step.agent].purpose))).toBe(true);
    for (const list of [farms, others]) expect(uniq(list.map(o => o.step.atMs % 1000)).length).toBeGreaterThan(list.length * 0.6);   // each arrival its own sub-second part
  });
  it('mandates leave room, in the same proportions', () => {
    const mandates = new Map(plan.world.principals.flatMap(p => p.mandates).map(m => [m.key, m]));
    const spent = new Map();
    for (const o of plan.steps.filter(s => s.payment)) spent.set(o.mandate, (spent.get(o.mandate) ?? 0) + o.amountCents);
    for (const [key, cents] of spent) expect(cents).toBeLessThanOrEqual(mandates.get(key).cumulativeCapCents);
    const share = (list) => { const m = uniq(list.map(o => o.step.mandate)); return m.filter(k => mandates.get(k).categories).length / m.length; };
    for (const list of [farms, others]) { expect(share(list)).toBeGreaterThan(0.35); expect(share(list)).toBeLessThan(0.85); }
  });
});

describe('imports', () => {
  const SIM = path.join(BACKEND, 'services/kya/simulator');
  const NEW = ['commerce-world.js', 'farm-plan.js'].map(f => path.join(SIM, f));
  const closure = (entry) => {
    const reached = new Set();
    const visit = (f) => {
      if (reached.has(f) || !existsSync(f)) return;
      reached.add(f);
      for (const spec of findImports(readFileSync(f, 'utf8'))) { const to = resolveImport(f, spec); if (to) visit(/\.(js|json)$/.test(to) ? to : `${to}.js`); }
    };
    visit(entry);
    return reached;
  };
  it('no detection module reaches the commerce files, directly or through others', () => {
    const entries = [...listSourceFiles(path.join(BACKEND, 'services/kya'), { exclude: [SIM] }), ...listSourceFiles(path.join(BACKEND, 'agents/core/agent-identity')), ...listSourceFiles(path.join(BACKEND, 'services/payments')), ...listSourceFiles(path.join(BACKEND, 'agents/core/payment-risk'))].filter(f => f.endsWith('.js'));
    expect(entries.length).toBeGreaterThan(80);
    for (const e of entries) expect([...closure(e)].filter(f => f.startsWith(SIM + path.sep)), path.relative(BACKEND, e)).toEqual([]);
  });
  it('the commerce files read no rule: no config, no feature or farm module, no evaluation code but the seeded generator', () => {
    for (const f of NEW) {
      const reached = [...closure(f)].map(x => path.relative(BACKEND, x));
      expect(reached.length).toBeGreaterThan(2);
      expect(reached.filter(x => /config\/|behaviour|farm-detect|reputation|hijack/.test(x))).toEqual([]);
      expect(reached.filter(x => x.startsWith('evaluation/'))).toEqual(['evaluation/safety/classifier/augment.js']);
      expect(readFileSync(f, 'utf8')).not.toMatch(/kya-(behaviour|farm)-v1/);
    }
  });
});
