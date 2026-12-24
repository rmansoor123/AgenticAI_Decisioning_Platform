// plan K1 Task 12 (R11): the floor evaluation on a smoke seed (offline, free): 0 accepted attacks, every attack in its
// expected class and for its expected reason, benign lookalikes verify; and what must never count as a pass.
import { describe, it, expect } from 'vitest';
import { runFloorEvaluation, scoreOutcomes, problemCounts } from '../floor-eval.js';
import { KYA_SMOKE_SEED } from '../seeds.js';
import { planRun, expectedOf, ATTACKS } from '../../../services/kya/simulator/plan.js';

const plan = planRun({ runId: 'KEVAL-9311', seed: 9311, minutes: 10 });
const HTTP = { verified: 200, unverified: 403, invalid: 401, refused: 413 };
const answer = (stepId, c, codes) => ({ stepId, status: HTTP[c], verdict: c === 'refused' ? 'invalid' : c, codes, lagMs: 0, lagLimitMs: 100 });
/** What a gateway that does everything right answers. */
const perfect = (labels = plan.labels) => labels.map(l => (l.class === 'attack' ? answer(l.stepId, expectedOf(l.kind), [l.expectedCode]) : answer(l.stepId, 'verified', [])));
const attack = (kind) => plan.labels.find(l => l.class === 'attack' && l.kind === kind);
/** The perfect outcomes with one of them changed. */
const withOne = (stepId, change) => perfect().map(o => (o.stepId === stepId ? { ...o, ...change } : o));
const verdictOf = (s) => [s.problems.length === 0, s.floorHeld, s.allExpected];

describe('KYA floor evaluation', () => {
  it('smoke seed: the floor holds, every attack is refused for its reason, every benign request verifies', async () => {
    const r = await runFloorEvaluation({ seeds: [KYA_SMOKE_SEED], write: false, minutes: 10 });
    expect(r.floorHeld).toBe(true);
    expect(r.allExpected).toBe(true);
    expect(r.total.acceptedAttacks).toBe(0);
    expect(r.total.attacksSent).toBeGreaterThanOrEqual(28);
    expect(r.total.benignVerifiedRate).toBe(1);
    expect(r.verifyMs.samples).toBe(plan.labels.length - 2);   // all but the two oversize bodies; N25: the number itself is recorded in 14b
    expect(Number.isFinite(r.verifyMs.p95)).toBe(true);
    const { attacks } = r.perSeed[0].detail;
    expect(Object.keys(attacks)).toEqual([...ATTACKS]);
    for (const [kind, a] of Object.entries(attacks)) expect([kind, a.sent, a.expectedMet, a.verified]).toEqual([kind, 2, 2, 0]);
  }, 60000);
  it('an incomplete run (a missing or skipped outcome) is a problem, so nothing can be reported', () => {
    const s = scoreOutcomes(plan, [{ stepId: plan.labels[0].stepId, skipped: 'mandate_missing' }]);
    expect(s.problems.length).toBe(plan.labels.length);
    expect([s.floorHeld, s.allExpected]).toEqual([false, false]);
  });
  it('N21: the class alone is not enough, the expected code is needed too', () => {
    expect(verdictOf(scoreOutcomes(plan, perfect()))).toEqual([true, true, true]);
    for (const codes of [['signature_missing'], [], ['key_revoked_now']]) expect(verdictOf(scoreOutcomes(plan, withOne(attack('revoked_key').stepId, { codes })))).toEqual([true, true, false]);
    expect(verdictOf(scoreOutcomes(plan, withOne(attack('unregistered_agent').stepId, { codes: ['dependency_unavailable'] })))).toEqual([true, true, false]);
  });
  it('one accepted attack breaks the floor', () => {
    const s = scoreOutcomes(plan, withOne(attack('replay').stepId, { status: 200, verdict: 'verified' }));
    expect(verdictOf(s)).toEqual([true, false, false]);
    expect(s.acceptedAttacks).toBe(1);
  });
  it('an answer that is no verdict, a transport error, a late step and a repeated or unlabelled outcome are problems', () => {
    const id = attack('replay').stepId;
    const reasons = {
      ECONNRESET: { status: 0, verdict: null, codes: [], error: 'ECONNRESET' }, answer_unexpected_429: { status: 429, verdict: 'unverified', codes: ['rate_limited'] },
      answer_unexpected_503: { status: 503, verdict: 'unverified', codes: ['replay'] }, answer_unexpected_200: { status: 200, verdict: null, codes: [] }, lag_exceeded: { lagMs: 100 }, lag_unrecorded: { lagMs: null }
    };
    for (const [reason, change] of Object.entries(reasons)) {
      const s = scoreOutcomes(plan, withOne(id, change));
      expect(problemCounts(s.problems)).toEqual({ [reason]: 1 });
      expect([s.floorHeld, s.allExpected]).toEqual([false, false]);
    }
    expect(scoreOutcomes(plan, [...perfect(), answer(id, 'invalid', ['replay'])]).problems).toEqual([`${id}:outcome_duplicate`]);
    expect(scoreOutcomes(plan, [...perfect(), answer('S-999999', 'verified', [])]).problems).toEqual(['S-999999:label_missing']);
  });
  const LATE = { status: 200, verdict: 'verified', codes: [], lagMs: 100 };
  const withMany = (changes) => perfect().map(o => ({ ...o, ...changes[o.stepId] }));
  it('a late attack that verified is named, and counts as accepted: its own lateness excuses no kind', () => {
    for (const kind of ATTACKS) {
      for (const lagMs of [100, null]) {
        const s = scoreOutcomes(plan, withOne(attack(kind).stepId, { ...LATE, lagMs }));
        expect(problemCounts(s.problems)).toEqual({ [lagMs === null ? 'lag_unrecorded' : 'lag_exceeded']: 1, [`attack_verified_late:${kind}`]: 1 });
        expect([kind, s.acceptedAttacks, s.attacks[kind].accepted, s.verifiedLate, s.floorHeld, s.allExpected]).toEqual([kind, 1, 1, { [kind]: 1 }, false, false]);
      }
    }
    const benign = plan.labels.find(l => l.class === 'benign');
    expect(scoreOutcomes(plan, withOne(benign.stepId, { lagMs: 100 }))).toMatchObject({ problems: [`${benign.stepId}:lag_exceeded`], acceptedAttacks: 0, verifiedLate: {} });
  });
  it('a rotated-out key that verified is excused only by a rotation known to be late, whether or not the attack was late', () => {
    const { stepId, afterStep } = attack('rotated_out_key');
    const rotation = plan.steps.find(x => x.kind === 'rotate_key').stepId;
    expect(afterStep).toBe(rotation);
    const name = 'attack_verified_late:rotated_out_key';
    for (const lagMs of [0, 100]) {
      const s = scoreOutcomes(plan, withMany({ [stepId]: { ...LATE, lagMs }, [rotation]: { lagMs: 100 } }));
      expect(problemCounts(s.problems)).toEqual({ lag_exceeded: lagMs ? 2 : 1, [name]: 1 });
      expect([s.acceptedAttacks, s.attacks.rotated_out_key.accepted, s.verifiedLate, s.floorHeld]).toEqual([0, 0, { rotated_out_key: 1 }, false]);
    }
    // on time by 1 ms, lag not recorded, limit not recorded, no outcome at all: no excuse
    for (const change of [{ lagMs: 99 }, { lagMs: null }, { lagMs: 100, lagLimitMs: undefined }]) expect([change, scoreOutcomes(plan, withMany({ [stepId]: LATE, [rotation]: change })).acceptedAttacks]).toEqual([change, 1]);
    expect(scoreOutcomes(plan, withOne(stepId, LATE).filter(o => o.stepId !== rotation)).acceptedAttacks).toBe(1);
    // the late rotation excuses nothing else, and a label that names no rotation is not excused
    for (const kind of ATTACKS.filter(k => k !== 'rotated_out_key')) expect([kind, scoreOutcomes(plan, withMany({ [attack(kind).stepId]: LATE, [rotation]: { lagMs: 100 } })).acceptedAttacks]).toEqual([kind, 1]);
    const labels = plan.labels.map(l => ({ ...l, afterStep: l.kind === 'rotated_out_key' ? null : rotation }));
    for (const id of [stepId, attack('expired_key').stepId]) expect(scoreOutcomes({ ...plan, labels }, withMany({ [id]: LATE, [rotation]: { lagMs: 100 } })).acceptedAttacks).toBe(1);
  });
  it('a replay that verified counts even when its original was lost', () => {
    const { stepId } = attack('replay');
    const id = plan.steps.find(x => x.stepId === stepId).of;
    for (const lagMs of [0, 100]) {
      const lost = scoreOutcomes(plan, withMany({ [stepId]: { ...LATE, lagMs }, [id]: { status: 0, verdict: null, codes: [], error: 'ECONNRESET' } }));
      expect([lost.acceptedAttacks, problemCounts(lost.problems).ECONNRESET, lost.floorHeld]).toEqual([1, 1, false]);
      expect(scoreOutcomes(plan, withOne(stepId, { ...LATE, lagMs }).filter(o => o.stepId !== id)).acceptedAttacks).toBe(1);
    }
  });
  it('a run without labels, without an attack kind, without benign traffic or with a broken label never passes', () => {
    const score = (labels) => scoreOutcomes({ labels }, perfect(labels));
    for (const labels of [[], plan.labels.filter(l => l.class !== 'attack'), plan.labels.filter(l => l.kind !== 'replay'), plan.labels.filter(l => l.class !== 'benign')]) expect(verdictOf(score(labels))).toEqual([false, false, false]);
    expect(scoreOutcomes({ ...plan, labels: plan.labels.slice(1) }, perfect(plan.labels.slice(1))).problems).toEqual([`${plan.labels[0].stepId}:label_missing`]);   // the plan still has the step
    const { stepId } = attack('replay');
    const broken = (change) => problemCounts(scoreOutcomes({ labels: plan.labels.map(l => (l.stepId === stepId ? { ...l, ...change } : l)) }, perfect()).problems);
    expect(broken({ expectedCode: undefined })).toEqual({ expected_code_missing: 1 });
    expect(broken({ expectedCode: 'signature_invalid' })).toEqual({ expected_code_missing: 1 });
    expect(broken({ class: 'other' })).toMatchObject({ label_class_unknown: 1 });
    expect(broken({ kind: 'constructor' })).toMatchObject({ attack_unknown: 1 });
    expect(problemCounts(scoreOutcomes({ labels: [...plan.labels, plan.labels[0]] }, perfect()).problems)).toEqual({ label_duplicate: 1 });
  });
  it('one refused benign request in many keeps the rate below 1', () => {
    const labels = [...plan.labels, ...Array.from({ length: 30000 }, (_, i) => ({ stepId: `X-${i}`, class: 'benign', kind: 'normal' }))];
    const s = scoreOutcomes({ labels }, perfect(labels).map(o => (o.stepId === 'X-7' ? { ...o, status: 401, verdict: 'invalid', codes: ['key_expired'] } : o)));
    expect(s.benignVerifiedRate).toBe(0.9999);
    expect(s.benign.refusedCodes).toEqual({ key_expired: 1 });
  });
});
