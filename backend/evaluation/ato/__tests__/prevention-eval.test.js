// Enforced-posture evaluation (R5; plan ATO-2 rulings 9, 17): a private registry copy in memory, the simulator responder
// answering challenges, a private in-memory db; no policy row, live table, Kafka or LLM is touched. Free.
import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { lookupBackend } from '../../../services/ato/model/model-scorer.js';
import { loadModelMeta } from '../../../services/ato/model/model-meta.js';
import { evaluatePrevention, privateRegistry, summarizePrevention, POSTURES, ACTOR_CLASSES } from '../prevention-eval.js';
import { runPreventionEvalCli } from '../prevention-eval-cli.js';
import { planFor } from '../datasets.js';
import { BACKEND, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { createMemoryQueryDb } from '../../shared/memory-query-db.js';
import { getDb as legacyDb } from '../../../shared/common/database.js';

const SMALL = { sellers: 8, minutes: 30, historyDays: 6 };
const ENTRY_FILES = ['evaluation/ato/prevention-eval.js', 'evaluation/ato/prevention-eval-cli.js'].map(p => path.join(BACKEND, p));

/** Transitive import closure: every reachable backend file plus every bare (package) specifier. */
function closure(entries) {
  const files = new Set();
  const bare = new Set();
  const importers = new Map();   // file -> files that import it
  const visit = (f, from) => {
    if (from && from !== f) (importers.get(f) || importers.set(f, new Set()).get(f)).add(from);
    if (files.has(f) || !existsSync(f)) return;
    files.add(f);
    for (const spec of findImports(readFileSync(f, 'utf8'))) {
      const to = resolveImport(f, spec);
      if (!to) { bare.add(spec); continue; }
      visit(to.endsWith('.js') || to.endsWith('.json') ? to : `${to}.js`, f);
    }
  };
  for (const e of entries) visit(e, null);
  return { files, bare, importers };
}
// The db factory, either streaming engine / Kafka, and any LLM client or SDK. (shared/common/database.js is handled
// separately below: it is reached only through the threshold-manager, the Task 3 accepted path, and never initialised.)
const FORBIDDEN_FILE = /database-factory|postgres|streaming\/(?!private-topics\.js$)|kafka|llm|openai|anthropic|gateway\//i;
const FORBIDDEN_PACKAGE = /^(pg|kafkajs|openai|@anthropic-ai\/.*|ioredis|redis|node-rdkafka|@langchain\/.*|langchain)$/;
const forbiddenIn = ({ files, bare }) => [
  ...[...files].map(f => path.relative(BACKEND, f)).filter(f => FORBIDDEN_FILE.test(f)),
  ...[...bare].filter(s => FORBIDDEN_PACKAGE.test(s))
];

describe('privateRegistry', () => {
  it('holds only the ATO pack, shadow or (enforced) block, in memory', async () => {
    const shadow = await privateRegistry({ posture: 'as_configured' });
    const enforced = await privateRegistry({ posture: 'enforced' });
    expect(shadow.list().map(p => [p.policyId, p.mode])).toEqual([['TS-ATO-STEP-UP', 'shadow'], ['TS-ATO-REVOKE-SESSION', 'shadow'], ['TS-ATO-PAYOUT-HOLD', 'shadow'], ['TS-ATO-LOCK', 'shadow'], ['TS-ATO-MODEL', 'shadow']]);
    expect(enforced.list().every(p => p.mode === 'block')).toBe(true);
    expect(enforced.list()).toHaveLength(5);
    expect(POSTURES).toEqual(['as_configured', 'enforced']);
  });
  it('overrides set one policy\'s mode in the private copy (the benchmark pins TS-ATO-MODEL per configuration)', async () => {
    const r = await privateRegistry({ posture: 'enforced', overrides: { 'TS-ATO-MODEL': 'shadow' } });
    expect(r.list().map(p => [p.policyId, p.mode])).toEqual([['TS-ATO-STEP-UP', 'block'], ['TS-ATO-REVOKE-SESSION', 'block'], ['TS-ATO-PAYOUT-HOLD', 'block'], ['TS-ATO-LOCK', 'block'], ['TS-ATO-MODEL', 'shadow']]);
    const s = await privateRegistry({ posture: 'as_configured', overrides: { 'TS-ATO-MODEL': 'block' } });
    expect(s.list().filter(p => p.mode === 'block').map(p => p.policyId)).toEqual(['TS-ATO-MODEL']);
  });
  it('rejects an unknown posture', async () => {
    await expect(privateRegistry({ posture: 'live' })).rejects.toThrow(/posture/);
    await expect(evaluatePrevention({ seed: 1, posture: 'live', ...SMALL })).rejects.toThrow(/posture/);
  });
  it('the module never reaches the database factory, Kafka or an LLM client', () => {
    const src = ENTRY_FILES.map(f => readFileSync(f, 'utf8')).join('\n');
    expect(src).not.toMatch(/database-factory|database\.js|streaming-factory|llm-client|openai|getDbOps/);
  });
  it('m2: nor does anything in its transitive import chain', () => {
    const c = closure(ENTRY_FILES);
    // the walk is real: it reaches the prevention pipeline, the replay, the responder and the registry
    for (const f of ['services/ato/prevention.js', 'evaluation/ato/replay.js', 'services/ato/simulator/step-up-responder.js', 'agents/core/safety/policy-registry.js']) {
      expect(c.files.has(path.join(BACKEND, f)), f).toBe(true);
    }
    expect(forbiddenIn(c)).toEqual([]);
    // the legacy sqlite module is reachable only via the threshold-manager (scoring.js; Task 3 accepted path), which the
    // evaluation never calls (fixed bands)
    const legacy = path.join(BACKEND, 'shared/common/database.js');
    expect([...(c.importers.get(legacy) || [])].map(f => path.relative(BACKEND, f))).toEqual(['agents/core/threshold-manager.js']);
  });
  it('m2 self-test: the scan flags the db factory, a streaming engine, Kafka and an LLM client', () => {
    const fake = { files: new Set(['shared/common/database-factory.js', 'streaming/kafka-engine.js', 'shared/llm/llm-client.js', 'streaming/private-topics.js'].map(f => path.join(BACKEND, f))), bare: new Set(['kafkajs', 'openai', 'crypto']) };
    expect(forbiddenIn(fake)).toEqual(['shared/common/database-factory.js', 'streaming/kafka-engine.js', 'shared/llm/llm-client.js', 'kafkajs', 'openai']);
  });
});

describe('evaluatePrevention', () => {
  it('as configured (shadow): only would-have records; nothing applied, held, challenged or opened', async () => {
    const r = await evaluatePrevention({ seed: 7, posture: 'as_configured', ...SMALL });
    const outcomes = Object.values(r.actions.byPolicy).flatMap(p => Object.keys(p));
    expect(outcomes.length).toBeGreaterThan(0);
    expect(outcomes.every(o => o === 'would_have')).toBe(true);
    expect(r.friction).toMatchObject({ benignStepUps: 0, benignRevokes: 0, benignHolds: 0, benignHeldUsd: 0, falseLockCases: 0 });
    expect(r.challenges.total).toEqual({ ISSUED: 0, PASSED: 0, FAILED: 0, EXPIRED: 0 });
    expect(r.attacks.heldUsd).toBe(0);
    for (const t of Object.values(r.attacks.byType)) expect(t.stoppedBeforeCashout).toBe(0);
    // would-be friction is still reported in shadow (what enforcing would have done to legitimate activity)
    expect(r.friction.wouldBe.stepUps).toBeGreaterThanOrEqual(0);
    expect(legacyDb()).toBeNull();   // the legacy sqlite db was never initialised
  });
  it('enforced: actions apply, every challenge is answered, the lock is never applied, and the report is deterministic', async () => {
    const a = await evaluatePrevention({ seed: 7, posture: 'enforced', ...SMALL });
    const b = await evaluatePrevention({ seed: 7, posture: 'enforced', ...SMALL });
    expect(b).toEqual(a);
    const applied = Object.values(a.actions.byPolicy).reduce((t, p) => t + (p.applied || 0), 0);
    expect(applied).toBeGreaterThan(0);
    expect(a.actions.byPolicy['TS-ATO-LOCK']?.applied ?? 0).toBe(0);
    expect(a.challenges.total.ISSUED).toBe(0);   // the responder answered every issued challenge
    const answered = a.challenges.total.PASSED + a.challenges.total.FAILED + a.challenges.total.EXPIRED;
    expect(answered).toBe(a.actions.byPolicy['TS-ATO-STEP-UP']?.applied ?? 0);
    expect(Object.keys(a.challenges.byActor).every(k => ACTOR_CLASSES.includes(k))).toBe(true);
    const byActorSum = Object.values(a.challenges.byActor).reduce((t, s) => t + s.PASSED + s.FAILED + s.EXPIRED + s.ISSUED, 0);
    expect(byActorSum).toBe(answered);
    for (const t of Object.values(a.attacks.byType)) {
      expect(t.stoppedBeforeCashout).toBeLessThanOrEqual(t.withCashout);
      expect(t.withCashout).toBeLessThanOrEqual(t.labels);
    }
    for (const [, v] of Object.entries(a.oraclePrecision)) expect(v.precision === null || (v.precision >= 0 && v.precision <= 1)).toBe(true);
    expect(a.attacks.heldUsd).toBeLessThanOrEqual(a.attacks.attackPayoutUsd);
    expect(JSON.stringify(a)).not.toMatch(/SLR-CAL-|SES-CAL-|AEV-CAL-|CHL-|ACT-|HLD-/);   // counts and rates only
    expect(legacyDb()).toBeNull();
  });
  it('different seeds give different reports (the seed is really used)', async () => {
    const a = await evaluatePrevention({ seed: 7, posture: 'enforced', ...SMALL });
    const c = await evaluatePrevention({ seed: 8, posture: 'enforced', ...SMALL });
    expect(c.seed).toBe(8);
    expect(c.events).not.toBe(a.events);
  });
});

describe('summarizePrevention (metric layer)', () => {
  // A hand-built plan and db: one MFA-fatigue label whose push step-up passed, one phishing label whose challenge failed
  // before its payout, a benign seller with a held payout, a benign step-up, and an /evaluate (AEV-EVAL-) action that
  // must be ignored everywhere.
  const plan = {
    seed: 99,
    events: [
      { eventId: 'E-B1', type: 'LOGIN_SUCCESS', sellerId: 'S-B', ts: '2026-12-01T10:00:00.000Z' },
      { eventId: 'E-B2', type: 'LOGIN_SUCCESS', sellerId: 'S-B', ts: '2026-12-01T10:01:00.000Z' },
      { eventId: 'E-B3', type: 'PAYOUT_REQUESTED', sellerId: 'S-B', amount: 100, ts: '2026-12-01T10:02:00.000Z' },
      { eventId: 'E-F1', type: 'LOGIN_SUCCESS', sellerId: 'S-F', ts: '2026-12-01T11:00:00.000Z' },
      { eventId: 'E-F2', type: 'PAYOUT_REQUESTED', sellerId: 'S-F', amount: 500, ts: '2026-12-01T11:05:00.000Z' },
      { eventId: 'E-P1', type: 'LOGIN_SUCCESS', sellerId: 'S-P', ts: '2026-12-01T12:00:00.000Z' },
      { eventId: 'E-P2', type: 'PAYOUT_REQUESTED', sellerId: 'S-P', amount: 700, ts: '2026-12-01T12:05:00.000Z' }
    ],
    labels: [
      { labelId: 'L-F', attackType: 'mfa_fatigue', sellerId: 'S-F', eventIds: ['E-F1', 'E-F2'] },
      { labelId: 'L-P', attackType: 'phishing', sellerId: 'S-P', eventIds: ['E-P1', 'E-P2'] }
    ]
  };
  const act = (actionId, policyId, action, eventId, sellerId, ts, extra = {}) => ({ actionId, policyId, action, outcome: 'applied', eventId, sellerId, ts, killChainStage: 'ACCESS', challengeId: null, ...extra });
  async function dbFor(extraActions = []) {
    const db = createMemoryQueryDb({ recordCalls: false });
    const actions = [
      act('A1', 'TS-ATO-STEP-UP', 'STEP_UP', 'E-B1', 'S-B', '2026-12-01T10:00:00.000Z', { challengeId: 'C1' }),
      act('A2', 'TS-ATO-PAYOUT-HOLD', 'PAYOUT_HOLD', 'E-B3', 'S-B', '2026-12-01T10:02:00.000Z', { killChainStage: 'CASHOUT_SETUP' }),
      act('A3', 'TS-ATO-STEP-UP', 'STEP_UP', 'E-F1', 'S-F', '2026-12-01T11:00:00.000Z', { challengeId: 'C2' }),
      act('A4', 'TS-ATO-STEP-UP', 'STEP_UP', 'E-P1', 'S-P', '2026-12-01T12:00:00.000Z', { challengeId: 'C3' }),
      act('A9', 'TS-ATO-STEP-UP', 'STEP_UP', 'AEV-EVAL-1', 'S-B', '2026-12-01T10:00:30.000Z', { challengeId: 'C9' }),
      ...extraActions
    ];
    for (const a of actions) await db.insert('ato_actions', 'action_id', a.actionId, a);
    for (const c of [
      { challengeId: 'C1', eventId: 'E-B1', method: 'sms', status: 'PASSED', issuedAt: '2026-12-01T10:00:00.000Z' },
      { challengeId: 'C2', eventId: 'E-F1', method: 'push', status: 'PASSED', issuedAt: '2026-12-01T11:00:00.000Z' },
      { challengeId: 'C3', eventId: 'E-P1', method: 'sms', status: 'FAILED', issuedAt: '2026-12-01T12:00:00.000Z' },
      { challengeId: 'C9', eventId: 'AEV-EVAL-1', method: 'sms', status: 'FAILED', issuedAt: '2026-12-01T10:00:30.000Z' }
    ]) await db.insert('step_up_challenges', 'challenge_id', c.challengeId, c);
    await db.insert('ato_payout_holds', 'hold_id', 'H1', { holdId: 'H1', eventId: 'E-B3', sellerId: 'S-B', amount: 100 });
    await db.insert('ato_payout_holds', 'hold_id', 'H9', { holdId: 'H9', eventId: 'AEV-EVAL-2', sellerId: 'S-B', amount: 9999 });
    await db.insert('cases', 'case_id', 'K1', { caseId: 'K1', recommendedAction: 'LOCK', sellerId: 'S-B', entityId: 'E-B3' });
    await db.insert('cases', 'case_id', 'K9', { caseId: 'K9', recommendedAction: 'LOCK', sellerId: 'S-B', entityId: 'AEV-EVAL-3' });
    return db;
  }

  it('friction, challenge outcomes by actor class and stop-before-cash-out, with AEV-EVAL- excluded', async () => {
    const r = summarizePrevention({ plan, db: await dbFor(), posture: 'enforced' });
    expect(r.benignLogins).toBe(2);
    expect(r.friction).toMatchObject({ benignStepUps: 1, stepUpsPer1000BenignLogins: 500, benignStepUpFailures: 0, benignRevokes: 0, benignHolds: 1, benignHeldUsd: 100, falseLockCases: 1 });
    expect(r.actions.byPolicy['TS-ATO-STEP-UP']).toEqual({ applied: 3 });   // A9 (AEV-EVAL-) not counted
    expect(r.challenges.total).toEqual({ ISSUED: 0, PASSED: 2, FAILED: 1, EXPIRED: 0 });
    expect(r.challenges.byActor.legitimate).toEqual({ ISSUED: 0, PASSED: 1, FAILED: 0, EXPIRED: 0 });
    expect(r.challenges.byActor.mfa_fatigue).toEqual({ ISSUED: 0, PASSED: 1, FAILED: 0, EXPIRED: 0 });
    expect(r.challenges.byActor.phishing).toEqual({ ISSUED: 0, PASSED: 0, FAILED: 1, EXPIRED: 0 });
    expect(r.attacks.byType.phishing).toEqual({ labels: 1, withCashout: 1, stoppedBeforeCashout: 1, firstStopStages: { ACCESS: 1 } });
    expect(r.attacks.byType.mfa_fatigue).toEqual({ labels: 1, withCashout: 1, stoppedBeforeCashout: 0, firstStopStages: {} });
    expect(r.attacks).toMatchObject({ heldUsd: 0, stoppedPayoutUsd: 700, attackPayoutUsd: 1200 });
    expect(r.attacks.accountTakeover).toEqual({ labels: 2, withCashout: 2, stoppedBeforeCashout: 1 });
    // Task 6 ruling: a push step-up does not stop MFA fatigue (the victim already approves pushes)
    expect(r.limitations.mfaFatiguePushStepUp).toEqual({ challenges: 1, passed: 1 });
    expect(r.oraclePrecision['TS-ATO-STEP-UP']).toEqual({ actions: 3, onAttack: 2, precision: 0.6667 });
    expect(r.oraclePrecision['TS-ATO-PAYOUT-HOLD']).toEqual({ actions: 1, onAttack: 0, precision: 0 });
    expect(JSON.stringify(r)).not.toMatch(/9999|AEV-EVAL/);
  });
  it('a hold on the payout itself stops it; a stop after the payout does not', async () => {
    const late = act('A5', 'TS-ATO-REVOKE-SESSION', 'REVOKE_SESSION', 'E-F2', 'S-F', '2026-12-01T11:06:00.000Z', { killChainStage: 'CASHOUT_SETUP' });
    const r1 = summarizePrevention({ plan, db: await dbFor([late]), posture: 'enforced' });
    expect(r1.attacks.byType.mfa_fatigue).toMatchObject({ stoppedBeforeCashout: 0, firstStopStages: { CASHOUT_SETUP: 1 } });
    const db = await dbFor([act('A6', 'TS-ATO-PAYOUT-HOLD', 'PAYOUT_HOLD', 'E-F2', 'S-F', '2026-12-01T11:05:00.000Z', { killChainStage: 'CASHOUT_SETUP' })]);
    await db.insert('ato_payout_holds', 'hold_id', 'H2', { holdId: 'H2', eventId: 'E-F2', sellerId: 'S-F', amount: 500 });
    const r2 = summarizePrevention({ plan, db, posture: 'enforced' });
    expect(r2.attacks.byType.mfa_fatigue).toMatchObject({ stoppedBeforeCashout: 1 });
    expect(r2.attacks.heldUsd).toBe(500);
  });
  it('shadow posture: would-be friction counts would_have records, applied counters stay zero', async () => {
    const db = createMemoryQueryDb({ recordCalls: false });
    await db.insert('ato_actions', 'action_id', 'W1', { ...act('W1', 'TS-ATO-PAYOUT-HOLD', 'PAYOUT_HOLD', 'E-B3', 'S-B', '2026-12-01T10:02:00.000Z'), outcome: 'would_have' });
    await db.insert('ato_actions', 'action_id', 'W2', { ...act('W2', 'TS-ATO-LOCK', 'LOCK', 'E-B3', 'S-B', '2026-12-01T10:02:00.000Z'), outcome: 'would_have' });
    const r = summarizePrevention({ plan, db, posture: 'as_configured' });
    expect(r.friction).toMatchObject({ benignHolds: 0, benignHeldUsd: 0, falseLockCases: 0 });
    expect(r.friction.wouldBe).toEqual({ stepUps: 0, revokes: 0, holds: 1, heldUsd: 100, locksOnBenignSellers: 1 });
    expect(r.oraclePrecision['TS-ATO-LOCK']).toEqual({ actions: 1, onAttack: 0, precision: 0 });
  });
});

describe('runPreventionEvalCli', () => {
  it('--help prints usage and spends nothing', async () => {
    const lines = [];
    expect(await runPreventionEvalCli({ argv: ['node', 'cli', '--help'], log: (l) => lines.push(l) })).toBe(0);
    expect(lines.join('\n')).toMatch(/Usage: npm run ato:evaluate-prevention/);
  });
  it('rejects bad flags', async () => {
    await expect(runPreventionEvalCli({ argv: ['node', 'cli', '--seeds', '1,x'], log: () => {} })).rejects.toThrow(/--seeds/);
    await expect(runPreventionEvalCli({ argv: ['node', 'cli', '--posture', 'live'], log: () => {} })).rejects.toThrow(/--posture/);
    await expect(runPreventionEvalCli({ argv: ['node', 'cli', '--sellers', '3'], log: () => {} })).rejects.toThrow(/--sellers/);
    await expect(runPreventionEvalCli({ argv: ['node', 'cli', '--bogus'], log: () => {} })).rejects.toThrow(/unknown flag/);
  });
  it('prints per-type label counts, challenge outcomes by actor, friction and the push limitation for one posture', async () => {
    const lines = [];
    await runPreventionEvalCli({ argv: ['node', 'cli', '--seeds', '7', '--posture', 'enforced', '--sellers', '8', '--minutes', '30', '--history-days', '6'], log: (l) => lines.push(l) });
    const out = lines.join('\n');
    expect(out).toMatch(/posture=enforced seeds=7/);
    expect(out).not.toMatch(/posture=as_configured/);
    expect(out).toMatch(/labels; stopped before cash-out \d+\/\d+/);
    expect(out).toMatch(/step-up challenges by actor/);
    expect(out).toMatch(/per 1,000 benign logins/);
    expect(out).toMatch(/MFA-fatigue push step-up/);
    expect(out).not.toMatch(/SLR-CAL-|SES-CAL-|AEV-CAL-/);
    expect(planFor(7, SMALL).labels.length).toBeGreaterThan(0);
  });
});

describe('watch measurement (plan ATO-3 ruling 11)', () => {
  it('watching every seller leaves benign effective-high unchanged and only raises grey', async () => {
    const none = await evaluatePrevention({ seed: 401, posture: 'as_configured', sellers: 8, minutes: 30, historyDays: 6, watch: 'none' });
    const all = await evaluatePrevention({ seed: 401, posture: 'as_configured', sellers: 8, minutes: 30, historyDays: 6, watch: 'all' });
    expect(none.effectiveBands).toMatchObject({ watch: 'none', benignDecided: expect.any(Number) });
    expect(all.effectiveBands.benignDecided).toBe(none.effectiveBands.benignDecided);
    expect(all.effectiveBands.benignHigh).toBe(none.effectiveBands.benignHigh);
    expect(none.effectiveBands.benignDecided).toBeGreaterThan(0);
    expect(all.effectiveBands.benignGrey).toBeGreaterThan(none.effectiveBands.benignGrey);   // a no-op watch fails here
    expect(all.friction.wouldBe.stepUps).toBeGreaterThan(none.friction.wouldBe.stepUps);
  }, 60000);
});

describe('campaign boost measurement (plan ATO-4 ruling 15)', () => {
  it('with the ring: the boost leaves benign high unchanged, hits real events, and never stops fewer ring labels', async () => {
    const opts = { seed: 9613, posture: 'enforced', sellers: 30, minutes: 60, historyDays: 6, ring: true };
    const off = await evaluatePrevention({ ...opts, campaignBoost: 'off' });
    const on = await evaluatePrevention({ ...opts, campaignBoost: 'on' });
    expect(on.effectiveBands.benignDecided).toBe(off.effectiveBands.benignDecided);
    expect(on.effectiveBands.benignDecided).toBeGreaterThan(0);
    expect(on.effectiveBands.benignHigh).toBe(off.effectiveBands.benignHigh);
    expect(on.campaigns.hitEvents).toBeGreaterThan(0);
    // a detected-but-ignored boost must fail: at least one benign friction measure is strictly higher with the boost
    expect(on.effectiveBands.benignGrey > off.effectiveBands.benignGrey || on.friction.wouldBe.stepUps > off.friction.wouldBe.stepUps || on.friction.wouldBe.holds > off.friction.wouldBe.holds).toBe(true);
    expect(on.effectiveBands.benignGrey).toBeGreaterThanOrEqual(off.effectiveBands.benignGrey);
    expect(off.campaigns).toMatchObject({ boost: 'off', hitEvents: 0 });
    expect(on.attacks.byType.takeover_ring.labels).toBeGreaterThanOrEqual(2);
    expect(on.attacks.byType.takeover_ring.stoppedBeforeCashout).toBeGreaterThanOrEqual(off.attacks.byType.takeover_ring.stoppedBeforeCashout);
  }, 120000);
});

describe('model blend in the offline evaluation', () => {
  it('a model scoring every event high raises benign bands in enforced posture and never in as_configured (shadow)', async () => {
    const opts = { seed: 9612, sellers: 10, minutes: 40, historyDays: 6 };
    const plan = planFor(9612, { sellers: 10, minutes: 40, historyDays: 6 });
    const probs = new Map(plan.events.map(e => [e.eventId, 0.99]));
    const model = { meta: loadModelMeta(), backend: lookupBackend(probs) };
    const none = await evaluatePrevention({ ...opts, posture: 'enforced' });
    const blended = await evaluatePrevention({ ...opts, posture: 'enforced', model });
    const shadow = await evaluatePrevention({ ...opts, posture: 'as_configured', model });
    expect(none.effectiveBands.benignHigh).toBeLessThan(blended.effectiveBands.benignHigh);
    expect(shadow.effectiveBands.benignHigh).toBe((await evaluatePrevention({ ...opts, posture: 'as_configured' })).effectiveBands.benignHigh);
  }, 120000);
});

describe('prevention-eval CLI --model onnx (Task 10 fix round 1)', () => {
  const base = ['node', 'cli', '--seeds', '9612', '--posture', 'enforced', '--sellers', '10', '--minutes', '40', '--history-days', '6'];
  it('scores through the injected in-process scorer, labels the block, and the model raises benign high; bad values are rejected', async () => {
    const run = async (extra, scoreVectors) => { const lines = []; await runPreventionEvalCli({ argv: [...base, ...extra], log: (l) => lines.push(l), scoreVectors }); return lines.join('\n'); };
    const seen = [];
    const withModel = await run(['--model', 'onnx'], (rows) => { seen.push(rows.length); return new Map(rows.map(r => [r.id, 0.99])); });
    const without = await run([]);
    expect(seen.length).toBe(1);
    expect(seen[0]).toBeGreaterThan(50);
    expect(withModel).toMatch(/model=onnx/);
    expect(without).toMatch(/model=none/);
    const high = (t) => Number(/benign high (\d+)\//.exec(t)[1]);
    expect(high(withModel)).toBeGreaterThan(high(without));
    expect(withModel).toMatch(/record counts, not user burden/);
    await expect(runPreventionEvalCli({ argv: [...base, '--model', 'triton'], log: () => {} })).rejects.toThrow(/--model/);
  }, 120000);
  it('final fix minor 4: --model onnx checks the ONNX file against meta.sha256 (the benchmark\'s helper) before scoring', async () => {
    const { mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const path = (await import('path')).default;
    const fake = path.join(mkdtempSync(path.join(tmpdir(), 'ato-onnx-fake-')), 'model.onnx');
    writeFileSync(fake, 'not the committed model');
    const scoreVectors = vi.fn((rows) => new Map(rows.map(r => [r.id, 0.5])));
    await expect(runPreventionEvalCli({ argv: [...base, '--model', 'onnx'], log: () => {}, scoreVectors, onnxPath: fake })).rejects.toMatchObject({ code: 'onnx_sha_mismatch' });
    expect(scoreVectors).not.toHaveBeenCalled();
    await expect(runPreventionEvalCli({ argv: [...base, '--model', 'onnx'], log: () => {}, scoreVectors, onnxPath: path.join(path.dirname(fake), 'missing.onnx') })).rejects.toMatchObject({ code: 'onnx_unreadable' });
    const { verifyOnnxFile, ONNX_PATH } = await import('../onnx-scoring.js');
    expect(verifyOnnxFile(loadModelMeta(), ONNX_PATH)).toBe(loadModelMeta().sha256);
  });
});
