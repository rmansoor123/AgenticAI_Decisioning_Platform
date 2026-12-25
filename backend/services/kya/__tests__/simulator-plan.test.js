// plan K1 Task 11 (R10): the seeded plan — deterministic, every K1 attack at least twice, not degenerate and set up to be refused
// for the reason it tests, every lookalike present, benign shopping inside every cap, and nothing in the emitted fields or the
// timing that separates attacks from benign traffic. Smoke seeds only.
import { describe, it, expect } from 'vitest';
import { sign, verify } from 'crypto';
import { planRun, buildWorld, ATTACKS, LOOKALIKES, EXPECTED, EXPECTED_CODE, PLAN_DEFAULTS, expectedOf, expectedCodeOf, meetsExpectedCode } from '../simulator/plan.js';
import { simRunIdFor, principalIdFor, agentRefFor, checkoutRefFor, counterpartyFor, nonceFor, stepIdFor, MAX_SEED } from '../simulator/ids.js';
import { deriveKeyPair } from '../simulator/keys.js';
import { APPLICATIONS, CATEGORY_POOL } from '../simulator/catalog.js';
import { FLOOR_SEEDS, isReservedSeed } from '../simulator/seed-rules.js';
import { GroundTruthStore, GROUND_TRUTH_TABLE, GROUND_TRUTH_PK, labelIdFor } from '../simulator/ground-truth-store.js';
import { SIM_RUN_ID_RE, CATEGORIES, AGENT_PURPOSES, CURRENCIES } from '../constants.js';
import { KYA_TABLES } from '../tables.js';
import { CLIENT_REF_RE } from '../ids.js';
import { PRINCIPAL_ID_RE } from '../principals.js';
import { RESPONSE_ONLY_CODES } from '../ingress.js';
import { loadKybData, runKyb } from '../kyb.js';
import { classOf } from '../../../agents/core/agent-identity/reason-codes.js';
import { NONCE_RE, WINDOW } from '../../../agents/core/agent-identity/signature-base.js';
import { publicKeyObjectOf, jwkThumbprint } from '../../../agents/core/agent-identity/jwk.js';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';

const ANCHOR = Date.parse('2026-12-21T12:00:00.000Z');
const S = 1000;
const runOf = (seed) => simRunIdFor(seed, ANCHOR);
const RUN = runOf(9311);
const plan = planRun({ runId: RUN, seed: 9311 });
const SEEDS = Array.from({ length: 60 }, (_, i) => 9311 + i);
const wide = SEEDS.map(seed => planRun({ runId: runOf(seed), seed }));
/** Every combination that moves the rotation, expiry and skew edges: the shortest window and the speeds where whole seconds matter. */
const edge = SEEDS.slice(0, 20).flatMap(seed => [[10, 1], [10, 30], [20, 10], [20, 29], [20, 30]].map(([minutes, speed]) => planRun({ runId: runOf(seed), seed, minutes, speed })));
const labelsOf = (p) => new Map(p.labels.map(l => [l.stepId, l]));
const roleOf = (p, agent) => p.world.operators[p.world.agents[agent].operator].role;
const labelled = (plans) => plans.flatMap(p => { const by = labelsOf(p); return p.steps.filter(s => by.has(s.stepId)).map(s => ({ p, s, l: by.get(s.stepId) })); });
const share = (list, test) => list.filter(test).length / list.length;

describe('simulator plan', () => {
  it('run ids are digit-safe and match the cleanup grammar', () => {
    expect(RUN).toBe('KSIM-9311_20261221T1200');
    expect(SIM_RUN_ID_RE.test(simRunIdFor(MAX_SEED, ANCHOR))).toBe(true);
    for (const bad of [MAX_SEED + 1, -1, 1.5, undefined]) expect(() => simRunIdFor(bad, ANCHOR)).toThrow(/seed_out_of_range/);
  });
  it('ids fit the production grammars and a missing part throws', () => {
    expect(principalIdFor(RUN, 0)).toMatch(PRINCIPAL_ID_RE);
    for (const ref of [agentRefFor(RUN, 1), checkoutRefFor(RUN, 1)]) expect(ref).toMatch(CLIENT_REF_RE);
    expect(nonceFor(RUN, 1)).toMatch(NONCE_RE);
    expect(nonceFor(RUN, 1, 'mandate')).not.toBe(nonceFor(RUN, 1));
    expect(stepIdFor(123)).toBe('S-000123');
    for (const f of [() => principalIdFor(undefined, 0), () => agentRefFor(RUN), () => checkoutRefFor('', 1), () => counterpartyFor(), () => nonceFor(RUN), () => stepIdFor(), () => planRun({ seed: 9311 }), () => deriveKeyPair(RUN), () => deriveKeyPair('', 'x')]) expect(f).toThrow(/id_seed_invalid/);
  });
  it('keys: deterministic per run and label, usable, and the private half does not serialise', () => {
    const k = deriveKeyPair(RUN, 'op:0:root');
    expect(deriveKeyPair(RUN, 'op:0:root').keyid).toBe(k.keyid);
    expect(new Set([k.keyid, deriveKeyPair(RUN, 'op:1:root').keyid, deriveKeyPair(runOf(9312), 'op:0:root').keyid]).size).toBe(3);
    expect(k.keyid).toBe(jwkThumbprint(k.publicJwk));
    expect(verify(null, Buffer.from('m'), publicKeyObjectOf(k.publicJwk), sign(null, Buffer.from('m'), k.privateKey))).toBe(true);
    expect(Object.isFrozen(k)).toBe(true);
    expect(JSON.stringify(k)).not.toMatch(/"d"|PRIVATE/);
    expect(JSON.stringify(plan)).not.toMatch(/"d":|PRIVATE|privateKey/);
  });
  it('the catalogue groups are what the real KYB says about them', () => {
    const data = loadKybData();
    for (const [group, want] of [['clean', 'approve'], ['review', 'review'], ['decline', 'decline']]) for (const a of APPLICATIONS[group]) expect(runKyb(a, { data, nowMs: ANCHOR }).recommendation, a.legalName).toBe(want);
    expect(CATEGORY_POOL.every(c => CATEGORIES.includes(c))).toBe(true);
  });
  it('is deterministic per seed and differs across seeds', () => {
    expect(JSON.stringify(planRun({ runId: RUN, seed: 9311 }))).toBe(JSON.stringify(plan));
    expect(JSON.stringify(planRun({ runId: RUN, seed: 9312 }).steps)).not.toBe(JSON.stringify(plan.steps));
  });
  it('refuses speeds outside 1-30, other lengths and a world too small for its attacks', () => {
    for (const speed of [0, 31, 60, 1.5, '10', NaN]) expect(() => planRun({ runId: RUN, seed: 9311, speed }), String(speed)).toThrow(/speed_out_of_range/);
    for (const speed of [1, 30]) expect(planRun({ runId: RUN, seed: 9311, speed }).speed).toBe(speed);
    for (const minutes of [9, 121, 10.5]) expect(() => planRun({ runId: RUN, seed: 9311, minutes })).toThrow(/minutes_out_of_range/);
    expect(() => buildWorld({ runId: RUN, seed: 9311, ...PLAN_DEFAULTS, benign: 14 })).toThrow(/world_too_large/);
    expect(() => planRun({ runId: RUN, seed: 9311, benign: 1 })).toThrow(/world_too_small/);
    for (const attacksPerKind of [0, 1, 2.5, '2', NaN]) expect(() => planRun({ runId: RUN, seed: 9311, attacksPerKind }), String(attacksPerKind)).toThrow(/attacks_per_kind_out_of_range/);
    expect(planRun({ runId: RUN, seed: 9311, attacksPerKind: 3 }).counts.attacks).toBe(3 * ATTACKS.length);
    expect(() => planRun({ runId: RUN, seed: 9311, principals: 0 })).toThrow(/world_too_small/);
  });
  it('every K1 attack at least twice; every lookalike present; steps ordered in time, inside the window', () => {
    for (const p of [...wide, ...edge]) {
      const n = (cls, kind) => p.labels.filter(l => l.class === cls && l.kind === kind).length;
      for (const a of ATTACKS) expect(n('attack', a), a).toBeGreaterThanOrEqual(2);
      for (const k of LOOKALIKES) expect(n('benign', k), `${p.seed} ${k}`).toBeGreaterThanOrEqual(1);
      expect(p.steps.every((s, i) => i === 0 || p.steps[i - 1].atMs <= s.atMs)).toBe(true);
      expect(p.steps.at(-1).atMs).toBeLessThan(p.windowMs);
      expect(new Set(p.steps.map(s => s.stepId)).size).toBe(p.steps.length);
      expect(p.labels.every(l => p.steps.some(s => s.stepId === l.stepId))).toBe(true);
    }
  });
  it('the world uses the production vocabularies', () => {
    for (const p of wide) {
      for (const a of p.world.agents) { expect(AGENT_PURPOSES).toContain(a.purpose); expect(a.categories.every(c => CATEGORIES.includes(c))).toBe(true); }
      for (const m of p.world.principals.flatMap(x => x.mandates)) expect(CURRENCIES).toContain(m.currency);
    }
  });
});

describe('simulator attacks are what their label says', () => {
  it('the expected class and code of every attack, by value, and from the real catalogue', () => {
    expect(EXPECTED).toEqual({ unregistered_agent: 'unverified', oversize_body: 'refused' });
    expect(EXPECTED_CODE).toEqual({
      forged_signature: 'signature_invalid', wrong_key: 'signature_invalid', impersonation: 'signature_invalid', keyid_swap: 'signature_invalid',
      revoked_key: 'key_revoked', expired_key: 'key_expired', rotated_out_key: 'key_rotated_out', replay: 'replay',
      clock_skew: { past: 'created_too_old', future: 'created_in_future' }, unregistered_agent: 'unknown_key', alg_confusion: 'alg_unsupported',
      component_mismatch: 'components_invalid', header_smuggling: 'header_duplicated', oversize_body: 'body_too_large'
    });
    expect(Object.keys(EXPECTED_CODE).sort()).toEqual([...ATTACKS].sort());
    for (const a of ATTACKS) for (const skewSec of [-120, 30]) {
      const code = expectedCodeOf({ variant: a, skewSec });
      if (expectedOf(a) === 'refused') expect(RESPONSE_ONLY_CODES, a).toContain(code);
      else expect(classOf(code), `${a} ${code}`).toBe(expectedOf(a));
    }
    expect(expectedCodeOf({ variant: 'clock_skew', skewSec: -120 })).toBe('created_too_old');
    expect(expectedCodeOf({ variant: 'clock_skew', skewSec: 30 })).toBe('created_in_future');
    for (const variant of ['nope', 'constructor', undefined]) expect(() => expectedCodeOf({ variant })).toThrow(/attack_unknown/);
    for (const skewSec of [0, undefined, NaN]) expect(() => expectedCodeOf({ variant: 'clock_skew', skewSec })).toThrow(/skew_invalid/);
  });
  it('an expected code is met only by that whole code in a list', () => {
    expect(meetsExpectedCode({ expectedCode: 'created_too_old' }, ['created_too_old', 'signature_expired'])).toBe(true);
    expect(meetsExpectedCode({ expectedCode: 'created_too_old' }, ['created_in_future'])).toBe(false);
    expect(meetsExpectedCode({ expectedCode: 'replay' }, ['replay_check_unavailable'])).toBe(false);
    for (const codes of ['replay', 'replay_check_unavailable', null, undefined]) expect(meetsExpectedCode({ expectedCode: 'replay' }, codes)).toBe(false);
    for (const label of [{}, null, { expectedCode: null }]) expect(meetsExpectedCode(label, [undefined, null, 'replay'])).toBe(false);
  });
  it('every attack step has exactly the shape its label names (nothing missing, renamed or added)', () => {
    const PURCHASE = ['principal', 'mandate', 'amountCents', 'currency', 'counterparty', 'category', 'checkoutRef', 'skewSec'];
    const EXTRA = { wrong_key: ['signWith'], impersonation: ['signWith'], keyid_swap: ['swapTo'], unregistered_agent: ['unregistered'], clock_skew: ['skewSec'] };
    const RAW = ['component_mismatch', 'oversize_body'];
    for (const p of [...wide, ...edge]) {
      const by = labelsOf(p);
      const mains = new Set(p.steps.filter(s => s.kind === 'register_key' && s.key.endsWith(':k1')).map(s => s.key));
      const known = new Set(p.steps.flatMap(s => (s.kind === 'register_key' ? [s.key] : s.kind === 'rotate_key' ? [s.from, s.to] : [])));
      const rotate = p.steps.find(s => s.kind === 'rotate_key'); const revoke = p.steps.find(s => s.kind === 'revoke_key');
      const short = p.steps.find(s => s.kind === 'register_key' && s.key.endsWith(':kt'));
      const holders = { revoked_key: revoke, expired_key: short, rotated_out_key: { agent: rotate.agent, key: rotate.from } };
      const attacks = p.steps.filter(s => s.variant !== undefined);
      expect(attacks.map(s => s.stepId).sort()).toEqual(p.labels.filter(l => l.class === 'attack').map(l => l.stepId).sort());
      const directions = [];
      for (const s of attacks) {
        const v = s.variant; const l = by.get(s.stepId); const own = `ag:${s.agent}:k1`; const at = `${p.seed} ${s.stepId} ${v}`;
        expect(l, at).toEqual({ stepId: s.stepId, class: 'attack', kind: v, expectedCode: expectedCodeOf(s), ...(v === 'rotated_out_key' ? { afterStep: rotate.stepId } : {}) });
        if (v === 'replay') { expect(Object.keys(s).sort(), at).toEqual(['atMs', 'kind', 'of', 'stepId', 'variant']); expect(s.kind).toBe('replay'); continue; }
        expect(v === 'unregistered_agent' ? ['whoami'] : RAW.includes(v) ? ['checkout_raw'] : ['checkout', 'whoami'], at).toContain(s.kind);
        const keys = ['stepId', 'atMs', 'kind', 'variant', 'agent', 'key', ...(s.kind === 'whoami' ? [] : PURCHASE), ...(EXTRA[v] ?? [])];
        expect(Object.keys(s).sort(), at).toEqual([...new Set(keys)].sort());
        if (v !== 'clock_skew') expect(s.skewSec ?? 0, at).toBe(0);
        if (holders[v]) { expect([s.agent, s.key], at).toEqual([holders[v].agent, holders[v].key]); continue; }
        if (v === 'unregistered_agent') { expect(s.unregistered).toBe(true); expect(s.key, at).toMatch(/^stranger:\d+$/); expect(known.has(s.key)).toBe(false); expect(roleOf(p, s.agent)).toBe('malicious_declined'); continue; }
        // the rest sign for a benign agent that never rotates, naming its own registered main key
        expect(s.key, at).toBe(own); expect(mains.has(own)).toBe(true); expect(roleOf(p, s.agent)).toBe('benign'); expect(s.agent).not.toBe(rotate.agent);
        if (v === 'wrong_key') { expect(s.signWith, at).toBe(`ag:${s.agent}:kt`); expect(known.has(s.signWith)).toBe(true); }
        if (v === 'impersonation') { expect(s.signWith, at).toMatch(/^attacker:\d+$/); expect(known.has(s.signWith)).toBe(false); }
        if (v === 'keyid_swap') {
          expect(mains.has(s.swapTo), at).toBe(true); expect(s.swapTo).not.toBe(s.key); expect(s.swapTo).not.toBe(rotate.from);
          expect(roleOf(p, Number(s.swapTo.split(':')[1]))).toBe('benign');
        }
        if (v === 'clock_skew') { expect([-120, 30], at).toContain(s.skewSec); directions.push(l.expectedCode); }
      }
      expect(directions.sort()).toEqual(['created_in_future', 'created_too_old']);
      for (const v of ['unregistered_agent', 'impersonation']) expect(new Set(attacks.filter(s => s.variant === v).map(s => s.signWith ?? s.key)).size).toBe(2);
    }
  });
  it('a replay repeats a benign checkout that is still inside its signature window; no source is used twice', () => {
    for (const p of [...wide, ...edge]) {
      const by = labelsOf(p);
      const replays = p.steps.filter(s => s.kind === 'replay');
      expect(new Set(replays.map(r => r.of)).size).toBe(replays.length);
      for (const r of replays) {
        const src = p.steps.find(s => s.stepId === r.of);
        expect(src.kind).toBe('checkout');
        expect(by.get(src.stepId).class).toBe('benign');
        expect(src.skewSec).toBeGreaterThanOrEqual(0);
        expect(r.atMs - src.atMs).toBeGreaterThan(0);
        expect(r.atMs - src.atMs).toBeLessThan((WINDOW.pastSec - 5) * S);
      }
    }
  });
  it('dead keys are dead with real seconds to spare at every speed (created is a whole second, an overlap is rounded up)', () => {
    for (const p of [...wide, ...edge]) {
      const rotate = p.steps.find(s => s.kind === 'rotate_key'); const revoke = p.steps.find(s => s.kind === 'revoke_key');
      const short = p.steps.find(s => s.kind === 'register_key' && s.key.endsWith(':kt'));
      const real = (from, to) => (to - from) / p.speed;
      for (const s of p.steps.filter(x => x.variant)) {
        if (s.variant === 'rotated_out_key') { expect(s.key).toBe(rotate.from); expect(real(rotate.atMs + rotate.overlapMs, s.atMs)).toBeGreaterThanOrEqual(2.5 * S); }
        if (s.variant === 'expired_key') { expect(s.key).toBe(short.key); expect(real(short.atMs + short.validForMs, s.atMs)).toBeGreaterThanOrEqual(2 * S); }
        if (s.variant === 'revoked_key') { expect(s.key).toBe(revoke.key); expect(real(revoke.atMs, s.atMs)).toBeGreaterThanOrEqual(2.5 * S); }
      }
    }
  });
});

describe('simulator benign traffic is valid', () => {
  it('every purchase uses a live mandate of its agent, inside its scope and caps (mandate abuse is K2)', () => {
    for (const p of [...wide, ...edge]) {
      const mandates = new Map(p.world.principals.flatMap(x => x.mandates.map(m => [m.key, { ...m, principal: x.ordinal }])));
      const at = (kind, key) => p.steps.find(s => s.kind === kind && s.mandate === key)?.atMs;
      const spent = new Map();
      for (const s of p.steps.filter(x => x.kind === 'checkout' || x.kind === 'checkout_raw')) {
        const m = mandates.get(s.mandate);
        expect(m).toMatchObject({ agent: s.agent, principal: s.principal, currency: s.currency });
        expect(s.amountCents).toBeGreaterThanOrEqual(100);
        expect(s.amountCents).toBeLessThanOrEqual(m.perPurchaseCapCents);
        if (m.counterparties) expect(m.counterparties).toContain(s.counterparty);
        if (m.categories) expect(m.categories).toContain(s.category);
        expect(at('submit_mandate', s.mandate)).toBeLessThan(s.atMs);
        expect(at('revoke_mandate', s.mandate) ?? Infinity).toBeGreaterThan(s.atMs);
        if (!s.variant) spent.set(s.mandate, (spent.get(s.mandate) || 0) + s.amountCents);
      }
      for (const [k, v] of spent) expect(v).toBeLessThanOrEqual(mandates.get(k).cumulativeCapCents);
    }
  });
  it('every non-attack key is valid when it signs, also with a skewed clock at a compressed speed', () => {
    for (const p of [...wide, ...edge]) {
      const rotate = p.steps.find(s => s.kind === 'rotate_key'); const revoke = p.steps.find(s => s.kind === 'revoke_key');
      const from = new Map(p.steps.filter(s => s.kind === 'register_key').map(s => [s.key, s.atMs]));
      const to = new Map(p.steps.filter(s => s.kind === 'register_key').map(s => [s.key, s.atMs + s.validForMs]));
      from.set(rotate.to, rotate.atMs); to.set(rotate.from, rotate.atMs + rotate.overlapMs); to.set(revoke.key, revoke.atMs);
      for (const s of p.steps.filter(x => !x.variant && ['checkout', 'whoami', 'submit_mandate'].includes(x.kind))) {
        const skewMs = (s.skewSec ?? 0) * S;
        expect(s.atMs / p.speed + skewMs, s.stepId).toBeGreaterThanOrEqual(from.get(s.key) / p.speed);
        expect(s.atMs / p.speed + skewMs, s.stepId).toBeLessThan((to.get(s.key) ?? Infinity) / p.speed);
        if (s.skewSec) expect(s.skewSec > -WINDOW.pastSec + 5 && s.skewSec < WINDOW.futureSec).toBe(true);
      }
    }
  });
  it('a lookalike is labelled by what it does, and never on a malicious operator', () => {
    for (const { p, s, l } of labelled(wide)) {
      if (l.class === 'attack' || s.agent === undefined) continue;
      expect(l.class, `${p.seed} ${s.stepId}`).toBe(/^malicious/.test(roleOf(p, s.agent)) ? 'malicious_operator' : 'benign');
      const agent = p.world.agents[s.agent];
      if (l.kind === 'gift_purchase') expect(agent.categories).not.toContain(s.category);
      if (l.kind === 'clock_skew_inside') expect(s.skewSec).not.toBe(0);
      if (l.kind === 'high_volume') expect(agent.highVolume).toBe(true);
      const rotate = p.steps.find(x => x.kind === 'rotate_key');
      if (l.kind === 'normal' && ['checkout', 'whoami'].includes(s.kind)) {
        expect(agent.highVolume).toBe(false);
        expect(s.key === rotate.from && s.atMs >= rotate.atMs).toBe(false);
        expect(s.skewSec ?? 0).toBe(0);
        if (s.kind === 'checkout') expect(agent.categories).toContain(s.category);
      }
    }
  });
});

describe('simulator leaves no trace of the label', () => {
  const all = labelled(wide);
  const attack = all.filter(x => x.l.class === 'attack');
  const other = all.filter(x => x.l.class !== 'attack');
  it('sub-second arrival times are alike (N20)', () => {
    expect(attack.length).toBeGreaterThan(1000);
    for (const grid of [1000, 100]) {
      const [a, o] = [attack, other].map(list => share(list, x => x.s.atMs % grid === 0));
      expect(Math.abs(a - o), `grid ${grid}`).toBeLessThan(0.02);
      expect(o).toBeLessThan(0.02);
    }
    for (let d = 0; d < 10; d++) { const [a, o] = [attack, other].map(list => share(list, x => Math.floor((x.s.atMs % 1000) / 100) === d)); expect(Math.abs(a - o), `decile ${d}`).toBeLessThan(0.05); }
  });
  it('the route does not name an attack: checkouts and status calls are mixed alike', () => {
    const shopping = (list) => list.filter(x => ['whoami', 'checkout', 'checkout_raw', 'replay'].includes(x.s.kind));
    const [a, o] = [attack, other].map(list => share(shopping(list), x => x.s.kind === 'whoami'));
    expect(Math.abs(a - o)).toBeLessThan(0.08);
  });
  it('gift purchases do not mark benign traffic: attacks buy outside the usual categories as often', () => {
    const buys = (list) => list.filter(x => ['checkout', 'checkout_raw'].includes(x.s.kind));
    const [a, o] = [attack, other].map(list => share(buys(list), x => !x.p.world.agents[x.s.agent].categories.includes(x.s.category)));
    expect(o).toBeGreaterThan(0.04);
    expect(Math.abs(a - o)).toBeLessThan(0.04);
  });
  it('the first possible gift is always taken (needGift)', () => {
    for (const p of wide) {
      const mandates = new Map(p.world.principals.flatMap(x => x.mandates.map(m => [m.key, m])));
      const by = labelsOf(p);
      // the shopping loop's own order (stepId): the first checkout of an ordinary shopper on a mandate that allows a gift
      const first = [...p.steps].sort((a, b) => a.stepId.localeCompare(b.stepId)).find(s => s.kind === 'checkout' && by.get(s.stepId).class === 'benign' && !p.world.agents[s.agent].highVolume && mandates.get(s.mandate).counterparties);
      expect([p.seed, by.get(first.stepId).kind]).toEqual([p.seed, 'gift_purchase']);
      expect(p.world.agents[first.agent].categories).not.toContain(first.category);
    }
  });
  it('the time in the window does not mark attacks: those that need no earlier event arrive like benign shopping', () => {
    const late = ['revoked_key', 'expired_key', 'rotated_out_key'];   // only possible after the key's end
    const from = 120 * S;
    const place = (x) => (x.s.atMs - from) / (x.p.windowMs - from);
    const free = attack.filter(x => !late.includes(x.l.kind));
    const shopping = other.filter(x => ['whoami', 'checkout'].includes(x.s.kind));
    expect(free.every(x => place(x) >= 0 && place(x) < 1)).toBe(true);
    for (let d = 0; d < 10; d++) { const [a, o] = [free, shopping].map(list => share(list, x => Math.floor(place(x) * 10) === d)); expect(Math.abs(a - o), `tenth ${d}`).toBeLessThan(0.04); }
    for (const kind of late) expect(attack.some(x => x.l.kind === kind && place(x) > 0.95), kind).toBe(true);
  });
  it('one checkout reference format, unique in a run, never carrying the step number or a label word', () => {
    for (const p of wide) {
      const refs = p.steps.filter(s => s.checkoutRef).map(s => s.checkoutRef);
      expect(refs.every(r => /^cr_[a-p]{16}$/.test(r))).toBe(true);
      expect(new Set(refs).size).toBe(refs.length);
      expect(p.steps.filter(s => s.kind === 'checkout_raw').every(s => s.checkoutRef && s.mandate)).toBe(true);
    }
  });
});

describe('seed rules and ground truth', () => {
  it('reserved ranges', () => {
    expect(FLOOR_SEEDS).toEqual([3011, 3012, 3013, 3014, 3015, 3016]);
    for (const s of [3101, 3106, 3201, 3999]) expect(isReservedSeed(s)).toBe(true);
    for (const s of [3011, 3100, 3107, 3200, 4000, 9311]) expect(isReservedSeed(s)).toBe(false);
  });
  it('writes one labelled row per step with the outcome of that step, and reads a run back', async () => {
    const db = fakeQueryDb();
    const store = new GroundTruthStore({ getDb: () => db });
    const labels = [{ stepId: 'S-000001', class: 'attack', kind: 'replay', expectedCode: 'replay', afterStep: 'S-000002' }, { stepId: 'S-000002', class: 'benign', kind: 'normal' }];
    expect(KYA_TABLES[GROUND_TRUTH_TABLE]).toBe(GROUND_TRUTH_PK);
    expect(await store.writeLabels(RUN, labels, [{ stepId: 'S-000001', requestId: 'KRQ-A', status: 401, verdict: 'invalid', codes: ['replay'], lagMs: 12, lagLimitMs: 1000 }], { problems: { missing: 1 } })).toBe(2);
    const rows = (await store.listByRun(RUN)).sort((a, b) => a.stepId.localeCompare(b.stepId));
    expect(rows[0]).toEqual({ labelId: labelIdFor(RUN, 'S-000001'), runId: RUN, simulated: true, stepId: 'S-000001', class: 'attack', kind: 'replay', expectedCode: 'replay', afterStep: 'S-000002', requestId: 'KRQ-A', status: 401, verdict: 'invalid', codes: ['replay'], problem: null, lagMs: 12, lagLimitMs: 1000, runLabels: 2, runProblems: { missing: 1 } });
    expect(rows[1]).toMatchObject({ expectedCode: null, afterStep: null, requestId: null, status: null, verdict: null, codes: null, problem: 'missing', lagMs: null, lagLimitMs: null, runLabels: 2, runProblems: { missing: 1 } });
    expect(await store.listByRun(runOf(9312))).toEqual([]);
    // the run id is checked on the rows too, not only in the query
    const loose = new GroundTruthStore({ getDb: () => ({ query: async () => [{ data: { labelId: 'a', runId: RUN } }, { data: { labelId: 'b', runId: runOf(9312) } }, { data: { labelId: 'c' } }] }) });
    expect((await loose.listByRun(RUN)).map(r => r.labelId)).toEqual(['a']);
  });
  it('an unknown class or run id writes nothing', async () => {
    const db = fakeQueryDb();
    const store = new GroundTruthStore({ getDb: () => db });
    await expect(store.writeLabels(RUN, [{ stepId: 'S-000001', class: 'benign', kind: 'normal' }, { stepId: 'S-000002', class: 'other', kind: 'x' }], [])).rejects.toMatchObject({ code: 'label_class_unknown' });
    for (const problems of [[], 'none', { missing: 0 }, { missing: '1' }]) await expect(store.writeLabels(RUN, [{ stepId: 'S-000001', class: 'benign', kind: 'normal' }], [], { problems })).rejects.toMatchObject({ code: 'run_problems_invalid' });
    await expect(store.writeLabels('bad id', [{ stepId: 'S-000001', class: 'benign', kind: 'normal' }], [])).rejects.toMatchObject({ code: 'run_id_invalid' });
    expect(await store.listByRun(RUN)).toEqual([]);
  });
});
