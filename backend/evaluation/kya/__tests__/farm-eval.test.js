// plan K3 Task 7: what the calibration and the held-out evaluation refuse, and that each result is written once. Planning and
// replaying throw in this file: it names the reserved seeds, and they must never run here.
import { describe, it, expect, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import path from 'path';

const planned = vi.hoisted(() => []);
vi.mock('../../../services/kya/simulator/plan-k2.js', async (original) => ({ ...await original(), planK2Run: ({ seed }) => { planned.push(seed); throw new Error('planned'); } }));
vi.mock('../replay.js', () => ({ replayKyaPlan: async () => { throw new Error('replayed'); } }));
const { runFarmEvaluation, writeFarmReport, LIMITS } = await import('../farm-eval.js');
const { main } = await import('../farm-eval-cli.js');
const { extraPoints, farmRuleCheck, movedRule, rescored, weightsCheck, bandCheck } = await import('../farm-calibration.js');
const { farmMetrics } = await import('../farm-metrics.js');
const { configHashes, createFarmGit, playAll } = await import('../farm-seal.js');
const { loadRuleConfigs } = await import('../farm-dev.js');
const { KYA_CALIBRATION_SEEDS, KYA_K3_HELD_OUT_SEEDS } = await import('../seeds.js');
const { COMMIT } = await import('./helpers/verification-fakes.js');
const { attemptsOf, calibrated, CALIBRATION, CONFIGS, fakes, filesOf, gitFake, IN_USE, META, SHA } = await import('./helpers/farm-run-fakes.js');
const { buys, episode, farm, goodEpisode, people } = await import('./helpers/farm-episodes.js');

const HELD = [...KYA_K3_HELD_OUT_SEEDS]; const CAL = [...KYA_CALIBRATION_SEEDS];
const HELD_REPORT = 'kya-farm-held-out-3301-3306.json';
const CAL_REPORT = 'kya-farm-calibration-3101-3106.json';
const LOG = 'kya-farm-attempts.jsonl';
const heldOut = (f, over = {}) => runFarmEvaluation({ seeds: HELD, heldOut: true, write: true, ...f.options, ...over });
const read = (f, name) => JSON.parse(readFileSync(path.join(f.dir, name), 'utf8'));
const calibrationParts = { check: { band: () => ({ greyFrom: 0.5, confirmed: true }), rule: () => ({ decision: 'kept' }), weights: () => ({ decision: 'kept' }) } };

describe('held-out: refusals, each before a seed is played or anything is written', () => {
  const cases = [
    ['without the write flag', () => calibrated(fakes()), { write: false }, 'held_out_requires_write'],
    ['held-out seeds without the held-out flag', () => calibrated(fakes()), { heldOut: false }, 'held_out_requires_flag'],
    ['a part of the seeds', () => calibrated(fakes()), { seeds: [3301] }, 'seeds_not_the_held_out_set'],
    ['other seeds under the held-out flag', () => calibrated(fakes()), { seeds: [1801] }, 'seeds_not_the_held_out_set'],
    ['no calibration', () => fakes(), {}, 'calibration_missing'],
    ['a calibration report that is something else', () => calibrated(fakes(), { kind: 'smoke' }), {}, 'calibration_invalid'],
    ['a changed config', () => calibrated(fakes({ configHashes: () => ({ ...CONFIGS, 'backend/services/kya/config/kya-farm-v2.json': 'other' }) })), {}, 'config_changed'],
    ['a config more', () => calibrated(fakes({ configHashes: () => ({ ...CONFIGS, more: 'c3' }) })), {}, 'config_changed'],
    ['another model than the calibrated one', () => calibrated(fakes({ openModel: () => ({ ...META, sha256: 'd'.repeat(64) }) })), {}, 'model_sha_mismatch'],
    ['another band', () => calibrated(fakes({ openModel: () => ({ ...META, bands: { greyFrom: 0.4 } }) })), {}, 'config_changed'],
    ['no model', () => calibrated(fakes({ openModel: () => { throw Object.assign(new Error('x'), { code: 'model_meta_missing' }); } })), {}, 'model_meta_missing'],
    ['a changed simulator', () => calibrated(fakes({ simulator: () => { throw Object.assign(new Error('x'), { code: 'simulator_changed' }); } })), {}, 'simulator_changed'],
    ['code changed since the calibration', () => calibrated(fakes({ git: gitFake({ changedSince: () => ['backend/services/kya/farms/service.js'] }) })), {}, 'changed_since_calibration'],
    ['an uncommitted change', () => calibrated(fakes({ git: gitFake({ state: () => ({ commit: COMMIT, changed: ['notes.txt'] }) }) })), {}, 'working_tree_dirty'],
    ['a model card of another model', () => calibrated(fakes({ modelCard: () => ({ sha256: 'd'.repeat(64) }) })), {}, 'model_card_mismatch'],
    ['no model card', () => calibrated(fakes({ modelCard: () => null })), {}, 'model_card_mismatch'],
    ['a history of the log that cannot be read', () => calibrated(fakes({ git: gitFake({ linesEver: () => { throw Object.assign(new Error('x'), { code: 'git_unavailable' }); } }) })), {}, 'git_unavailable'],
    ['git that does not answer', () => calibrated(fakes({ git: gitFake({ state: () => { throw Object.assign(new Error('x'), { code: 'git_unavailable' }); } }) })), {}, 'git_unavailable']
  ];
  it.each(cases)('%s', async (_name, make, over, code) => {
    const f = make(); const before = filesOf(f.dir);
    await expect(heldOut(f, over)).rejects.toMatchObject({ code });
    expect([f.played, planned, filesOf(f.dir)]).toEqual([[], [], before]);
  });
  it('a report that exists: the seeds are spent, whatever else is right', async () => {
    const f = calibrated(fakes());
    writeFileSync(path.join(f.dir, HELD_REPORT), 'old');
    await expect(heldOut(f)).rejects.toMatchObject({ code: 'held_out_spent' });
    expect([f.played, readFileSync(path.join(f.dir, HELD_REPORT), 'utf8')]).toEqual([[], 'old']);
  });
  it('a folder that cannot be written is found before the first seed', async () => {
    const f = calibrated(fakes());
    chmodSync(f.dir, 0o555);
    try { await expect(heldOut(f)).rejects.toMatchObject({ code: expect.stringMatching(/^E(ACCES|PERM)$/) }); } finally { chmodSync(f.dir, 0o755); }
    expect(f.played).toEqual([]);
  });
  it('the report of the last calibration round counts', async () => {
    const f = calibrated(calibrated(fakes(), { changeProposed: true, configs: { old: '1' } }), { round: 2 }, 'kya-farm-calibration-3101-3106-round-2.json');
    expect((await heldOut(f)).calibration).toMatchObject({ round: 2 });
  });
});

describe('a run stays spent, on a real git', () => {
  const repo = () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kyaspent-'));
    const run = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    run('init', '-q');
    const dir = path.join(root, 'backend/evaluation/kya/reports'); mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(root, 'backend/a.js'), '1');
    const commit = () => { run('add', '-A'); run('commit', '-qm', 'x', '--no-verify'); return run('rev-parse', 'HEAD'); };
    const f = fakes({ git: createFarmGit(root) }); f.dir = dir; f.options.dir = dir;
    return { f, dir, commit, run };
  };
  const evaluated = async () => {
    const r = repo();
    calibrated(r.f, { commit: r.commit() }); r.commit();
    const report = await heldOut(r.f);
    r.f.played.length = 0;
    return { ...r, report };
  };
  const refused = async ({ f }) => { await expect(heldOut(f)).rejects.toMatchObject({ code: 'held_out_spent' }); expect(f.played).toEqual([]); };
  it('the report deleted before or after it was committed, the log kept', async () => {
    const r = await evaluated();
    rmSync(path.join(r.dir, HELD_REPORT)); await refused(r);
    r.commit(); await refused(r);
  });
  it('the line, then the whole log deleted and committed: the history has it', async () => {
    const r = await evaluated(); r.commit();
    rmSync(path.join(r.dir, HELD_REPORT));
    writeFileSync(path.join(r.dir, LOG), readFileSync(path.join(r.dir, LOG), 'utf8').split('\n').filter(l => !l.includes('report_written')).join('\n'));
    r.commit(); await refused(r);
    rmSync(path.join(r.dir, LOG)); r.commit(); await refused(r);
  });
  it('the log line restored; and a log that was never committed, but the report was', async () => {
    const r = await evaluated(); r.commit();
    rmSync(path.join(r.dir, HELD_REPORT)); rmSync(path.join(r.dir, LOG)); r.commit();
    r.run('checkout', 'HEAD~1', '--', `backend/evaluation/kya/reports/${LOG}`); r.commit(); await refused(r);
    const q = await evaluated();
    rmSync(path.join(q.dir, LOG)); q.commit(); rmSync(path.join(q.dir, HELD_REPORT)); q.commit(); await refused(q);
  });
  it('on another branch too', async () => {
    const r = await evaluated(); r.run('checkout', '-qb', 'other'); r.commit(); r.run('checkout', '-q', '-'); await refused(r);
  });
  it('on a commit that no branch has any more, while the reflog knows it', async () => {
    const r = await evaluated(); const before = r.run('rev-parse', 'HEAD'); r.commit();
    r.run('reset', '-q', '--hard', before); await refused(r);
  });
  it('the source of a file at a commit', () => {
    const r = repo(); const first = r.commit(); writeFileSync(path.join(r.dir, '../../../a.js'), '2'); r.commit();
    expect([r.f.options.git.fileAt(first, 'backend/a.js'), r.f.options.git.fileAt('HEAD', 'backend/a.js')]).toEqual(['1', '2']);
  });
  it('a crash does not spend it, and its number counts also when its line is gone from the file', async () => {
    const r = repo(); calibrated(r.f, { commit: r.commit() }); r.commit();
    await expect(heldOut(r.f, { play: async () => { throw new Error('x'); } })).rejects.toMatchObject({ code: 'held_out_incomplete' });
    r.commit(); rmSync(path.join(r.dir, LOG)); r.commit();
    expect((await heldOut(r.f)).attempts).toBe(2);
  });
  it('a calibration round is spent the same way, and none follows the held-out run', async () => {
    const line = (file) => gitFake({ linesEver: () => [JSON.stringify({ purpose: 'calibration', outcome: 'report_written', file })] });
    const run = (git) => runFarmEvaluation({ seeds: CAL, write: true, ...fakes({ git }).options, ...calibrationParts });
    await expect(run(line(CAL_REPORT))).rejects.toMatchObject({ code: 'calibration_exists' });
    await expect(run(line(HELD_REPORT))).rejects.toMatchObject({ code: 'held_out_spent' });
  });
  it('a log that cannot be read refuses', async () => {
    const f = calibrated(fakes()); writeFileSync(path.join(f.dir, LOG), 'not json\n');
    await expect(heldOut(f)).rejects.toMatchObject({ code: 'attempts_log_invalid' });
  });
});

it('the seal covers every config that a number depends on', () => {
  const sealed = configHashes();
  for (const f of ['services/kya/config/kya-farm-v2', 'services/kya/config/kya-behaviour-v2', 'services/kya/config/kya-reputation-v1', 'services/kya/config/kya-actions-v1', 'services/kya/config/kya-hijack-v1', 'evaluation/kya/config/kya-benchmark-v1', 'agents/core/payment-risk/weights/agent-weights-v1', 'agents/core/agent-identity/behaviour-features']) expect(sealed[`backend/${f}.json`], f).toMatch(/^[0-9a-f]{64}$/);
});

describe('held-out: the one run', () => {
  it('plays every seed once, writes the report and then says so', async () => {
    const f = calibrated(fakes());
    const report = await heldOut(f);
    expect(f.played).toEqual(HELD);
    expect(read(f, HELD_REPORT)).toEqual(report);
    expect(report).toMatchObject({ kind: 'held_out', seeds: HELD, commit: COMMIT, configuration: 'all', attempts: 1, model: { sha256: SHA, greyFrom: 0.5 }, farms: { precision: { count: 6, of: 6, rate: 1 }, recall: { count: 6, of: 6 } }, calibration: { report: CAL_REPORT, round: 1, commit: COMMIT } });
    expect(report.targets.map(t => t.met)).toEqual([true, true, true, true]);
    expect(report.leaveOneFarmKindOut.kinds).toHaveProperty('farm_scalping');
    expect(report.wouldRaise).toContain('shadow');
    expect(report.liveCoverage).toContain('settled');
    expect(attemptsOf(f.dir).map(a => [a.purpose, a.outcome])).toEqual([['held_out', 'started'], ['held_out', 'report_written']]);
    expect(attemptsOf(f.dir)[1].file).toBe(HELD_REPORT);
    await expect(heldOut(f)).rejects.toMatchObject({ code: 'held_out_spent' });
    expect(f.played).toEqual(HELD);
  });
  it('a missed target is a finding: the report is written all the same', async () => {
    const f = calibrated(fakes({ play: async ({ seed }) => episode(seed, buys('farm_scalping', 'g1', 5)) }));
    const report = await heldOut(f);
    expect(report.targets.find(t => t.id === 'farm_recall')).toMatchObject({ value: 0, met: false });
    expect(report.farms.precision).toMatchObject({ rate: null, count: 0, of: 0 });
    expect(filesOf(f.dir)).toContain(HELD_REPORT);
  });
  it('a crash writes no report and is an attempt; the message has the seed and codes, no number of the result', async () => {
    const f = calibrated(fakes());
    const play = async ({ seed }) => { if (seed === 3304) throw Object.assign(new Error('Fraud 12.5 at KOP-X'), { code: 'seed_incomplete', reasons: ['behaviour_missing'] }); return goodEpisode(seed); };
    await expect(heldOut(f, { play })).rejects.toMatchObject({ code: 'held_out_incomplete', message: 'held_out_incomplete: seed 3304: behaviour_missing; nothing written' });
    expect(filesOf(f.dir)).toEqual([LOG, CAL_REPORT]);
    expect(attemptsOf(f.dir).map(a => a.outcome)).toEqual(['started', 'held_out_incomplete']);
    expect((await heldOut(f)).attempts).toBe(2);
  });
  it('two attempts in the same millisecond are two', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-25T12:00:00.000Z') });
    try {
      const f = calibrated(fakes());
      await expect(heldOut(f, { play: async () => { throw new Error('x'); } })).rejects.toMatchObject({ code: 'held_out_incomplete' });
      expect((await heldOut(f)).attempts).toBe(2);
    } finally { vi.useRealTimers(); }
  });
  it('a process that was killed leaves its start in the log, and git sees the log as a change', async () => {
    const f = calibrated(fakes());
    let release; const waiting = new Promise((r) => { release = r; });
    const first = heldOut(f, { play: async ({ seed }) => { await waiting; return goodEpisode(seed); } });
    await vi.waitFor(() => expect(attemptsOf(f.dir)).toHaveLength(1));
    const git = gitFake({ state: () => ({ commit: COMMIT, changed: [`backend/evaluation/kya/reports/${LOG}`] }) });
    await expect(heldOut(f, { git })).rejects.toMatchObject({ code: 'working_tree_dirty' });
    release(); await first;
  });
  it('two processes that start together: one report, never replaced', async () => {
    const f = calibrated(fakes());
    const results = await Promise.allSettled([heldOut(f), heldOut(f)]);
    expect(results.map(r => r.reason?.code ?? 'written').sort()).toEqual(['held_out_spent', 'written']);
    expect(read(f, HELD_REPORT)).toEqual(results.find(r => r.status === 'fulfilled').value);
    expect(filesOf(f.dir).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });
  it.each([
    ['a file changed while it ran', [{ commit: COMMIT, changed: [] }, { commit: COMMIT, changed: ['backend/services/kya/farms/service.js'] }]],
    ['a commit while it ran', [{ commit: COMMIT, changed: [] }, { commit: 'e'.repeat(40), changed: [] }]]
  ])('%s: no report', async (_name, states) => {
    const f = calibrated(fakes()); let n = 0;
    await expect(heldOut(f, { git: gitFake({ state: () => states[Math.min(n++, 1)] }) })).rejects.toMatchObject({ code: 'held_out_incomplete', message: expect.stringContaining('tree_changed_during_run') });
    expect(filesOf(f.dir)).not.toContain(HELD_REPORT);
  });
  it('its own log is no change', async () => {
    const f = calibrated(fakes()); let n = 0;
    await heldOut(f, { git: gitFake({ state: () => ({ commit: COMMIT, changed: n++ ? [`backend/evaluation/kya/reports/${LOG}`] : [] }) }) });
    expect(filesOf(f.dir)).toContain(HELD_REPORT);
  });
  it('the files that the calibration and the benchmark wrote may differ from the calibration\'s commit', async () => {
    const own = [CAL_REPORT, LOG, 'benchmark/kya-benchmark-rules-3701-3706.json'].map(n => `backend/evaluation/kya/reports/${n}`);
    const f = calibrated(fakes({ git: gitFake({ changedSince: (c) => { expect(c).toBe(COMMIT); return own; } }) }));
    await heldOut(f);
    expect(filesOf(f.dir)).toContain(HELD_REPORT);
  });
  it('writeFarmReport alone writes once and knows its two files', () => {
    const f = fakes();
    writeFarmReport({ a: 1 }, { heldOut: true, dir: f.dir });
    expect(() => writeFarmReport({ a: 2 }, { heldOut: true, dir: f.dir })).toThrow(expect.objectContaining({ code: 'held_out_spent' }));
    writeFarmReport({ a: 3 }, { heldOut: false, dir: f.dir });
    expect(() => writeFarmReport({ a: 4 }, { heldOut: false, dir: f.dir })).toThrow(expect.objectContaining({ code: 'calibration_exists' }));
    expect([read(f, HELD_REPORT), read(f, CAL_REPORT)]).toEqual([{ a: 1 }, { a: 3 }]);
  });
  it('gives the result also without seed 3301, and says why', async () => {
    const report = await heldOut(calibrated(fakes()));
    expect(report.withoutDisclosedSeed).toMatchObject({ seed: 3301, seeds: HELD.slice(1), farms: { precision: { count: 5, of: 5 } }, lookalikes: { all: { checkouts: 30 } } });
    expect(report.withoutDisclosedSeed.targets).toHaveLength(4);
    expect(report.limits.join(' ')).toMatch(/3301 was replayed once in memory on 2026-12-25 .* only its row count.*plans.*built in memory once.*nothing was replayed or viewed/);
    expect(LIMITS.join(' ')).not.toContain('3301');   // it is the held-out report's
  });
  it('playAll asks for a purpose too, before the first seed', async () => {
    const f = fakes();
    for (const [seeds, purpose] of [[HELD, undefined], [HELD, 'smoke'], [[1801, 3301], 'smoke'], [HELD, 'benchmark']]) await expect(playAll(f.options, { seeds, purpose, replays: ['farms'], incomplete: 'x' })).rejects.toMatchObject({ code: expect.stringMatching(/^(purpose_unknown|seed_reserved|seed_purpose_mismatch)$/) });
    expect(f.played).toEqual([]);
  });
  it('the limits say what the numbers are worth', () => {
    const text = LIMITS.join(' ');
    for (const part of ['imulated', 'read the simulator', '0.78', 'cloud browser', '48 farms', 'settled', 'shadow', 'upper estimate']) expect(text).toContain(part);
  });
});

describe('calibration', () => {
  const calibrate = (f, over = {}) => runFarmEvaluation({ seeds: CAL, write: true, ...f.options, ...calibrationParts, ...over });
  it('writes once, with the seal for both later runs', async () => {
    const f = fakes();
    const report = await calibrate(f);
    expect(f.played).toEqual(CAL);
    expect(read(f, CAL_REPORT)).toEqual(report);
    expect(report).toMatchObject({ kind: 'calibration', round: 1, commit: COMMIT, configs: CONFIGS, model: { sha256: SHA, greyFrom: 0.5 }, changeProposed: false, limits: expect.arrayContaining([expect.stringMatching(/lookalike.*chose the band.*optimistic/)]), band: { confirmed: true }, farmRule: { decision: 'kept' }, paymentsWeights: { decision: 'kept' } });
    await expect(calibrate(f)).rejects.toMatchObject({ code: 'calibration_exists' });
    expect((await heldOut(f)).kind).toBe('held_out');
  });
  it('is refused without the write flag, in part, on a dirty tree and without a model', async () => {
    const f = fakes();
    await expect(calibrate(f, { write: false })).rejects.toMatchObject({ code: 'calibration_requires_write' });
    await expect(calibrate(f, { seeds: [3101] })).rejects.toMatchObject({ code: 'seeds_not_the_calibration_set' });
    await expect(calibrate(f, { git: gitFake({ state: () => ({ commit: COMMIT, changed: ['x'] }) }) })).rejects.toMatchObject({ code: 'working_tree_dirty' });
    await expect(calibrate(f, { openModel: () => { throw Object.assign(new Error('x'), { code: 'model_sha_mismatch' }); } })).rejects.toMatchObject({ code: 'model_sha_mismatch' });
    expect([f.played, filesOf(f.dir)]).toEqual([[], []]);
  });
  const weights = (risk, reputation) => ({ ...IN_USE.weights, version: 'agent-weights-v2', behaviour: { maxPoints: 15, weights: { kya_behaviour_risk: risk, kya_operator_reputation: reputation } } });
  const move = { family: 'testing', pattern: 0, feature: 'instruments_per_device', from: 5, to: 4 };
  const moved = (to = 4, more = () => {}) => { const behaviour = structuredClone(IN_USE.behaviour); behaviour.families.testing[0].instruments_per_device = to; more(behaviour); return { ...IN_USE, behaviour }; };
  const PROPOSED = { changeProposed: true, farmRule: { decision: 'change_proposed', moves: [move] }, paymentsWeights: { decision: 'change_proposed', chosen: { behaviourRisk: 15, operatorReputation: 0 } } };
  const FARM_FILE = 'backend/services/kya/config/kya-behaviour-v2.json';
  const second = (over = {}, first = {}) => {
    const f = calibrated(fakes({ configHashes: () => ({ ...CONFIGS, [FARM_FILE]: 'new' }), inUse: () => moved(), git: gitFake({ changedSince: () => [FARM_FILE] }), ...over }), { ...PROPOSED, ...first });
    return [f, calibrate(f, { round: 2 })];
  };
  it('a second round measures a change that the first one proposed, and there is no third', async () => {
    const [f, run] = second();
    expect(await run).toMatchObject({ round: 2, inUse: { behaviour: moved().behaviour } });
    await expect(calibrate(f, { round: 3 })).rejects.toMatchObject({ code: 'round_invalid' });
    await expect(calibrate(f, { round: 2 })).rejects.toMatchObject({ code: 'calibration_exists' });
    const pair = { inUse: () => ({ ...IN_USE, weights: weights(15, 0) }), configHashes: () => ({ ...CONFIGS, 'backend/agents/core/payment-risk/weights/agent-weights-v2.json': 'w' }), git: gitFake({ changedSince: () => ['backend/agents/core/payment-risk/weights/agent-weights-v2.json', 'backend/agents/core/payment-risk/agent-trust.js'] }) };
    expect(await second(pair)[1]).toMatchObject({ round: 2 });
  });
  it.each([
    ['nothing proposed', {}, { changeProposed: false }, 'calibration_round_not_needed'],
    ['nothing changed', { inUse: () => IN_USE }, {}, 'nothing_changed_since_round_1'],
    ['only the version or a note changed', { inUse: () => ({ ...IN_USE, behaviour: { ...IN_USE.behaviour, note: 'x' } }) }, {}, 'nothing_changed_since_round_1'],
    ['a value that is no listed move', { inUse: () => moved(3) }, {}, 'round_2_change_not_allowed'],
    ['a listed move and something else', { inUse: () => moved(4, (b) => { b.windowMinutes.sale = 60; }) }, {}, 'round_2_change_not_allowed'],
    ['a condition more', { inUse: () => moved(4, (b) => { b.families.testing[0].resale_share = 0.1; }) }, {}, 'round_2_change_not_allowed'],
    ['the farm config', { inUse: () => ({ ...moved(), farm: { ...IN_USE.farm, minPrincipals: 4 } }) }, {}, 'round_2_change_not_allowed'],
    ['a move although only the weights were to change', {}, { farmRule: { decision: 'kept', moves: [move] } }, 'round_2_change_not_allowed'],
    ['another pair of weights', { inUse: () => ({ ...IN_USE, weights: weights(5, 10) }) }, {}, 'round_2_change_not_allowed'],
    ['the chosen pair although it was not proposed', { inUse: () => ({ ...IN_USE, weights: weights(15, 0) }) }, { paymentsWeights: { decision: 'kept', chosen: { behaviourRisk: 15, operatorReputation: 0 } } }, 'round_2_change_not_allowed'],
    ['other weights with it', { inUse: () => ({ ...IN_USE, weights: { ...weights(15, 0), weights: { kya_result: 20 } } }) }, {}, 'round_2_change_not_allowed'],
    ['the benchmark config, targets included', { configHashes: () => ({ ...CONFIGS, [FARM_FILE]: 'new', 'backend/evaluation/kya/config/kya-benchmark-v1.json': 'new' }) }, {}, 'round_2_change_not_allowed'],
    ['the weights of K2', { configHashes: () => ({ ...CONFIGS, 'backend/agents/core/payment-risk/weights/agent-weights-v0.json': 'new' }) }, {}, 'round_2_change_not_allowed'],
    ['the reputation config', { configHashes: () => ({ ...CONFIGS, 'backend/services/kya/config/kya-reputation-v1.json': 'new' }) }, {}, 'round_2_change_not_allowed'],
    ['the model', { openModel: () => ({ ...META, sha256: 'd'.repeat(64) }), modelCard: () => ({ sha256: 'd'.repeat(64) }) }, {}, 'model_sha_mismatch'],
    ['its band', { openModel: () => ({ ...META, bands: { greyFrom: 0.4 } }) }, {}, 'model_sha_mismatch'],
    ['the simulator', { simulator: () => ({ 'commerce-world.js': 's2' }) }, {}, 'simulator_changed'],
    ['the metrics', { git: gitFake({ changedSince: () => [FARM_FILE, 'backend/evaluation/kya/farm-metrics.js'] }) }, {}, 'changed_since_calibration'],
    ['the farm job', { git: gitFake({ changedSince: () => ['backend/services/kya/farms/service.js'] }) }, {}, 'changed_since_calibration'],
    ['a package', { git: gitFake({ changedSince: () => ['package.json'] }) }, {}, 'changed_since_calibration']
  ])('round 2 refuses: %s', async (_name, over, first, code) => {
    const [f, run] = second(over, first);
    await expect(run).rejects.toMatchObject({ code });
    expect([f.played, attemptsOf(f.dir)]).toEqual([[], []]);
  });
  describe('round 2: a loader may change only the names of the versions it loads', () => {
    const FARM_DEV = 'backend/evaluation/kya/farm-dev.js'; const TRUST = 'backend/agents/core/payment-risk/agent-trust.js';
    const source = (file) => readFileSync(new URL(`../../../../${file}`, import.meta.url), 'utf8');
    const run = (file, change) => {
      const now = change(source(file));
      expect(now).not.toBe(source(file));
      return second({ git: gitFake({ changedSince: () => [file], fileAt: (commit, f) => (f === file && commit !== COMMIT ? now : source(f)) }) });
    };
    it.each([
      ['what makes a farm right', FARM_DEV, s => s.replace('PURE_SHARE = 0.8', 'PURE_SHARE = 0.5')],
      ['the scoring of Payments', TRUST, s => s.replace('Math.floor(sum + 0.5)', 'Math.ceil(sum)')],
      ['the job\'s wiring', 'backend/services/kya/behaviour/compose.js', s => s.replace('maxMembers: OPERATOR_ROWS', 'maxMembers: 3')],
      ['the weights of K2', TRUST, s => s.replace('agent-weights-v0', 'agent-weights-v2')],
      ['a version and something else', FARM_DEV, s => s.replace('kya-farm-v2', 'kya-farm-v3').replace('PURE_SHARE = 0.8', 'PURE_SHARE = 0.5')]
    ])('refused: %s', async (_name, file, change) => {
      const [f, done] = run(file, change);
      await expect(done).rejects.toMatchObject({ code: 'changed_since_calibration' });
      expect(f.played).toEqual([]);
    });
    it.each([[FARM_DEV, s => s.replace('kya-farm-v2', 'kya-farm-v3')], [TRUST, s => s.replace('agent-weights-v1.json', 'agent-weights-v2.json')]])('accepted: only a version name in %s', async (file, change) => {
      expect(await run(file, change)[1]).toMatchObject({ round: 2 });
    });
  });
  it('round 2 without round 1', async () => { await expect(calibrate(fakes(), { round: 2 })).rejects.toMatchObject({ code: 'calibration_missing' }); });
  it('not after the held-out set was used', async () => {
    const f = fakes();
    writeFileSync(path.join(f.dir, HELD_REPORT), '{}');
    await expect(calibrate(f)).rejects.toMatchObject({ code: 'held_out_spent' });
  });
});

describe('smoke', () => {
  it.each([[[1900]], [[1959]], [[2050]], [[2190]], [[2220]], [[2310]], [[3201]], [[3501]], [[3590]], [[3701]], [[3011]], [[3060]], [[9311]], [[1801, 3301]], [[1801, 3101]], [[1801, 1801]], [[]], [['1801']]])('seeds %j are refused', async (seeds) => {
    const f = fakes();
    await expect(runFarmEvaluation({ seeds, ...f.options })).rejects.toMatchObject({ code: expect.stringMatching(/^(seed_reserved|seeds_invalid|held_out_requires_flag|seeds_not_the_calibration_set|calibration_requires_write)$/) });
    expect(f.played).toEqual([]);
  });
  it('a small seed writes nothing, needs neither a clean tree nor a model, and cannot be written', async () => {
    const f = fakes({ git: gitFake({ state: () => { throw new Error('asked'); } }), openModel: () => { throw Object.assign(new Error('x'), { code: 'model_meta_missing' }); } });
    expect(await runFarmEvaluation({ seeds: [1801, 1802], ...f.options })).toMatchObject({ kind: 'smoke', configuration: 'rules_farms', model: null, seeds: [1801, 1802] });
    expect(filesOf(f.dir)).toEqual([]);
    await expect(runFarmEvaluation({ seeds: [1801], write: true, ...f.options })).rejects.toMatchObject({ code: 'smoke_writes_nothing' });
  });
});

describe('the rules of the calibration', () => {
  const rule = loadRuleConfigs();
  it('every move of the config exists in the rule and is one that Task 2b allows', () => {
    const e = { ...goodEpisode(1), labelled: [] };
    const r = farmRuleCheck([e], farmMetrics([e]), rule);
    expect(r).toMatchObject({ decision: 'kept', defects: [], everyMinutes: 60 });
    expect(r.moves).toHaveLength(6);
    for (const m of r.moves) expect(Number.isFinite(m.from) && m.from !== m.to, m.feature).toBe(true);
    expect(() => movedRule(rule, { family: 'testing', pattern: 0, feature: 'nothing', to: 1 })).toThrow('move_unknown');
    expect(rule.behaviour.families.testing[0].instruments_per_device).toBe(5);
  });
  it('proposes a change only when the whole interval misses a target', () => {
    const bad = [1, 2].map(seed => ({ ...episode(seed, [...buys('farm_scalping', 'g1', 5), ...buys('household', 'g2', 4)], { farms: [farm(people('g2', 4))] }), labelled: [] }));
    expect(farmRuleCheck(bad, farmMetrics(bad), rule)).toMatchObject({ decision: 'change_proposed', defects: ['farm_precision', 'farm_recall'] });
    const mixed = [bad[0], { ...goodEpisode(2), labelled: [] }];
    expect(farmRuleCheck(mixed, farmMetrics(mixed), rule).decision).toBe('kept');
  });
  it('a band that is not the trainer\'s stops the calibration', () => {
    const e = episode(1, buys('office', 'g1', 5));
    expect(bandCheck([e], { bands: { greyFrom: 0.1001 } })).toMatchObject({ greyFrom: 0.1001, confirmed: true });
    expect(() => bandCheck([e], { bands: { greyFrom: 0.5 } })).toThrow(expect.objectContaining({ code: 'band_not_the_trainers' }));
  });
  const bands = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
  const active = { maxPoints: 15, weights: { kya_behaviour_risk: 10, kya_operator_reputation: 5 } };
  const pair = (y, value, risk, reputation, cents = 100) => ({ y, cents, pay: { value, band: value >= 60 ? 'high' : value >= 30 ? 'grey' : 'low', bands, behaviourRisk: risk, operatorReputation: reputation } });
  it('points: whole, capped, never out of low, never critical', () => {
    expect(extraPoints({ behaviourRisk: 1, operatorReputation: 1 }, { ...active, maxPoints: 12 })).toBe(12);
    expect(rescored(pair(1, 25, 1, 1).pay, active)).toEqual({ value: 29, band: 'low' });
    expect(rescored(pair(1, 50, 1, 0.1).pay, active)).toEqual({ value: 61, band: 'high' });
    expect(rescored(pair(1, 80, 1, 1).pay, active)).toEqual({ value: 84, band: 'high' });
    expect(rescored({ value: 90, band: 'critical', bands, behaviourRisk: 1, operatorReputation: 1 }, active)).toEqual({ value: 90, band: 'critical' });
  });
  const seeds = (make) => [1, 2, 3, 4, 5, 6].map(seed => ({ seed, pairs: [...Array.from({ length: 100 }, () => pair(0, 40, 0, 0)), ...make(seed)] }));
  it('the weights stay while a gain could be chance (ruling S32)', () => {
    expect(weightsCheck(seeds(() => [pair(1, 50, 1, 0)]), active)).toMatchObject({ decision: 'kept', chosen: { behaviourRisk: 10, operatorReputation: 5 }, active: { fraudLiftedUsd: 6 } });
    const oneSeed = weightsCheck(seeds(s => [pair(1, 20, 0, 0, 900), ...(s === 1 ? [pair(1, 46, 1, 0)] : [])]), active);
    expect(oneSeed).toMatchObject({ decision: 'kept', best: { behaviourRisk: 15, operatorReputation: 0, gain: { share: expect.any(Number), ci95: [0, expect.any(Number)] } } });
    expect(oneSeed.best.gain.share).toBeGreaterThan(0.01);
  });
  it('and change when it is in every seed and large enough', () => {
    expect(weightsCheck(seeds(() => [pair(1, 46, 1, 0)]), active)).toMatchObject({ decision: 'change_proposed', reason: 'clear_gain', chosen: { behaviourRisk: 15, operatorReputation: 0, fraudLiftedUsd: 6 } });
    expect(weightsCheck(seeds(() => [pair(1, 46, 1, 0, 1), pair(1, 20, 0, 0, 900)]), active)).toMatchObject({ decision: 'kept' });   // in every seed, but tiny
  });
  it('or when the active pair clearly lifts too many honest checkouts', () => {
    expect(weightsCheck(seeds(() => [pair(0, 55, 1, 0)]), active)).toMatchObject({ decision: 'change_proposed', reason: 'honest_limit_broken', chosen: { behaviourRisk: 0, operatorReputation: 0 }, active: { honestLifted: 6 } });
    expect(weightsCheck(seeds(s => (s < 3 ? [pair(0, 55, 1, 0), pair(0, 55, 1, 0)] : [])), active)).toMatchObject({ decision: 'kept', active: { within: false } });
    expect(weightsCheck(seeds(() => []), active).decision).toBe('kept');
  });
});

describe('the command', () => {
  const cli = async (argv, evaluate = async () => { throw new Error('ran'); }) => { const out = []; const err = []; const code = await main(argv, { out: (m) => out.push(m), err: (m) => err.push(m), evaluate }); return { code, out: out.join('\n'), err: err.join('\n') }; };
  it('one mode at a time, and nothing by default', async () => {
    for (const argv of [[], ['--calibrate', '--held-out'], ['--held-out', '--seeds', '3301'], ['--calibrate', '--seeds', '1801'], ['--seeds', '1801', '--write'], ['--held-out', '--round', '2']]) expect(await cli(argv), argv.join(' ')).toMatchObject({ code: 1, out: '' });
  });
  it('passes the seeds of the mode and the write flag as given', async () => {
    const asked = [];
    const evaluate = async (o) => { asked.push(o); throw Object.assign(new Error('x'), { code: 'held_out_requires_write' }); };
    expect((await cli(['--held-out'], evaluate)).err).toBe('failed: held_out_requires_write');
    await cli(['--held-out', '--write'], evaluate); await cli(['--calibrate', '--write', '--round', '2'], evaluate); await cli(['--seeds', '1801,1802'], evaluate);
    expect(asked.map(({ seeds, heldOut: h, write, round }) => [seeds, h, write, round])).toEqual([[HELD, true, false, 1], [HELD, true, true, 1], [CAL, false, true, 2], [[1801, 1802], false, false, 1]]);
  });
  it('prints the result once it is written, and exits 0 also when a target is missed', async () => {
    const f = calibrated(fakes({ play: async ({ seed }) => episode(seed, buys('farm_scalping', 'g1', 5)) }));
    const r = await cli(['--held-out', '--write'], (o) => runFarmEvaluation({ ...f.options, ...o, log: () => {} }));
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('farm_recall');
    expect(r.out).toMatch(/target fraud_money_stopped \(upper estimate\).*says nothing/);
    expect(r.out).toMatch(/without seed 3301, fraud_money_stopped \(upper estimate\).*says nothing/);
    expect(r.out).toMatch(/0 \(0 of \d+.*could still be up to/);
    expect(r.out).toContain('drawn again');
    expect(r.out).toMatch(/upper estimate.*lower estimate/);
    expect(r.out).toContain(HELD_REPORT);
    expect(CALIBRATION.kind).toBe('calibration');
  });
});
