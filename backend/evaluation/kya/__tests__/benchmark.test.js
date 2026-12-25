// plan K3 Task 7: what the benchmark refuses and writes. Planning and replaying throw here: the reserved seeds must never run.
import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import path from 'path';

const planned = vi.hoisted(() => []);
vi.mock('../../../services/kya/simulator/plan-k2.js', async (original) => ({ ...await original(), planK2Run: ({ seed }) => { planned.push(seed); throw new Error('planned'); } }));
vi.mock('../replay.js', () => ({ replayKyaPlan: async () => { throw new Error('replayed'); } }));
const { runKyaBenchmark } = await import('../benchmark.js');
const { main } = await import('../benchmark-cli.js');
const { KYA_BENCHMARK, checkBenchmarkConfig } = await import('../benchmark-config.js');
const { KYA_K3_BENCHMARK_SEEDS } = await import('../seeds.js');
const { COMMIT } = await import('./helpers/verification-fakes.js');
const { attemptsOf, calibrated, CONFIGS, fakes, filesOf, gitFake, META } = await import('./helpers/farm-run-fakes.js');
const { goodEpisode } = await import('./helpers/farm-episodes.js');

const SEEDS = [...KYA_K3_BENCHMARK_SEEDS];
const NAMES = ['rules', 'rules_farms', 'rules_model', 'all'];
const fileOf = (name) => `benchmark/kya-benchmark-${name}-3701-3706.json`;
const run = (f, over = {}) => runKyaBenchmark({ seeds: SEEDS, write: true, ...f.options, ...over });
const read = (f, name) => JSON.parse(readFileSync(path.join(f.dir, fileOf(name)), 'utf8'));
const noModel = () => { throw Object.assign(new Error('x'), { code: 'model_meta_missing' }); };

describe('refusals', () => {
  it.each([
    ['benchmark seeds that would leave no report', { write: false }, 'benchmark_requires_write'],
    ['writing other seeds', { seeds: [1801] }, 'write_requires_benchmark_seeds'],
    ['a part of the seeds', { seeds: [3701, 3702] }, 'write_requires_benchmark_seeds'],
    ['a part of the seeds, unwritten', { seeds: [3701], write: false }, 'benchmark_requires_write'],
    ['held-out seeds', { seeds: [3301], write: false }, 'seed_reserved'],
    ['calibration seeds', { seeds: [3101], write: false }, 'seed_reserved'],
    ['an unknown configuration', { configs: ['all_judge'] }, 'configuration_unknown'],
    ['a configuration twice', { configs: ['all', 'all'] }, 'configuration_unknown'],
    ['none', { configs: [] }, 'configuration_unknown'],
    ['a changed config', { configs: ['rules'], configHashes: { ...CONFIGS, x: '1' } }, 'config_changed'],
    ['a dirty tree', { git: gitFake({ state: () => ({ commit: COMMIT, changed: ['a'] }) }) }, 'working_tree_dirty'],
    ['a changed simulator', { simulator: () => { throw Object.assign(new Error('x'), { code: 'simulator_changed' }); } }, 'simulator_changed'],
    ['a model that is not the calibrated one', { openModel: () => ({ ...META, sha256: 'd'.repeat(64) }) }, 'model_sha_mismatch']
  ])('%s', async (_name, { configHashes, ...over }, code) => {
    const f = calibrated(fakes(configHashes ? { configHashes: () => configHashes } : {}));
    await expect(run(f, over)).rejects.toMatchObject({ code });
    expect([f.played, planned, attemptsOf(f.dir), existsSync(path.join(f.dir, 'benchmark'))]).toEqual([[], [], [], false]);
  });
  it('without a calibration nothing is written', async () => { await expect(run(fakes())).rejects.toMatchObject({ code: 'calibration_missing' }); });
  it('without a model: rules and rules_farms run, the other two refuse', async () => {
    const f = calibrated(fakes({ openModel: noModel }));
    for (const name of ['rules_model', 'all']) await expect(run(f, { configs: [name] })).rejects.toMatchObject({ code: 'model_meta_missing' });
    await expect(run(f)).rejects.toMatchObject({ code: 'model_meta_missing' });
    expect(f.played).toEqual([]);
    await run(f, { configs: ['rules', 'rules_farms'] });
    expect(filesOf(f.dir)).toEqual(expect.arrayContaining([fileOf('rules'), fileOf('rules_farms')]));
  });
  it('one report that exists refuses the whole run, and is kept', async () => {
    const f = calibrated(fakes());
    mkdirSync(path.join(f.dir, 'benchmark')); writeFileSync(path.join(f.dir, fileOf('all')), 'old');
    await expect(run(f)).rejects.toMatchObject({ code: 'benchmark_spent' });
    expect([f.played, readFileSync(path.join(f.dir, fileOf('all')), 'utf8')]).toEqual([[], 'old']);
    await run(f, { configs: ['rules'] });
    expect(read(f, 'rules').configuration).toBe('rules');
  });
});

it('a configuration stays spent when its report is gone; the others can still run', async () => {
  const f = calibrated(fakes());
  await run(f, { configs: ['rules'] });
  rmSync(path.join(f.dir, fileOf('rules')));
  await expect(run(f)).rejects.toMatchObject({ code: 'benchmark_spent' });
  await run(f, { configs: ['rules_farms'] });
  const g = calibrated(fakes({ git: gitFake({ everHad: (p) => p === `backend/evaluation/kya/reports/${fileOf('all')}` }) }));
  await expect(run(g, { configs: ['all'] })).rejects.toMatchObject({ code: 'benchmark_spent' });
  expect(g.played).toEqual([]);
});

describe('the run', () => {
  it('writes one report per configuration, all from the same replays', async () => {
    const f = calibrated(fakes());
    const replays = [];
    const { reports } = await run(f, { play: async (o) => { replays.push(o.replays); return goodEpisode(o.seed); } });
    expect(replays).toEqual(SEEDS.map(() => ['k2', 'farms', 'no_farms']));
    expect(Object.keys(reports)).toEqual(NAMES);
    for (const name of NAMES) expect(read(f, name)).toEqual(reports[name]);
    expect(reports.rules).toMatchObject({ configuration: 'rules', seeds: SEEDS, farms: null, model: null, reputation: null, money: { fraud: { stoppedUpperEstimate: { rate: 0 } } } });
    expect(reports.rules_farms).toMatchObject({ model: null, farms: { precision: { rate: 1 } } });
    expect(reports.rules_model).toMatchObject({ farms: null, model: { measured: { recall: { rate: 1 } } } });
    expect(reports.all.targets.every(t => t.met)).toBe(true);
    expect(reports.rules.targets).toBeUndefined();
    expect(attemptsOf(f.dir).map(a => [a.purpose, a.outcome])).toEqual([['benchmark', 'started'], ...NAMES.map(() => ['benchmark', 'report_written'])]);
    await expect(run(f)).rejects.toMatchObject({ code: 'benchmark_spent' });
  });
  it('one skipped checkout: benchmark_incomplete, no report, an attempt', async () => {
    const f = calibrated(fakes({ play: async () => { throw Object.assign(new Error('x'), { code: 'seed_incomplete', reasons: ['handoff_publish_unknown'] }); } }));
    await expect(run(f)).rejects.toMatchObject({ code: 'benchmark_incomplete', message: 'benchmark_incomplete: seed 3701: handoff_publish_unknown; nothing written' });
    expect(filesOf(f.dir).filter(n => n.startsWith('benchmark'))).toEqual([]);
    expect(attemptsOf(f.dir).map(a => a.outcome)).toEqual(['started', 'benchmark_incomplete']);
  });
  it('a small seed is played without git, calibration or model, and writes nothing', async () => {
    const f = fakes({ openModel: noModel, git: gitFake({ state: () => { throw new Error('asked'); } }) });
    const { reports } = await run(f, { seeds: [1801], write: false, configs: ['rules', 'rules_farms'] });
    expect(reports.rules.kind).toBe('smoke');
    expect(filesOf(f.dir)).toEqual([]);
  });
  it('the command: all configurations unless named, and seeds or --write', async () => {
    const asked = []; const err = [];
    const io = { out: () => {}, err: (m) => err.push(m), benchmark: async (o) => { asked.push([o.configs, o.seeds, o.write]); return { reports: {}, files: [] }; } };
    expect(await main(['--write'], io)).toBe(0);
    expect(await main(['--seeds', '1801', '--configs', 'rules,all'], io)).toBe(0);
    expect(asked).toEqual([[NAMES, SEEDS, true], [['rules', 'all'], [1801], false]]);
    for (const argv of [[], ['--write', '--seeds', '3701'], ['--seeds', ''], ['--max-usd', '1']]) expect(await main(argv, io), argv.join(' ')).toBe(1);
    expect(asked).toHaveLength(2);
  });
});

describe('the configuration file', () => {
  const changed = (change) => { const c = structuredClone(KYA_BENCHMARK); change(c); return () => checkBenchmarkConfig(c); };
  it('must agree with the seeds, the live interval and the four configurations', () => {
    expect(changed(() => {})).not.toThrow();
    for (const change of [(c) => { c.seeds.heldOut = [1]; }, (c) => { c.tickMinutes = 60; }, (c) => { c.configurations.all.farm = false; }, (c) => { delete c.configurations.rules; }, (c) => { c.targets.farmPrecision = 2; }]) expect(changed(change)).toThrow('benchmark_config_invalid');
  });
  it('the share of a confirmation that fails is that of the issuer simulator', () => {
    const source = readFileSync(new URL('../../../services/payments/simulator/issuer.js', import.meta.url), 'utf8');
    const fails = (table) => { const row = new RegExp(`${table}_3DS = Object\\.freeze\\((\\[\\[.*?\\]\\])\\)`).exec(source)[1]; return JSON.parse(row.replaceAll("'", '"')).filter(([k]) => ['abandoned', 'challenge_failed'].includes(k)).reduce((n, [, w]) => n + w, 0) / 100; };
    expect([KYA_BENCHMARK.confirmation.impostorFails, KYA_BENCHMARK.confirmation.ownerFails]).toEqual([fails('IMPOSTOR'), fails('OWNER')]);
  });
});
