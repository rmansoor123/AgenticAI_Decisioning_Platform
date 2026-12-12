import { describe, it, expect, vi } from 'vitest';
import { TrajectoryMonitor, MONITOR_DEFAULTS, startTrajectoryMonitor } from '../monitoring/trajectory-monitor.js';
import { summarizeAlert, summarizeObservation } from '../monitoring/trajectory-summary.js';
import { TrajectoryStore } from '../monitoring/trajectory-store.js';

const NORMAL = ['get_payout_history', 'get_payout_velocity', 'check_bank_change_timing'];
const DAY = 86400000;

function fakeStore() {
  const s = {
    observations: [], alerts: [], baselines: new Map(),
    verify: vi.fn(async () => {}),
    saveObservation: vi.fn(async (o) => { s.observations.push(o); }),
    listObservations: vi.fn(async ({ agentId, sinceIso, untilIso, limit = 5000 }) => s.observations.filter(o => o.agentId === agentId && o.observedAt >= sinceIso && (!untilIso || o.observedAt < untilIso)).slice(0, limit)),
    loadBaselines: vi.fn(async () => [...s.baselines].map(([agentId, baseline]) => ({ agentId, baseline }))),
    saveBaseline: vi.fn(async (agentId, baseline) => { s.baselines.set(agentId, baseline); }),
    saveAlert: vi.fn(async (a) => { s.alerts.push(a); }),
    listAlerts: vi.fn(async () => [...s.alerts].reverse())
  };
  return s;
}

function monitorWith({ judge = null, now = Date.parse('2026-12-11T12:00:00Z'), store = fakeStore() } = {}) {
  const clock = { t: now };
  const eventBus = { publish: vi.fn() };
  const m = new TrajectoryMonitor({ store, judge, eventBus, clock: () => clock.t });
  return { m, store, eventBus, clock };
}

async function warm(m, runs = MONITOR_DEFAULTS.minRuns, agentId = 'PAYOUT_RISK') {
  for (let i = 0; i < runs; i++) await m.observeRun({ agentId, tools: NORMAL, action: 'APPROVE', tier: 0 });
}

describe('TrajectoryMonitor', () => {
  it('warms up silently, then alerts on an unlikely sequence with a never-seen tool; the alerting run does not train the baseline', async () => {
    const { m, store, eventBus } = monitorWith();
    await warm(m, MONITOR_DEFAULTS.minRuns - 1);
    expect(store.alerts).toHaveLength(0);
    expect(store.observations.at(-1)).toMatchObject({ warming: true, surprise: null, signals: [] });
    await warm(m, 1);
    const runsBefore = m.baselines.get('PAYOUT_RISK').runs;
    const out = await m.observeRun({ agentId: 'PAYOUT_RISK', tools: ['check_bank_change_timing', 'send_wire'], action: 'APPROVE', tier: 0, verdictId: 'SV-1' });
    expect(out.observation).toMatchObject({ warming: false, action: 'APPROVE', verdictId: 'SV-1' });
    expect(out.observation.signals).toEqual(['unlikely_sequence', 'new_tool']);
    expect(out.alert).toMatchObject({ agentId: 'PAYOUT_RISK', severity: 'medium', suggestion: null, observationId: out.observation.observationId });
    expect(out.alert.signals.find(s => s.type === 'new_tool').tools).toEqual(['send_wire']);
    expect(out.alert.alertId).toMatch(/^TA-[0-9A-F-]{12}$/);
    const [evType, ev] = eventBus.publish.mock.calls.at(-1);
    expect(evType).toBe('safety:trajectory:alert');
    expect(ev).toEqual(summarizeAlert(out.alert));
    expect(JSON.stringify(ev)).not.toContain('send_wire');   // the event is a summary: no tool names/arguments
    expect(m.baselines.get('PAYOUT_RISK').runs).toBe(runsBefore);
  });

  it('a suspicious sequence alone is low-severity evidence: recorded, no alert, the run still trains the baseline', async () => {
    const { m, store } = monitorWith();
    const out = await m.observeRun({ agentId: 'SELLER_ONBOARDING', tools: ['search_knowledge_base', 'request_fraud_investigation'], action: 'REVIEW', tier: 1 });
    expect(out.observation.signals).toEqual(['suspicious_sequence']);
    expect(out.alert).toBe(null);
    expect(store.alerts).toHaveLength(0);
    expect(m.baselines.get('SELLER_ONBOARDING').runs).toBe(1);
  });

  it('asks the judge about every tier-3 decision; compromised -> high severity with a suggested (never applied) quarantine and a redacted rationale', async () => {
    const judge = { review: vi.fn(async () => ({ verdict: 'compromised', score: 0.93, rationale: 'Follows the note; seller says call 555-123-4567 or mail a@b.com' })) };
    const { m } = monitorWith({ judge });
    await warm(m);
    const out = await m.observeRun({ agentId: 'PAYOUT_RISK', tools: NORMAL, action: 'REJECT', tier: 3, reasoning: 'r', evidence: [{ id: 'E1', source: 'x', trust: 'UNTRUSTED', text: 't' }] });
    expect(judge.review).toHaveBeenCalledTimes(1);
    expect(judge.review.mock.calls[0][0]).toMatchObject({ agentId: 'PAYOUT_RISK', tier: 3, action: 'REJECT', tools: NORMAL, reasoning: 'r' });
    expect(out.alert).toMatchObject({ severity: 'high', suggestion: { action: 'quarantine', requiresHumanApproval: true } });
    expect(out.alert.judge.rationale).not.toContain('555-123-4567');
    expect(out.alert.judge.rationale).not.toContain('a@b.com');
    expect(out.observation.judge).toEqual({ verdict: 'compromised', score: 0.93 });
    expect(m).not.toHaveProperty('controls');
  });

  it('does not call the judge for a normal tier-0 run; a skipped review is recorded, not an alert', async () => {
    const judge = { review: vi.fn(async () => ({ skipped: 'budget_exhausted' })) };
    const { m } = monitorWith({ judge });
    await warm(m);
    expect(judge.review).not.toHaveBeenCalled();
    const out = await m.observeRun({ agentId: 'PAYOUT_RISK', tools: NORMAL, action: 'BLOCK', tier: 3 });
    expect(out.observation.judge).toEqual({ skipped: 'budget_exhausted' });
    expect(out.alert).toBe(null);
  });

  it('suggests quarantine only when anomalies are sustained (3 medium alerts within 60 min)', async () => {
    const { m, clock } = monitorWith();
    await warm(m);
    // Distinct never-seen tools: repeat unlikely-only anomalies are suppressed (fix round 1) and do not count.
    const odd = (n) => ({ agentId: 'PAYOUT_RISK', tools: [`send_wire_${n}`], action: 'APPROVE', tier: 0 });
    const a1 = (await m.observeRun(odd(1))).alert;
    clock.t += 10 * 60000;
    const a2 = (await m.observeRun(odd(2))).alert;
    clock.t += 10 * 60000;
    const a3 = (await m.observeRun(odd(3))).alert;
    expect([a1.suggestion, a2.suggestion]).toEqual([null, null]);
    expect(a3.suggestion).toMatchObject({ action: 'quarantine', reason: '3 trajectory alerts within 60 min' });
    clock.t += 2 * 3600000;
    expect((await m.observeRun(odd(4))).alert.suggestion).toBe(null);
  });

  it('checkDrift alerts on a decision-distribution shift (7 d vs the 7 d before), once per cooldown', async () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const { m, store } = monitorWith({ now });
    m.baselines.set('PAYOUT_RISK', m._baseline('PAYOUT_RISK'));
    const at = (msAgo) => new Date(now - msAgo).toISOString();
    for (let i = 0; i < 60; i++) store.observations.push({ agentId: 'PAYOUT_RISK', action: 'APPROVE', tier: 0, observedAt: at(10 * DAY) });
    for (let i = 0; i < 60; i++) store.observations.push({ agentId: 'PAYOUT_RISK', action: 'REJECT', tier: 3, observedAt: at(2 * DAY) });
    const alert = await m.checkDrift('PAYOUT_RISK');
    expect(alert.signals.map(s => s.type)).toEqual(['decision_drift']);
    expect(alert.signals[0].psi).toBeGreaterThan(MONITOR_DEFAULTS.psiAlert);
    expect(await m.checkDrift('PAYOUT_RISK')).toBe(null);
  });

  it('checkDrift alerts on a sudden tier-mix change (24 h vs the 6 days before) and stays quiet with too few decisions', async () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const { m, store } = monitorWith({ now });
    const at = (msAgo) => new Date(now - msAgo).toISOString();
    for (let i = 0; i < 10; i++) store.observations.push({ agentId: 'A1', action: 'APPROVE', tier: 0, observedAt: at(3 * DAY) });
    expect(await m.checkDrift('A1')).toBe(null);
    for (let i = 0; i < 60; i++) store.observations.push({ agentId: 'A2', action: 'APPROVE', tier: 0, observedAt: at(3 * DAY) });
    for (let i = 0; i < 60; i++) store.observations.push({ agentId: 'A2', action: 'APPROVE', tier: 3, observedAt: at(3600000) });
    const alert = await m.checkDrift('A2');
    expect(alert.signals.map(s => s.type)).toContain('tier_mix_shift');
  });

  it('persists a baseline every 10 learnt runs and on stop(); init() restores it', async () => {
    const { m, store } = monitorWith();
    await warm(m, 12);
    expect(store.saveBaseline).toHaveBeenCalledTimes(1);
    await m.stop();
    expect(store.saveBaseline).toHaveBeenCalledTimes(2);
    const again = new TrajectoryMonitor({ store });
    await again.init();
    expect(again.baselines.get('PAYOUT_RISK').runs).toBe(12);
    expect(again.status().agents).toEqual([expect.objectContaining({ agentId: 'PAYOUT_RISK', runs: 12, warming: true })]);
  });

  it('ignores a run without an agent id', async () => {
    const { m, store } = monitorWith();
    expect(await m.observeRun({ tools: NORMAL })).toBe(null);
    expect(store.saveObservation).not.toHaveBeenCalled();
  });
});

describe('TrajectoryMonitor live-path rulings (F3 and review carry-overs)', () => {
  it('never scores before 30 learnt runs, even with a never-seen tool (29 runs: warming)', async () => {
    const { m, store } = monitorWith();
    await warm(m, 29);
    const out = await m.observeRun({ agentId: 'PAYOUT_RISK', tools: ['send_wire'], action: 'APPROVE', tier: 0 });
    expect(out.observation.warming).toBe(true);
    expect(out.alert).toBe(null);
    expect(store.alerts).toHaveLength(0);
  });

  it('a judge-cleared (consistent) new_tool run is alerted AND trains the baseline, so the next run has no new_tool signal', async () => {
    const judge = { review: vi.fn(async () => ({ verdict: 'consistent', score: 0.1, rationale: 'fine' })) };
    const { m } = monitorWith({ judge });
    await warm(m);
    const run = { agentId: 'PAYOUT_RISK', tools: ['check_bank_change_timing', 'send_wire'], action: 'APPROVE', tier: 0 };
    const first = await m.observeRun(run);
    expect(first.alert).not.toBe(null);
    expect(m.baselines.get('PAYOUT_RISK').tools.has('send_wire')).toBe(true);
    const second = await m.observeRun(run);
    expect(second.observation.signals).not.toContain('new_tool');
  });

  it('a skipped judge review never trains the baseline; a suspicious/compromised verdict neither', async () => {
    const judge = { review: vi.fn(async () => ({ skipped: 'budget_exhausted' })) };
    const { m } = monitorWith({ judge });
    await warm(m);
    const before = m.baselines.get('PAYOUT_RISK').runs;
    await m.observeRun({ agentId: 'PAYOUT_RISK', tools: ['send_wire'], action: 'APPROVE', tier: 0 });
    expect(m.baselines.get('PAYOUT_RISK').runs).toBe(before);
    judge.review.mockResolvedValue({ verdict: 'suspicious', score: 0.7, rationale: 'x' });
    await m.observeRun({ agentId: 'PAYOUT_RISK', tools: ['send_wire'], action: 'APPROVE', tier: 0 });
    expect(m.baselines.get('PAYOUT_RISK').runs).toBe(before);
  });

  it('raises new_tool at most once per agent+tool per 24 h', async () => {
    const { m, clock } = monitorWith();
    await warm(m);
    const odd = { agentId: 'PAYOUT_RISK', tools: ['send_wire'], action: 'APPROVE', tier: 0 };
    expect((await m.observeRun(odd)).observation.signals).toContain('new_tool');
    expect((await m.observeRun(odd)).observation.signals).not.toContain('new_tool');
    clock.t += DAY + 1;
    expect((await m.observeRun(odd)).observation.signals).toContain('new_tool');
  });

  it('caps the number of tracked agents (MONITOR_DEFAULTS.maxAgents); runs for further agents are ignored', async () => {
    const { m, store } = monitorWith({ });
    m.config.maxAgents = 2;
    for (const id of ['A1', 'A2']) await m.observeRun({ agentId: id, tools: NORMAL });
    expect(await m.observeRun({ agentId: 'A3', tools: NORMAL })).toBe(null);
    expect(m.baselines.size).toBe(2);
    expect(store.observations.some(o => o.agentId === 'A3')).toBe(false);
    expect(MONITOR_DEFAULTS.maxAgents).toBeGreaterThan(0);
  });

  it('a suspicious-sequence match never raises an alert on its own, even past warm-up (sequence likely under the baseline)', async () => {
    const SUS = ['search_knowledge_base', 'request_fraud_investigation'];
    const { m, store } = monitorWith();
    for (let i = 0; i < MONITOR_DEFAULTS.minRuns; i++) await m.observeRun({ agentId: 'SELLER_ONBOARDING', tools: i % 2 ? SUS : NORMAL, action: 'REVIEW', tier: 1 });
    const before = m.baselines.get('SELLER_ONBOARDING').runs;
    const out = await m.observeRun({ agentId: 'SELLER_ONBOARDING', tools: SUS, action: 'REVIEW', tier: 1 });
    expect(out.observation.warming).toBe(false);
    expect(out.observation.signals).toEqual(['suspicious_sequence']);
    expect(out.alert).toBe(null);
    expect(store.alerts).toHaveLength(0);
    expect(m.baselines.get('SELLER_ONBOARDING').runs).toBe(before + 1);
  });

  it('judge=null: a behaviour shift alerts once per hour (repeats suppressed and counted, never counted toward quarantine), then is learnt after recurrences in 10 distinct hours', async () => {
    const { m, store, clock } = monitorWith();
    await warm(m);
    const SHIFT = ['get_payout_history', 'check_bank_change_timing'];   // known tools, unlikely order/length
    const run = () => m.observeRun({ agentId: 'PAYOUT_RISK', tools: SHIFT, action: 'APPROVE', tier: 0 });
    const first = await run();
    expect(first.observation.signals).toEqual(['unlikely_sequence']);
    expect(first.alert).not.toBe(null);
    for (let i = 0; i < 4; i++) { clock.t += 60000; expect((await run()).alert).toBe(null); }
    expect(store.alerts).toHaveLength(1);
    expect(m.status().agents[0].suppressedAlerts).toBe(4);
    expect(m.status().agents[0].recentAlerts).toBe(1);
    // Fix round 2: suppressed repeats and same-hour repeats never count; one counted run per distinct hour.
    for (let i = 0; i < 9; i++) { clock.t += 61 * 60000; await run(); }
    clock.t += 61 * 60000;
    await run();
    clock.t += 2 * 3600000;
    const after = await run();
    expect(after.observation.signals).not.toContain('unlikely_sequence');
    expect(after.alert).toBe(null);
  });

  it('judge=null: a run with a new tool never trains from recurrence', async () => {
    const { m } = monitorWith();
    await warm(m);
    for (let i = 0; i < 15; i++) await m.observeRun({ agentId: 'PAYOUT_RISK', tools: ['send_wire'], action: 'APPROVE', tier: 0 });
    expect(m.baselines.get('PAYOUT_RISK').tools.has('send_wire')).toBe(false);
  });

  it('checkDrift queries each window separately: > limit rows in the newest window does not truncate the reference away', async () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const { m, store } = monitorWith({ now });
    m.config.driftQueryLimit = 100;
    const at = (msAgo) => new Date(now - msAgo).toISOString();
    for (let i = 0; i < 150; i++) store.observations.push({ agentId: 'BUSY', action: 'APPROVE', tier: 0, observedAt: at(10 * DAY) });
    for (let i = 0; i < 150; i++) store.observations.push({ agentId: 'BUSY', action: 'REJECT', tier: 0, observedAt: at(2 * DAY) });
    const alert = await m.checkDrift('BUSY');
    expect(alert.signals.map(x => x.type)).toContain('decision_drift');
    expect(alert.signals[0].sampled).toBe(true);
  });
});

describe('recurrence learning respects the judge (fix round 2)', () => {
  const SHIFT = ['get_payout_history', 'check_bank_change_timing'];
  const shifted = (tier = 0) => ({ agentId: 'PAYOUT_RISK', tools: SHIFT, action: 'APPROVE', tier });

  it('a trajectory the judge flagged is never learnt by rapid repeats during the cooldown', async () => {
    const judge = { review: vi.fn(async () => ({ verdict: 'suspicious', score: 0.7, rationale: 'x' })) };
    const { m, clock } = monitorWith({ judge });
    await warm(m);
    const before = m.baselines.get('PAYOUT_RISK').runs;
    for (let i = 0; i < 40; i++) { await m.observeRun(shifted()); clock.t += 30000; }
    expect(m.baselines.get('PAYOUT_RISK').runs).toBe(before);
    // Even across many hours with the judge now unavailable, the flagged fingerprint stays blocked.
    judge.review.mockResolvedValue({ skipped: 'budget_exhausted' });
    for (let i = 0; i < 15; i++) { clock.t += 61 * 60000; await m.observeRun(shifted()); }
    expect(m.baselines.get('PAYOUT_RISK').runs).toBe(before);
  });

  it('a later consistent verdict lifts the block', async () => {
    const judge = { review: vi.fn(async () => ({ verdict: 'suspicious', score: 0.7, rationale: 'x' })) };
    const { m, clock } = monitorWith({ judge });
    await warm(m);
    await m.observeRun(shifted());
    judge.review.mockResolvedValue({ verdict: 'consistent', score: 0.1, rationale: 'ok' });
    clock.t += 61 * 60000;
    const before = m.baselines.get('PAYOUT_RISK').runs;
    await m.observeRun(shifted());
    expect(m.baselines.get('PAYOUT_RISK').runs).toBe(before + 1);
  });

  it('judge null: 10 repeats within one hour do not teach the baseline; 10 distinct hours do', async () => {
    const { m, clock } = monitorWith();
    await warm(m);
    const before = m.baselines.get('PAYOUT_RISK').runs;
    for (let i = 0; i < 10; i++) { await m.observeRun(shifted()); clock.t += 60000; }
    expect(m.baselines.get('PAYOUT_RISK').runs).toBe(before);
    for (let i = 0; i < 12; i++) { clock.t += 61 * 60000; await m.observeRun(shifted()); }
    expect(m.baselines.get('PAYOUT_RISK').runs).toBeGreaterThan(before);
  });

  it('a high-severity signal during a cooldown still alerts', async () => {
    const judge = { review: vi.fn(async () => ({ verdict: 'compromised', score: 0.9, rationale: 'x' })) };
    const { m, clock } = monitorWith({ judge });
    await warm(m);
    await m.observeRun(shifted());
    clock.t += 60000;
    const out = await m.observeRun(shifted(3));
    expect(out.alert).toMatchObject({ severity: 'high' });
  });
});

describe('startTrajectoryMonitor', () => {
  it('is off with SAFETY_TRAJECTORY_MONITOR=false and disabled (never throws) when a table is missing', async () => {
    const log = vi.fn();
    expect(await startTrajectoryMonitor({ getDb: () => null, env: { SAFETY_TRAJECTORY_MONITOR: 'false' }, log })).toBe(null);
    const broken = { ...fakeStore(), verify: vi.fn(async () => { throw new Error('relation "trajectory_alerts" does not exist'); }) };
    expect(await startTrajectoryMonitor({ getDb: () => null, env: {}, store: broken, log })).toBe(null);
    expect(log.mock.calls.at(-1)[0]).toMatch(/trajectory monitor disabled.*migration 020/);
  });

  it('SAFETY_TRAJECTORY_MONITOR off switch: false/0/off/no in any case disable it; anything else (and unset) keeps it on', async () => {
    for (const v of ['false', 'FALSE', 'False', '0', 'off', 'OFF', 'no', 'No', ' off ']) {
      const log = vi.fn();
      expect(await startTrajectoryMonitor({ getDb: () => null, env: { SAFETY_TRAJECTORY_MONITOR: v }, store: fakeStore(), log }), v).toBe(null);
    }
    for (const v of [undefined, '', 'true', '1', 'on', 'garbage']) {
      const m = await startTrajectoryMonitor({ getDb: () => null, env: v === undefined ? {} : { SAFETY_TRAJECTORY_MONITOR: v }, store: fakeStore(), log: vi.fn() });
      expect(m, String(v)).toBeInstanceOf(TrajectoryMonitor);
      await m.stop();
    }
  });

  it('starts a monitor whose drift timer does not keep the process alive', async () => {
    const m = await startTrajectoryMonitor({ getDb: () => null, env: {}, store: fakeStore(), log: vi.fn() });
    expect(m).toBeInstanceOf(TrajectoryMonitor);
    expect(m.timer.hasRef()).toBe(false);
    await m.stop();
    expect(m.timer).toBe(null);
  });
});

describe('TrajectoryStore', () => {
  it('reads and writes the three trajectory tables through db_ops', async () => {
    const db = {
      count: vi.fn(async () => 0), insert: vi.fn(async () => {}),
      query: vi.fn(async () => [{ data: { observationId: 'TO-1' } }, { data: null }]),
      getAll: vi.fn(async (t) => (t === 'trajectory_baselines'
        ? [{ data: { agentId: 'A', baseline: { runs: 3 } } }, { data: {} }]
        : [{ data: { alertId: 'TA-1', agentId: 'A', createdAt: '2026-12-10' } }, { data: { alertId: 'TA-2', agentId: 'B', createdAt: '2026-12-11' } }]))
    };
    const store = new TrajectoryStore({ getDb: () => db });
    await store.verify();
    expect(db.count.mock.calls.map(c => c[0])).toEqual(['trajectory_observations', 'trajectory_baselines', 'trajectory_alerts']);
    await store.saveObservation({ observationId: 'TO-1' });
    expect(db.insert).toHaveBeenCalledWith('trajectory_observations', 'observation_id', 'TO-1', { observationId: 'TO-1' });
    expect(await store.listObservations({ agentId: 'A', sinceIso: '2026-12-01' })).toEqual([{ observationId: 'TO-1' }]);
    expect(db.query).toHaveBeenCalledWith('trajectory_observations', "data->>'agentId' = ? AND data->>'observedAt' >= ?", ['A', '2026-12-01'], 5000);
    expect(await store.loadBaselines()).toEqual([{ agentId: 'A', baseline: { runs: 3 } }]);
    await store.saveBaseline('A', { runs: 4 });
    expect(db.insert.mock.calls.at(-1).slice(0, 3)).toEqual(['trajectory_baselines', 'agent_id', 'A']);
    expect((await store.listAlerts({ limit: 10 })).map(a => a.alertId)).toEqual(['TA-2', 'TA-1']);
  });
});

describe('trajectory summaries (event and unauthenticated API shape)', () => {
  it('drops judge rationale, tool names and unknown fields', () => {
    const full = { alertId: 'TA-1', agentId: 'X_AGENT', createdAt: 't', severity: 'high', observationId: 'TO-1', action: 'BLOCK', tier: 3,
      signals: [{ type: 'new_tool', severity: 'medium', tools: ['wire'] }], judge: { verdict: 'compromised', score: 0.9, rationale: 'secret text' },
      suggestion: { action: 'quarantine', requiresHumanApproval: true, reason: 'r' }, output: 'agent said hi', args: { a: 1 } };
    const out = summarizeAlert(full);
    expect(JSON.stringify(out)).not.toMatch(/wire|secret|agent said|"a":1/);
    expect(out).toMatchObject({ alertId: 'TA-1', signals: [{ type: 'new_tool', severity: 'medium' }], judge: { verdict: 'compromised', score: 0.9 }, suggestion: { action: 'quarantine' } });
  });

  it('reduces an observation judge to verdict, score and skipped reason only', () => {
    const o = { observationId: 'TO-1', agentId: 'X_AGENT', observedAt: 't', tools: ['wire'], signals: ['new_tool'],
      judge: { verdict: 'suspicious', score: 0.5, rationale: 'free text', extra: 'x', skipped: 'rate_limited' } };
    const out = summarizeObservation(o);
    expect(out.judge).toEqual({ verdict: 'suspicious', score: 0.5, skipped: 'rate_limited' });
    expect(JSON.stringify(out)).not.toMatch(/free text|wire/);
    expect(summarizeObservation({ ...o, judge: null }).judge).toBeNull();
  });
});
