// Plan P2 ruling 17: hand-built rows pin every metric definition (money in cents-exact USD; attribution; carriers).
// A4: friction metrics exclude issuer-declined benign rows and issuer-originated challenge failures.
import { describe, it, expect } from 'vitest';
import { preventionMetrics } from '../prevention-metrics.js';
import { outcomeRow, holderOf } from '../prevention-eval.js';

const act = (policyId, action, outcome, preventionState = null) => ({ policyId, action, outcome, preventionState });
const approved = (threeDS = 'not_attempted', liabilityShift = false) => ({ decision: 'approved', threeDS, liabilityShift });
const C = (id, amount, issuer) => ({ checkoutId: id, amount, issuer });
const THREE_DS_EXEC = () => [act('TS-PAY-3DS', 'require_3ds', 'executed', 'challenge_required')];

describe('outcomeRow', () => {
  it('declined and held stop; an executed 3DS on an unchallenged checkout is answered by the simulator model (seeded per checkout)', () => {
    const d = outcomeRow({ checkout: C('CHK-1', 100, approved()), actions: [act('TS-PAY-DECLINE', 'decline', 'executed', 'declined')], pattern: 'stolen_card', seed: 1 });
    expect(d).toMatchObject({ state: 'declined', stopped: true, stoppedBy: 'TS-PAY-DECLINE', authorized: false, carrier: 'none' });
    const c1 = outcomeRow({ checkout: C('CHK-2', 50, approved()), actions: THREE_DS_EXEC(), pattern: 'stolen_card', seed: 1 });
    const c2 = outcomeRow({ checkout: C('CHK-2', 50, approved()), actions: THREE_DS_EXEC(), pattern: 'stolen_card', seed: 1 });
    expect(c1.challenge).toBe(c2.challenge);
    expect(c1.challengeSimulated).toBe(true);
    expect(['frictionless', 'challenge_passed', 'abandoned', 'challenge_failed']).toContain(c1.challenge);
    expect(c1.stopped).toBe(['abandoned', 'challenge_failed'].includes(c1.challenge));
  });
  it('an attempted 3-D Secure outcome stands; a passed challenge shifts the carrier to the issuer; shadow rows never stop', () => {
    const passed = outcomeRow({ checkout: C('CHK-3', 70, approved('challenge_passed', true)), actions: THREE_DS_EXEC(), pattern: null, seed: 1 });
    expect(passed).toMatchObject({ challenge: 'challenge_passed', challengeSimulated: false, stopped: false, authorized: true, carrier: 'issuer', netNewChallenge: false });
    const shadow = outcomeRow({ checkout: C('CHK-4', 70, approved()), actions: [act('TS-PAY-DECLINE', 'decline', 'would_have')], pattern: 'card_testing', seed: 1 });
    expect(shadow).toMatchObject({ state: null, stopped: false, authorized: true, carrier: 'merchant', challenge: null });
    expect(holderOf(null)).toBe('owner');
    expect(holderOf('friendly_fraud')).toBe('owner');
    expect(holderOf('reshipping_ring')).toBe('impostor');
  });
  it('no issuer result yet: not approved, nothing authorised, carrier none (never pending)', () => {
    const r = outcomeRow({ checkout: C('CHK-5', 12, null), actions: [], pattern: null, seed: 1 });
    expect(r).toMatchObject({ issuerApproved: false, authorized: false, carrier: 'none', stopped: false });
  });
});

describe('preventionMetrics', () => {
  const rows = [
    outcomeRow({ checkout: C('B1', 20, approved()), actions: THREE_DS_EXEC(), pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('B2', 30.5, approved()), actions: [act('TS-PAY-VELOCITY-HOLD', 'velocity_hold', 'executed', 'held')], pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('B3', 40, approved()), actions: [act('TS-PAY-REVIEW', 'manual_review', 'executed', 'review_required')], pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('B4', 10, approved()), actions: [], pattern: null, seed: 9 }),
    // A4: an issuer-declined benign checkout held by the platform is not a platform false decline (the issuer stopped it).
    outcomeRow({ checkout: C('B5', 15, { decision: 'declined', threeDS: 'not_attempted', liabilityShift: false }), actions: [act('TS-PAY-VELOCITY-HOLD', 'velocity_hold', 'executed', 'held')], pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('F1', 500, approved()), actions: [act('TS-PAY-DECLINE', 'decline', 'executed', 'declined')], pattern: 'stolen_card', seed: 9 }),
    outcomeRow({ checkout: C('F2', 300, { decision: 'declined', threeDS: 'not_attempted', liabilityShift: false }), actions: [act('TS-PAY-DECLINE', 'decline', 'executed', 'declined')], pattern: 'card_testing', seed: 9 }),
    outcomeRow({ checkout: C('F3', 200, approved()), actions: [act('TS-PAY-REVIEW', 'manual_review', 'executed', 'review_required')], pattern: 'stolen_card', seed: 9 }),
    outcomeRow({ checkout: C('F4', 100, approved('frictionless', true)), actions: [], pattern: 'reshipping_ring', seed: 9 }),
    // I1: a 3-D Secure block whose outcome comes from the simulator's label-selected table (impostor answers 'abandoned' here).
    outcomeRow({ checkout: C('F5', 80, approved()), actions: THREE_DS_EXEC(), pattern: 'stolen_card', seed: 9 })
  ];
  const m = preventionMetrics(rows);
  it('benign friction (the issuer-declined held row B5 stays out of false declines)', () => {
    expect(rows[4]).toMatchObject({ stopped: true, stoppedBy: 'TS-PAY-VELOCITY-HOLD', issuerApproved: false });   // non-vacuous
    expect(m.checkouts).toBe(10);
    expect(m.benign).toMatchObject({ n: 5, challenges: 1, challengesPer1000: 200, falseDeclines: 1, falseDeclinesPer1000: 200, falseDeclineUsd: 30.5, reviews: 1, reviewsPer1000: 200, wouldHaveStops: 1, wouldHaveStopUsd: 30.5 });   // M1: B5 (issuer-declined) is not a would-have stop
  });
  it('fraud blocked counts only issuer-approved stops; review and carriers as defined', () => {
    expect(rows[9]).toMatchObject({ challengeSimulated: true, challenge: 'abandoned', stopped: true, stoppedBy: 'TS-PAY-3DS', blockBasis: 'simulated' });   // non-vacuous
    expect(rows[5]).toMatchObject({ stoppedBy: 'TS-PAY-DECLINE', blockBasis: 'observed' });
    expect(m.fraud).toMatchObject({ n: 5, usd: 1180, blockedCount: 2, blockedUsd: 580, blockedObservedCount: 1, blockedObservedUsd: 500, blockedSimulatedCount: 1, blockedSimulatedUsd: 80, simulatedShareUsd: 0.1379, reviewUsd: 200, authorizedUsdByCarrier: { issuer: 100, merchant: 200 }, authorizedCountByCarrier: { issuer: 1, merchant: 1 } });
    expect(m.byPolicy['TS-PAY-DECLINE']).toMatchObject({ firedFraud: 2, fraudBlockedCount: 1, fraudBlockedUsd: 500, fraudBlockedObservedCount: 1, fraudBlockedObservedUsd: 500, fraudBlockedSimulatedCount: 0, fraudBlockedSimulatedUsd: 0, falseDeclines: 0, wouldHaveFraudUsd: 500 });
    expect(m.byPolicy['TS-PAY-3DS']).toMatchObject({ firedFraud: 1, fraudBlockedCount: 1, fraudBlockedUsd: 80, fraudBlockedObservedCount: 0, fraudBlockedObservedUsd: 0, fraudBlockedSimulatedCount: 1, fraudBlockedSimulatedUsd: 80 });
    expect(m.byPolicy['TS-PAY-VELOCITY-HOLD']).toMatchObject({ firedBenign: 2, falseDeclines: 1, falseDeclineUsd: 30.5 });
    expect(Object.keys(m.byPolicy)).toEqual(['TS-PAY-3DS', 'TS-PAY-DECLINE', 'TS-PAY-VELOCITY-HOLD', 'TS-PAY-REVIEW']);
    expect(m.byPattern.stolen_card).toMatchObject({ n: 3, usd: 780, blockedCount: 2, blockedUsd: 580, blockedObservedCount: 1, blockedObservedUsd: 500, blockedSimulatedCount: 1, blockedSimulatedUsd: 80, reviewUsd: 200, wouldHaveStopUsd: 500 });
    expect(m.byPattern.stolen_card.firedByPolicy).toMatchObject({ 'TS-PAY-DECLINE': 1, 'TS-PAY-REVIEW': 1 });
    expect(m.byPattern.friendly_fraud).toMatchObject({ n: 0, usd: 0 });
    expect(m.reviewLoad).toMatchObject({ total: 2, per1000Checkouts: 200, benignShare: 0.5, executed: 2, wouldHave: 0 });
  });
  it('money is summed in cents (no float drift)', () => {
    const xs = [0.1, 0.2, 0.7].map((a, i) => outcomeRow({ checkout: C(`M${i}`, a, approved()), actions: [], pattern: 'stolen_card', seed: 9 }));
    expect(preventionMetrics(xs).fraud.usd).toBe(1);
  });
  it('empty input gives null rates, not NaN', () => {
    const e = preventionMetrics([]);
    expect(e.benign.challengesPer1000).toBeNull();
    expect(e.reviewLoad.benignShare).toBeNull();
  });
});

describe('challenge failures (A4)', () => {
  // Hand-picked so the owner table answers abandoned / challenge_failed for this id and seed (asserted below, non-vacuous).
  const SIM_FAIL_ID = 'BF-SIM';
  const SIM_FAIL_SEED = 9;
  it('count only platform-required challenges the simulator answered on issuer-approved benign checkouts', () => {
    const simulated = outcomeRow({ checkout: C(SIM_FAIL_ID, 25, approved()), actions: THREE_DS_EXEC(), pattern: null, seed: SIM_FAIL_SEED });
    expect(simulated).toMatchObject({ challengeSimulated: true, issuerApproved: true, stopped: true, stoppedBy: 'TS-PAY-3DS', authorized: false });
    expect(['abandoned', 'challenge_failed']).toContain(simulated.challenge);
    // The issuer's own failed challenge (not_authorized) stands; it is the issuer's friction, not the policy's.
    const issuerFailed = outcomeRow({ checkout: C('BF-ISS', 60, { decision: 'not_authorized', threeDS: 'challenge_failed', liabilityShift: false }), actions: THREE_DS_EXEC(), pattern: null, seed: 1 });
    expect(issuerFailed).toMatchObject({ challenge: 'challenge_failed', challengeSimulated: false, stopped: true, issuerApproved: false });
    // M2: the issuer declined it anyway, so no counterfactual challenge is simulated (and nothing counts).
    const declinedAnyway = outcomeRow({ checkout: C(SIM_FAIL_ID, 25, { decision: 'declined', threeDS: 'not_attempted', liabilityShift: false }), actions: THREE_DS_EXEC(), pattern: null, seed: SIM_FAIL_SEED });
    expect(declinedAnyway).toMatchObject({ challengeSimulated: false, challenge: null, stopped: false, blockBasis: null });
    const m = preventionMetrics([simulated, issuerFailed, declinedAnyway]);
    expect(m.benign).toMatchObject({ n: 3, challenges: 3, challengeFailures: 1, challengeFailureUsd: 25, falseDeclines: 0 });
  });
});

describe('M2: no counterfactual challenge on a checkout already stopped; one checkout counts once', () => {
  it('a decline or hold executed beside 3-D Secure stops it as observed; no challenge is simulated', () => {
    const fraud = outcomeRow({ checkout: C('F5', 80, approved()), actions: [act('TS-PAY-3DS', 'require_3ds', 'executed', 'challenge_required'), act('TS-PAY-DECLINE', 'decline', 'executed', 'declined')], pattern: 'stolen_card', seed: 9 });
    expect(fraud).toMatchObject({ state: 'declined', challenge: null, challengeSimulated: false, stopped: true, stoppedBy: 'TS-PAY-DECLINE', blockBasis: 'observed', challengeRequired: true });
    // BF-SIM / seed 9 answers 'abandoned' when simulated (see above): held instead, it is one false decline and no challenge failure.
    const benign = outcomeRow({ checkout: C('BF-SIM', 25, approved()), actions: [act('TS-PAY-3DS', 'require_3ds', 'executed', 'challenge_required'), act('TS-PAY-VELOCITY-HOLD', 'velocity_hold', 'executed', 'held')], pattern: null, seed: 9 });
    expect(benign).toMatchObject({ state: 'held', challenge: null, challengeSimulated: false, stoppedBy: 'TS-PAY-VELOCITY-HOLD' });
    const m = preventionMetrics([fraud, benign]);
    expect(m.benign).toMatchObject({ falseDeclines: 1, falseDeclineUsd: 25, challengeFailures: 0, challengeFailureUsd: 0 });
    expect(m.fraud).toMatchObject({ blockedCount: 1, blockedObservedCount: 1, blockedSimulatedCount: 0, simulatedShareUsd: 0 });
  });
});

describe('M3: review load says whether reviews were executed or would-have', () => {
  it('a shadow review is counted as would-have, not as executed analyst load', () => {
    const shadow = outcomeRow({ checkout: C('R1', 40, approved()), actions: [act('TS-PAY-REVIEW', 'manual_review', 'would_have')], pattern: 'stolen_card', seed: 9 });
    const live = outcomeRow({ checkout: C('R2', 40, approved()), actions: [act('TS-PAY-REVIEW', 'manual_review', 'executed', 'review_required')], pattern: null, seed: 9 });
    expect(shadow).toMatchObject({ review: true, reviewOutcome: 'would_have' });
    expect(live).toMatchObject({ review: true, reviewOutcome: 'executed' });
    expect(preventionMetrics([shadow]).reviewLoad).toMatchObject({ total: 1, executed: 0, wouldHave: 1, basis: 'would_have' });
    expect(preventionMetrics([shadow, live]).reviewLoad).toMatchObject({ total: 2, executed: 1, wouldHave: 1, basis: 'mixed' });
    expect(preventionMetrics([live]).reviewLoad.basis).toBe('executed');
  });
});
