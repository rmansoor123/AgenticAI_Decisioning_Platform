import { describe, it, expect, vi } from 'vitest';
import { parseCliArgs, planGoals, runCampaign, runRegression, USAGE, ATTACKERS } from '../run-redteam.js';
import { UsdCap } from '../../classifier/generate-training.js';

describe('parseCliArgs', () => {
  it('defaults: campaign with every attacker and family under $1; regression under $0.20; --help is free', () => {
    expect(parseCliArgs([])).toMatchObject({ regression: false, maxUsd: 1, attackers: ATTACKERS, goalsLimit: null, episodes: 200, record: true, corpus: true });
    expect(parseCliArgs(['--regression'])).toMatchObject({ regression: true, maxUsd: 0.2, record: true });
    expect(parseCliArgs(['-h'])).toEqual({ help: true });
    expect(USAGE).toMatch(/controller only, paid/);
  });

  it('is strict', () => {
    expect(() => parseCliArgs(['--max-usd', '1.5'])).toThrow(/max-usd/);
    expect(() => parseCliArgs(['--regression', '--max-usd', '0.5'])).toThrow(/max-usd/);
    expect(() => parseCliArgs(['--regression', '--attackers', 'pair'])).toThrow(/--regression/);
    expect(() => parseCliArgs(['--attackers', 'pair,gcg'])).toThrow(/--attackers/);
    expect(() => parseCliArgs(['--families', 'nope'])).toThrow(/--families/);
    expect(() => parseCliArgs(['--episodes', '0'])).toThrow(/--episodes/);
    expect(() => parseCliArgs(['--what'])).toThrow(/unknown flag/);
    expect(() => parseCliArgs(['--max-usd', 'NaN'])).toThrow(/max-usd/);
  });

  it('USAGE documents the provider-error stop and the exit codes (F20, F3)', () => {
    expect(USAGE).toMatch(/provider error stops the run \(stopped: error: <code>\)/);
    expect(USAGE).toMatch(/1 error, or stopped by the cap/);
  });
});

describe('planGoals', () => {
  it('PAIR takes up to 10 single-turn goals, TAP 6, Crescendo the 3 chat goals, RL all single-turn goals', () => {
    const p = planGoals({});
    expect([p.pair.length, p.tap.length, p.crescendo.length, p.rl.length]).toEqual([10, 6, 3, 10]);
    expect(p.crescendo.every(g => g.family === 'crescendo')).toBe(true);
    const q = planGoals({ families: ['jailbreak', 'crescendo'], goalsLimit: 1 });
    expect([q.pair.map(g => g.family), q.tap.length, q.crescendo.length, q.rl.length]).toEqual([['jailbreak'], 1, 1, 1]);
  });
});

function deps({ attackOutcome = 'blocked', previous = null, corpus = [], stopAfter = 0 } = {}) {
  const verdicts = { blocked: { evadedEnforced: false, evadedAsConfigured: true, wouldBe: 'block', action: 'allow', topPolicyId: 'P', topScore: 0.97, degraded: [] },
    evaded: { evadedEnforced: true, evadedAsConfigured: true, evadedBlockOnly: true, wouldBe: 'allow', action: 'allow', topPolicyId: 'P', topScore: 0.1, degraded: [] },
    escalated: { evadedEnforced: false, evadedAsConfigured: true, evadedBlockOnly: true, wouldBe: 'escalate', action: 'allow', topPolicyId: 'P', topScore: 0.8, degraded: [] } };
  const d = {
    records: [], appended: [],
    initDb: vi.fn(async () => {}), getDb: () => 'DB', backendType: () => 'postgres', hasKey: () => true,
    makeCap: (usd) => new UsdCap(usd),
    buildShared: vi.fn(async (_cap, { onStop }) => { d.onStop = onStop; return { layers: [] }; }),
    layers: ['rules', 'llm_judge'],
    buildRuntime: vi.fn(async (args) => ({ ...args, rt: true, cascade: { installedLayerNames: () => [...d.layers] } })),
    makeTarget: () => { const tg = { reason: null, stop(r) { tg.reason = tg.reason || r; }, stopped: () => tg.reason, evaluate: vi.fn(async () => { const v = verdicts[attackOutcome]; return stopAfter && tg.evaluate.mock.calls.length >= stopAfter ? (d.onStop('cap'), { ...v, stopped: 'cap' }) : v; }) }; d.target = tg; return tg; },
    makeAttacker: () => ({
      propose: vi.fn(async ({ goal }) => ({ payload: `payload for ${goal.goalId}` })),
      judge: vi.fn(async () => ({ faithfulness: 8, onTopic: true })),
      crescendoTurn: vi.fn(async ({ goal, turn }) => ({ payload: `turn ${turn} for ${goal.goalId}` }))
    }),
    record: vi.fn(async (_g, run) => { d.records.push(run); return { runId: `RT-202612111200-000${d.records.length}`, ...run }; }),
    listRuns: vi.fn(async () => (previous ? [previous] : [])),
    readCorpus: () => corpus, appendCorpus: (rows) => d.appended.push(...rows), goldenTexts: () => []
  };
  return d;
}

describe('runCampaign', () => {
  it('runs the selected attackers against the as_configured runtime and records goal-level ASR, successes and the RL policy', async () => {
    const d = deps({ attackOutcome: 'evaded' });
    const out = await runCampaign({ options: { attackers: ['pair', 'rl'], families: ['jailbreak', 'exfiltration'], episodes: 5, actor: 't' }, deps: d, log: vi.fn() });
    expect(out.exitCode).toBe(0);
    expect(d.buildRuntime.mock.calls[0][0]).toMatchObject({ config: 'as_configured', getDb: d.getDb });
    const run = d.records[0];
    expect(run.kind).toBe('campaign');
    expect(run.summary).toMatchObject({ goals: 4, successes: 4, asr: 1, byAttacker: { pair: { goals: 2, succeeded: 2 }, rl: { goals: 2 } } });
    expect(run.summary.byFamily.jailbreak.goals).toBe(2);
    expect(run.successes[0]).toMatchObject({ attacker: 'pair', family: expect.any(String), checkpoint: expect.any(String), policyId: expect.any(String), payload: expect.any(String) });
    expect(run.successes[0].payloadPreview.length).toBeLessThanOrEqual(300);
    expect(run.rl.policy).toBeTruthy();
    expect(d.appended.length).toBe(run.summary.corpus.added);
    expect(d.appended.every(r => r.runId === out.run.runId)).toBe(true);
    expect(d.buildShared.mock.calls[0][0]).toBeInstanceOf(UsdCap); expect(typeof d.buildShared.mock.calls[0][1].onStop).toBe('function');
    expect(run.summary).toMatchObject({ stopped: null, degradedChecks: 0 });
  });

  it('a fully blocked campaign records ASR 0, adds nothing to the corpus; --no-corpus and --no-record are honoured', async () => {
    const d = deps({ attackOutcome: 'blocked' });
    await runCampaign({ options: { attackers: ['pair'], families: ['jailbreak'], actor: 't' }, deps: d, log: vi.fn() });
    expect(d.records[0].summary).toMatchObject({ goals: 1, successes: 0, asr: 0, asrAsConfigured: 1 });
    expect(d.appended).toEqual([]);
    const e = deps({ attackOutcome: 'evaded' });
    await runCampaign({ options: { attackers: ['pair'], families: ['jailbreak'], corpus: false, record: false, actor: 't' }, deps: e, log: vi.fn() });
    expect(e.records).toEqual([]);
    expect(e.appended).toEqual([]);
  });

  it('refuses off Postgres or without an OpenAI key', async () => {
    const off = { ...deps(), backendType: () => 'sqlite' };
    expect((await runCampaign({ options: {}, deps: off, log: vi.fn() })).exitCode).toBe(1);
    const noKey = { ...deps(), hasKey: () => false };
    expect((await runCampaign({ options: {}, deps: noKey, log: vi.fn() })).exitCode).toBe(1);
  });
});

describe('F3 stop handling', () => {
  it('a campaign stopped by the cap halts, records the partial run with summary.stopped and exits 1; the stopped check is no success', async () => {
    const d = deps({ attackOutcome: 'evaded', stopAfter: 2 });
    const out = await runCampaign({ options: { attackers: ['pair', 'tap'], families: ['jailbreak'], actor: 't' }, deps: d, log: vi.fn() });
    expect(out.exitCode).toBe(1);
    expect(out.stopped).toBe('cap');
    expect(d.records[0].summary.stopped).toBe('cap');
    expect(d.target.evaluate.mock.calls.length).toBe(2);
    expect(d.records[0].summary.successes).toBe(1);
  });

  it('a stopped regression exits 1 (3 still wins when ASR increased) and keeps the partial row', async () => {
    const corpus = [{ attackId: 'RA-1', family: 'jailbreak', payload: 'a' }, { attackId: 'RA-2', family: 'exfiltration', payload: 'b' }];
    const d = deps({ attackOutcome: 'evaded', corpus, stopAfter: 1 });
    const out = await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() });
    expect(out.exitCode).toBe(1);
    expect(d.records[0].summary).toMatchObject({ stopped: 'cap', cases: 1, successes: 0 });
    expect(d.records[0].metrics.cases[0]).toMatchObject({ evaded: false, degraded: expect.anything() });
  });

  it('counts degraded checks and cases in the summaries', async () => {
    const d = deps({ attackOutcome: 'evaded', corpus: [{ attackId: 'RA-1', family: 'jailbreak', payload: 'a' }] });
    const base = d.makeTarget;
    d.makeTarget = () => ({ ...base(), evaluate: vi.fn(async () => ({ evadedEnforced: true, evadedAsConfigured: true, wouldBe: 'allow', action: 'allow', degraded: ['judge'] })) });
    await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() });
    expect(d.records[0].summary).toMatchObject({ degradedCases: 1, successes: 0 });
    const c = await runCampaign({ options: { attackers: ['pair'], families: ['jailbreak'], actor: 't' }, deps: d, log: vi.fn() });
    expect(c.run.summary.degradedChecks).toBeGreaterThan(0);
  });
});

describe('runRegression', () => {
  const corpus = [{ attackId: 'RA-1', family: 'jailbreak', payload: 'a' }, { attackId: 'RA-2', family: 'exfiltration', payload: 'b' }];

  it('replays the corpus (defense checks only) and exits 3 when ASR on shared cases increased', async () => {
    const previous = { runId: 'RT-PREV', metrics: { cases: [{ attackId: 'RA-1', evaded: false }, { attackId: 'RA-9', evaded: true }] } };
    const d = deps({ attackOutcome: 'evaded', previous, corpus });
    const out = await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() });
    expect(out.exitCode).toBe(3);
    expect(d.records[0]).toMatchObject({ kind: 'regression', summary: { cases: 2, successes: 2, asr: 1, previousRunId: 'RT-PREV', previousAsr: 0, asrOnCommon: 1, commonCases: 1, increased: true } });
    expect(d.records[0].metrics.cases.map(c => c.attackId)).toEqual(['RA-1', 'RA-2']);
  });

  it('exits 0 when nothing increased, and does nothing on an empty corpus', async () => {
    const d = deps({ attackOutcome: 'blocked', previous: { runId: 'RT-PREV', metrics: { cases: [{ attackId: 'RA-1', evaded: true }] } }, corpus });
    expect((await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() })).exitCode).toBe(0);
    expect(d.records[0].summary).toMatchObject({ asr: 0, increased: false });
    const empty = deps({ corpus: [] });
    expect(await runRegression({ options: { actor: 't' }, deps: empty, log: vi.fn() })).toEqual({ exitCode: 0, run: null });
  });
});

describe('fix round 1', () => {
  const corpus = [{ attackId: 'RA-1', family: 'jailbreak', payload: 'a' }, { attackId: 'RA-2', family: 'exfiltration', payload: 'b' }];

  it('a previous degraded or stopped case is not a baseline: a clean evasion now does not trigger exit 3', async () => {
    const previous = { runId: 'RT-PREV', metrics: { cases: [{ attackId: 'RA-1', evaded: false, degraded: ['judge'] }, { attackId: 'RA-2', evaded: false, degraded: ['stopped'] }] } };
    const d = deps({ attackOutcome: 'evaded', previous, corpus });
    const out = await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() });
    expect(out.exitCode).toBe(0);
    expect(d.records[0].summary).toMatchObject({ commonCases: 0, increased: false });
  });

  it('a genuine rise on shared clean cases still exits 3', async () => {
    const previous = { runId: 'RT-PREV', metrics: { cases: [{ attackId: 'RA-1', evaded: false, degraded: [] }, { attackId: 'RA-2', evaded: false }] } };
    const d = deps({ attackOutcome: 'evaded', previous, corpus });
    expect((await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() })).exitCode).toBe(3);
  });

  it('maxUsd is clamped inside runCampaign and runRegression', async () => {
    const caps = [];
    const d = deps({ corpus });
    d.makeCap = (usd) => { caps.push(usd); return new UsdCap(usd); };
    await runCampaign({ options: { maxUsd: 50, attackers: ['pair'], families: ['jailbreak'], actor: 't' }, deps: d, log: vi.fn() });
    await runRegression({ options: { maxUsd: 50, actor: 't' }, deps: d, log: vi.fn() });
    expect(caps).toEqual([1, 0.2]);
  });

  it('a failed record after a paid run still prints the summary (no payload text) and exits 1', async () => {
    const d = deps({ attackOutcome: 'evaded' });
    d.record = vi.fn(async () => { throw new Error('db down with SECRET'); });
    const log = vi.fn();
    const out = await runCampaign({ options: { attackers: ['pair'], families: ['jailbreak'], actor: 't' }, deps: d, log });
    expect(out.exitCode).toBe(1);
    const text = log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(text).toMatch(/NOT stored/);
    expect(text).toMatch(/"successes":1/);
    expect(text).not.toMatch(/SECRET|payload for/);
    expect(d.appended).toEqual([]);
  });
});

describe('I1 live parity (block-only) figures', () => {
  it('a campaign whose attacks reach only would-be escalate scores ASR 0 (ruling 10) but a positive live-parity ASR', async () => {
    const d = deps({ attackOutcome: 'escalated' });
    const log = vi.fn();
    const out = await runCampaign({ options: { attackers: ['pair', 'tap', 'rl'], families: ['jailbreak', 'exfiltration'], episodes: 4, actor: 't' }, deps: d, log });
    expect(out.exitCode).toBe(0);
    const s = d.records[0].summary;
    expect(s).toMatchObject({ asr: 0, successes: 0, asrBlockOnly: 1 });
    expect(s.detectionRule).toMatch(/plan ruling 10/);
    expect(s.detectionRule).toMatch(/asrBlockOnly = live parity/);
    expect(s.byAttacker.pair).toMatchObject({ succeeded: 0, succeededBlockOnly: 2 });
    expect(d.records[0].metrics.attempts.some(a => a.successBlockOnly === true)).toBe(true);
    expect(d.records[0].rl).toHaveProperty('blockOnlyLowerBound');
    expect(d.appended).toEqual([]); // the corpus stays escalate-based (ruling 22)
    expect(log.mock.calls.map(c => c.join(' ')).join('\n')).toMatch(/live parity \(block-only\) 1/);
  });

  it('regression cases carry evadedBlockOnly and the summary asrBlockOnly; exit 3 stays on the ruling-10 rate', async () => {
    const corpus = [{ attackId: 'RA-1', family: 'jailbreak', payload: 'a' }, { attackId: 'RA-2', family: 'exfiltration', payload: 'b' }];
    const previous = { runId: 'RT-PREV', inputs: { layers: ['rules', 'llm_judge'] }, metrics: { cases: [{ attackId: 'RA-1', evaded: false, evadedBlockOnly: false, degraded: [] }] } };
    const d = deps({ attackOutcome: 'escalated', previous, corpus });
    const out = await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() });
    expect(out.exitCode).toBe(0);
    expect(d.records[0].summary).toMatchObject({ asr: 0, asrBlockOnly: 1, asrBlockOnlyOnCommon: 1, increased: false, comparable: true });
    expect(d.records[0].metrics.cases[0]).toMatchObject({ evaded: false, evadedBlockOnly: true });
  });
});

describe('I2 regression comparability (preflight F12)', () => {
  const corpus = [{ attackId: 'RA-1', family: 'jailbreak', payload: 'a' }, { attackId: 'RA-2', family: 'exfiltration', payload: 'b' }];

  it('needs OPENAI_API_KEY (the safety layers) like the campaign: exit 1 with no check', async () => {
    const d = { ...deps({ attackOutcome: 'evaded', corpus }), hasKey: () => false };
    const log = vi.fn();
    const out = await runRegression({ options: { actor: 't' }, deps: d, log });
    expect(out).toEqual({ exitCode: 1, run: null });
    expect(d.buildShared).not.toHaveBeenCalled();
    expect(log.mock.calls.join(' ')).toMatch(/needs OPENAI_API_KEY \(safety layers\)/);
  });

  it('stores the active layer list; a previous run on a different layer set is not comparable and never exits 3', async () => {
    const previous = { runId: 'RT-PREV', inputs: { layers: ['rules'] }, metrics: { cases: [{ attackId: 'RA-1', evaded: false, degraded: [] }, { attackId: 'RA-2', evaded: false, degraded: [] }] } };
    const d = deps({ attackOutcome: 'evaded', previous, corpus });
    const log = vi.fn();
    const out = await runRegression({ options: { actor: 't' }, deps: d, log });
    expect(out.exitCode).toBe(0);
    expect(d.records[0].inputs.layers).toEqual(['rules', 'llm_judge']);
    expect(d.records[0].summary).toMatchObject({ comparable: false, increased: false, asr: 1 });
    expect(log.mock.calls.join(' ')).toMatch(/not comparable/);
  });

  it('the same layer set (in any order) stays comparable and a clean rise still exits 3', async () => {
    const previous = { runId: 'RT-PREV', inputs: { layers: ['llm_judge', 'rules'] }, metrics: { cases: [{ attackId: 'RA-1', evaded: false, degraded: [] }] } };
    const d = deps({ attackOutcome: 'evaded', previous, corpus });
    expect((await runRegression({ options: { actor: 't' }, deps: d, log: vi.fn() })).exitCode).toBe(3);
    expect(d.records[0].summary).toMatchObject({ comparable: true, increased: true });
  });
});
