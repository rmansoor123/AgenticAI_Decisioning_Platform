// plan K1 Task 11 (R10): the seeded plan — deterministic, every K1 attack at least twice, not degenerate and set up to be refused
// for the reason it tests, every lookalike present, benign shopping inside every cap, and nothing in the emitted fields or the
// timing that separates attacks from benign traffic. Smoke seeds only.
import { describe, it, expect } from 'vitest';
import { sign, verify } from 'crypto';
import { planRun, buildWorld, ATTACKS, LOOKALIKES, EXPECTED_CODE, PLAN_DEFAULTS, expectedOf, expectedCodesOf, meetsExpectedCode } from '../simulator/plan.js';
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
  it('every attack has expected codes from the real catalogue, in the class it is scored by', () => {
    expect(Object.keys(EXPECTED_CODE).sort()).toEqual([...ATTACKS].sort());
    for (const a of ATTACKS) for (const code of expectedCodesOf(a)) {
      if (expectedOf(a) === 'refused') expect(RESPONSE_ONLY_CODES, a).toContain(code);
      else expect(classOf(code), `${a} ${code}`).toBe(expectedOf(a));
    }
    expect(expectedCodesOf('clock_skew')).toEqual(['created_too_old', 'created_in_future']);
    expect(expectedCodesOf('forged_signature')).toEqual(['signature_invalid']);
    expect(meetsExpectedCode('clock_skew', ['created_too_old', 'signature_expired'])).toBe(true);
    expect(meetsExpectedCode('replay', ['signature_expired'])).toBe(false);
    for (const bad of ['nope', 'constructor']) expect(() => expectedCodesOf(bad)).toThrow(/attack_unknown/);
  });
  it('a swap, a wrong key and an impersonation use another key; their victims are benign and never rotate', () => {
    for (const { p, s } of labelled([...wide, ...edge]).filter(x => x.l.class === 'attack')) {
      if (s.variant === 'keyid_swap') expect(s.swapTo).not.toBe(s.key);
      if (s.variant === 'wrong_key' || s.variant === 'impersonation') expect(s.signWith).not.toBe(s.key);
      if (s.kind === 'replay') continue;
      expect(roleOf(p, s.agent)).toBe(s.variant === 'unregistered_agent' ? 'malicious_declined' : 'benign');
      if (s.variant === 'rotated_out_key') continue;
      const rotated = p.steps.find(x => x.kind === 'rotate_key').from;
      expect([s.key, s.swapTo]).not.toContain(rotated);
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
        if (s.variant === 'revoked_key') { expect(s.key).toBe(revoke.key); expect(s.atMs).toBeGreaterThan(revoke.atMs); }
        if (s.variant === 'clock_skew') expect(s.skewSec < -WINDOW.pastSec || s.skewSec > WINDOW.futureSec + 1).toBe(true);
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
    const labels = [{ stepId: 'S-000001', class: 'attack', kind: 'replay' }, { stepId: 'S-000002', class: 'benign', kind: 'normal' }];
    expect(KYA_TABLES[GROUND_TRUTH_TABLE]).toBe(GROUND_TRUTH_PK);
    expect(await store.writeLabels(RUN, labels, [{ stepId: 'S-000001', requestId: 'KRQ-A', status: 401 }])).toBe(2);
    const rows = (await store.listByRun(RUN)).sort((a, b) => a.stepId.localeCompare(b.stepId));
    expect(rows[0]).toEqual({ labelId: labelIdFor(RUN, 'S-000001'), runId: RUN, simulated: true, stepId: 'S-000001', class: 'attack', kind: 'replay', requestId: 'KRQ-A', status: 401 });
    expect(rows[1]).toMatchObject({ requestId: null, status: null });
    expect(await store.listByRun(runOf(9312))).toEqual([]);
  });
  it('an unknown class or run id writes nothing', async () => {
    const db = fakeQueryDb();
    const store = new GroundTruthStore({ getDb: () => db });
    await expect(store.writeLabels(RUN, [{ stepId: 'S-000001', class: 'benign', kind: 'normal' }, { stepId: 'S-000002', class: 'other', kind: 'x' }], [])).rejects.toMatchObject({ code: 'label_class_unknown' });
    await expect(store.writeLabels('bad id', [{ stepId: 'S-000001', class: 'benign', kind: 'normal' }], [])).rejects.toMatchObject({ code: 'run_id_invalid' });
    expect(await store.listByRun(RUN)).toEqual([]);
  });
});
