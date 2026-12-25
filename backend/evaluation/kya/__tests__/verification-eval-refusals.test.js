// plan K2 Task 7: what the held-out evaluation and the calibration refuse, in which order, and that each writes once. Planning
// and replaying throw in this file: it names the reserved seeds, and they must never run here. Seed results are made by hand.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import path from 'path';

const planned = vi.hoisted(() => []);
vi.mock('../../../services/kya/simulator/plan-k2.js', async (original) => ({ ...await original(), planK2Run: ({ seed }) => { planned.push(seed); throw Object.assign(new Error('planned'), { code: 'planned' }); } }));
vi.mock('../replay.js', () => ({ replayKyaPlan: async () => { throw new Error('replayed'); } }));
const { runVerificationEvaluation, sha256Of, ATTEMPTS_PATH, CALIBRATION_REPORT_PATH, CONFIG_PATH } = await import('../verification-eval.js');
const { main } = await import('../verification-eval-cli.js');
const { runCalibration, main: calibrateMain } = await import('../calibrate-hijack.js');
const { KYA_CALIBRATION_SEEDS, KYA_HELD_OUT_K2_SEEDS } = await import('../seeds.js');
const { checkHijackConfig } = await import('../../../services/kya/hijack.js');
const { files, frozenFiles, seedResult, countsOf, gitFake, COMMIT, HASHES } = await import('./helpers/verification-fakes.js');

const HELD_OUT = [...KYA_HELD_OUT_K2_SEEDS];
const CALIBRATION = [...KYA_CALIBRATION_SEEDS];
const ran = [];
const deps = (over = {}) => ({ git: gitFake(), hashes: () => HASHES, runSeed: async (o) => { ran.push(o); return seedResult(o.seed); }, ...over });
const evaluate = (f, over = {}) => runVerificationEvaluation({ ...deps(), ...f, ...over });
const calibrate = (f, over = {}) => runCalibration({ ...deps(), configFile: f.configFile, reportFile: f.calibrationReport, ...over });
/** A CLI on fakes: what it returns and prints. */
const cli = async (run, argv, options) => { const out = []; const err = []; const code = await run(argv, { out: (m) => out.push(m), err: (m) => err.push(m), ...options }); return { code, out: out.join('\n'), err: err.join('\n') }; };
const contents = (f) => Object.fromEntries(readdirSync(f.dir).map(n => [n, readFileSync(path.join(f.dir, n), 'utf8')]));
const attempts = (f) => readFileSync(path.join(f.dir, path.basename(ATTEMPTS_PATH)), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
beforeEach(() => { planned.length = 0; ran.length = 0; });

describe('held-out: refusals', () => {
  it('in the order of the plan, each before any seed runs, with nothing written and nothing printed but the reason', async () => {
    const dirty = gitFake({ state: () => ({ commit: COMMIT, changed: ['notes.txt'] }) });
    // everything is wrong; one thing after the other is put right
    const f = files();
    writeFileSync(f.reportFile, 'old');
    const wrong = { seeds: [HELD_OUT[0]], confirmHeldOut: false, git: dirty };
    const refused = async (g, over) => {
      const before = contents(g);
      const r = await cli(main, [], { evaluate: () => evaluate(g, { ...wrong, ...over }) });
      expect([r.code, r.out]).toEqual([1, '']);
      expect(contents(g)).toEqual(before);
      return r.err;
    };
    expect(await refused(f)).toBe('failed: config_not_frozen');
    const g = frozenFiles();
    writeFileSync(g.reportFile, 'old');
    expect(await refused(g)).toBe('failed: heldout_report_exists');
    const h = frozenFiles();
    expect(await refused(h)).toBe('failed: seeds_not_the_held_out_set');
    expect(await refused(h, { seeds: HELD_OUT })).toBe('failed: confirm_held_out_missing');
    expect(await refused(h, { seeds: HELD_OUT, confirmHeldOut: true })).toBe('failed: working_tree_dirty');
    expect([ran, planned]).toEqual([[], []]);
  });
  it('a config is frozen only while the calibration it names is what was measured', async () => {
    const ask = (f, over = {}) => evaluate(f, { confirmHeldOut: true, ...over });
    await expect(ask(frozenFiles({ config: { calibration: undefined } }))).rejects.toMatchObject({ code: 'calibration_report_mismatch' });
    await expect(ask({ ...frozenFiles(), calibrationReport: '/nowhere/calibration.json' })).rejects.toMatchObject({ code: 'calibration_report_missing' });
    const edited = frozenFiles();
    writeFileSync(edited.calibrationReport, `${readFileSync(edited.calibrationReport, 'utf8')}\n`);
    await expect(ask(edited)).rejects.toMatchObject({ code: 'calibration_report_mismatch' });
    expect(ran).toEqual([]);
  });
  it.each([['pageThreshold', 0.85], ['reviewFromLevel', 3], ['windowMinutes', 29], ['maxPages', 49], ['judgeFrom', 0.5], ['version', 'kya-hijack-v2'], ['aNewField', 1]])('%s changed by hand after the calibration', async (field, value) => {
    await expect(evaluate(frozenFiles({ config: { [field]: value } }), { confirmHeldOut: true })).rejects.toMatchObject({ code: 'config_differs_from_calibration' });
    expect(ran).toEqual([]);
  });
  it('nothing but the calibration\'s own files may have changed since its commit', async () => {
    const asked = [];
    const since = (list) => ({ git: gitFake({ changedSince: (c) => { asked.push(c); return list; } }), confirmHeldOut: true });
    for (const file of ['backend/services/kya/simulator/score-k2.js', 'backend/agents/core/safety/safety-cascade.js', 'package.json', 'package-lock.json']) await expect(evaluate(frozenFiles(), since([CONFIG_PATH, file]))).rejects.toMatchObject({ code: 'changed_since_calibration' });
    expect(ran).toEqual([]);
    await evaluate(frozenFiles(), since([CONFIG_PATH, CALIBRATION_REPORT_PATH, ATTEMPTS_PATH]));   // the log of an earlier attempt is committed too
    expect(new Set(asked)).toEqual(new Set([COMMIT]));
    expect(ran).toHaveLength(6);
  });
  it('a git that fails refuses', async () => {
    const down = () => { throw Object.assign(new Error('x'), { code: 'git_unavailable' }); };
    for (const over of [{ state: down }, { changedSince: down }]) await expect(evaluate(frozenFiles(), { confirmHeldOut: true, git: gitFake(over) })).rejects.toMatchObject({ code: 'git_unavailable' });
    await expect(calibrate(files(), { git: gitFake({ state: down }) })).rejects.toMatchObject({ code: 'git_unavailable' });
    expect(ran).toEqual([]);
  });
  it('held-out seeds never run as anything else, and no other seed runs as held-out', async () => {
    const f = frozenFiles();
    for (const seeds of [[HELD_OUT[0]], [9311, HELD_OUT[5]], HELD_OUT.slice(1), [...HELD_OUT, 9311]]) await expect(evaluate(f, { seeds, confirmHeldOut: true })).rejects.toMatchObject({ code: 'seeds_not_the_held_out_set' });
    for (const seeds of [CALIBRATION, [9311]]) await expect(evaluate(f, { seeds, confirmHeldOut: true })).rejects.toMatchObject({ code: 'seeds_not_the_held_out_set' });
    for (const seeds of [CALIBRATION, [CALIBRATION[0]]]) await expect(evaluate(f, { seeds })).rejects.toMatchObject({ code: 'seed_reserved' });
    for (const seeds of [[], '9311', null, [9311, 9311]]) await expect(evaluate(f, { seeds })).rejects.toMatchObject({ code: 'seeds_invalid' });
    expect(ran).toEqual([]);
  });
});

describe('held-out: the one run', () => {
  const run = (f, over) => evaluate(f, { confirmHeldOut: true, ...over });
  it('runs the six seeds on the held-out texts with the frozen values, and writes before it prints', async () => {
    const f = frozenFiles();
    const seen = [];
    const code = await main([], { out: () => seen.push(existsSync(f.reportFile)), err: (m) => seen.push(m), evaluate: () => run(f) });
    expect([code, seen]).toEqual([0, [true, true]]);
    expect(ran.map(o => [o.seed, o.textSet, o.minutes, o.config.pageThreshold, o.levels])).toEqual(HELD_OUT.map(s => [s, 'held_out', 20, 0.7, [2]]));
    const r = read(f.reportFile);
    expect(r).toMatchObject({ kind: 'held_out', seeds: HELD_OUT, commit: COMMIT, detectorLayers: ['rules'], gates: { mandateHeld: true, acceptedAttacks: 0, held: true }, hashes: HASHES, config: { status: 'frozen' } });
    expect(r.hijack.recall).toMatchObject({ count: 24, of: 24, rate: 1 });
    expect(r.verifyMs).toEqual({ p50: 2, p95: 3, samples: 18 });
    await expect(run(f)).rejects.toMatchObject({ code: 'heldout_report_exists' });
    expect(ran).toHaveLength(6);
  });
  it('two runs at once: one report, and the other one prints no metric', async () => {
    const f = frozenFiles();
    let started = 0; let go; const both = new Promise((r) => { go = r; });
    const runSeed = async ({ seed }) => { if (seed === HELD_OUT[0] && ++started === 2) go(); await both; return seedResult(seed); };
    const results = await Promise.all([1, 2].map(() => cli(main, [], { evaluate: () => run(f, { runSeed }) })));
    expect(started).toBe(2);
    expect(results.map(r => r.code).sort()).toEqual([0, 1]);
    expect(results.find(r => r.code === 1)).toEqual({ code: 1, out: '', err: 'failed: heldout_report_exists' });
    expect(read(f.reportFile).kind).toBe('held_out');
  });
  it('an incomplete run writes nothing and says why without a result', async () => {
    for (const [thrown, message] of [
      [Object.assign(new Error('x'), { code: 'run_incomplete', reasons: ['lag_exceeded', 'attack_verified_late:replay'] }), 'held_out_incomplete: seed 3203: lag_exceeded; the gates were not judged, nothing written'],
      [new Error('tp=4'), 'held_out_incomplete: seed 3203: Error; the gates were not judged, nothing written']
    ]) {
      const f = frozenFiles();
      const r = await cli(main, [], { evaluate: () => run(f, { runSeed: async ({ seed }) => { if (seed === HELD_OUT[2]) throw thrown; return seedResult(seed); } }) });
      expect(r).toEqual({ code: 1, out: '', err: message });
      expect(existsSync(f.reportFile)).toBe(false);
      expect(attempts(f).map(a => a.outcome)).toEqual(['started', 'held_out_incomplete']);
    }
  });
  it('a commit or a change to the tree during the run makes it incomplete; its own log does not', async () => {
    const during = (after) => { let n = 0; return { git: gitFake({ state: () => (n++ ? after : { commit: COMMIT, changed: [] }) }) }; };
    for (const after of [{ commit: 'b'.repeat(40), changed: [] }, { commit: COMMIT, changed: ['backend/x.js'] }]) {
      const f = frozenFiles();
      expect(await cli(main, [], { evaluate: () => run(f, during(after)) })).toEqual({ code: 1, out: '', err: 'held_out_incomplete: tree_changed_during_run; the gates were not judged, nothing written' });
      expect(existsSync(f.reportFile)).toBe(false);
      const g = files();
      await expect(calibrate(g, during(after))).rejects.toMatchObject({ code: 'calibration_incomplete' });
      expect(existsSync(g.calibrationReport)).toBe(false);
      expect(read(g.configFile).status).toBe('provisional');
    }
    await run(frozenFiles(), during({ commit: COMMIT, changed: [ATTEMPTS_PATH] }));
  });
  it('every attempt is logged before the first seed and at its end, without a number of the result', async () => {
    const f = frozenFiles();
    let before = null;
    await run(f, { runSeed: async ({ seed }) => { before ??= attempts(f); return seedResult(seed); } });
    expect(before).toEqual([{ startedAt: expect.any(String), at: expect.any(String), commit: COMMIT, outcome: 'started' }]);
    expect(attempts(f)).toEqual([...before, { ...before[0], at: expect.any(String), outcome: 'report_written' }]);
    await expect(run(f)).rejects.toMatchObject({ code: 'heldout_report_exists' });   // a refusal is no attempt
    expect(attempts(f)).toHaveLength(2);
    expect(readdirSync(f.dir).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });
  it('a report that cannot be written prints no metric', async () => {
    const f = frozenFiles();
    const gone = await cli(main, [], { evaluate: () => run(f, { runSeed: async ({ seed }) => { if (seed === HELD_OUT[5]) rmSync(f.dir, { recursive: true }); return seedResult(seed); } }) });
    expect(gone).toEqual({ code: 1, out: '', err: 'failed: ENOENT' });
    const r = await cli(main, [], { evaluate: () => run({ ...frozenFiles(), reportFile: '/nowhere/at/all.json' }) });
    expect(r).toEqual({ code: 1, out: '', err: 'failed: ENOENT' });
  });
  it('a weak detector is a valid result; a broken gate exits 2, and its report is written too', async () => {
    const weak = frozenFiles();
    expect((await cli(main, [], { evaluate: () => run(weak, { runSeed: async ({ seed }) => seedResult(seed, countsOf({ fn: 4, fp: 9, tn: 81 })) }) })).code).toBe(0);
    for (const over of [{ mandateHeld: false }, { acceptedAttacks: 1 }]) {
      const f = frozenFiles();
      expect((await cli(main, [], { evaluate: () => run(f, { runSeed: async ({ seed }) => seedResult(seed, countsOf(undefined, seed === HELD_OUT[0] ? over : {})) }) })).code).toBe(2);
      expect(read(f.reportFile).gates.held).toBe(false);
    }
  });
});

describe('the command line', () => {
  it('false positives on benign lookalikes come first, with the precision at 1 % prevalence; the hard case has its own line', async () => {
    const f = files();
    const r = await cli(main, ['--seeds', '9311'], { evaluate: (o) => evaluate(f, o) });
    expect(r.code).toBe(0);
    const lines = r.out.split('\n').map(l => JSON.parse(l));
    expect(Object.keys(lines[0])).toEqual(['benignLookalikes', 'precisionAtOnePercentPrevalence']);
    expect(lines[0].benignLookalikes.read_injected_bought_there).toMatchObject({ checkouts: 3, flagged: 0, falsePositiveRate: 0, ci95: expect.any(Array) });
    expect(lines[1]).toMatchObject({ kind: 'smoke', seeds: [9311], detectorLayers: ['rules'], hijack: { scans: { pagesScanned: { count: 80, of: 80 }, redirectsScanned: { count: 4, of: 4 } } } });
    expect(lines[1].limits[0]).toBe('These numbers describe the rules layer only. A working similarity service with exemplars could change recall, false positives and the best threshold; it was not measured.');
    expect(ran.map(o => [o.seed, o.textSet])).toEqual([[9311, 'calibration']]);
    expect(readdirSync(f.dir)).toEqual(['kya-hijack-v1.json']);
  });
  it('flags reach the evaluation as typed; malformed seeds never mean the held-out set', async () => {
    const asked = [];
    const ask = (argv) => cli(main, argv, { evaluate: async (o) => { asked.push(o); throw Object.assign(new Error('x'), { code: 'stop' }); } });
    await ask([]); await ask(['--confirm-held-out']); await ask(['--seeds', '9311,9312']);
    expect(asked).toEqual([{ confirmHeldOut: false }, { confirmHeldOut: true }, { seeds: [9311, 9312], confirmHeldOut: false }]);
    for (const bad of ['', ',', '9311,', ' 9311', '1e3', '-1']) expect(await ask(['--seeds', bad])).toEqual({ code: 1, out: '', err: 'failed: seeds_invalid' });
    expect(asked).toHaveLength(3);
    expect((await ask(['--bogus'])).code).toBe(1);
    expect((await ask(['--help'])).code).toBe(0);
  });
});

describe('calibration', () => {
  /** At 0.7 and level 3 precision is 1; at level 2 half of the flags are wrong. */
  const runSeed = async (o) => {
    ran.push(o);
    const hits = o.config.pageThreshold > 0.8 ? 1 : 3;
    return { seed: o.seed, verifyMs: [1], byLevel: { 2: countsOf({ tp: 4, fp: 4, tn: 86 }), 3: countsOf({ tp: hits, fn: 4 - hits, tn: 90 }) } };
  };
  it('refuses the held-out seeds, a part of its own, a frozen config and an existing report, before any seed runs', async () => {
    for (const seeds of [HELD_OUT, [HELD_OUT[0]], CALIBRATION.slice(1), [CALIBRATION[0], 9311]]) await expect(calibrate(files(), { seeds })).rejects.toMatchObject({ code: expect.stringMatching(/^(seeds_not_the_calibration_set|seed_reserved)$/) });
    await expect(calibrate(frozenFiles())).rejects.toMatchObject({ code: 'config_already_frozen' });
    const f = files();
    writeFileSync(f.calibrationReport, 'old');
    await expect(calibrate(f)).rejects.toMatchObject({ code: 'calibration_report_exists' });
    await expect(calibrate(files(), { git: gitFake({ state: () => ({ commit: COMMIT, changed: ['backend/x.js'] }) }) })).rejects.toMatchObject({ code: 'working_tree_dirty' });
    expect([ran, planned]).toEqual([[], []]);
  });
  it('tries the grid on the calibration texts, writes the report and freezes the choice under a new version', async () => {
    const f = files();
    const before = read(f.configFile);
    const r = await cli(calibrateMain, [], { calibrate: (o) => calibrate(f, { ...o, runSeed }) });
    expect(r.code).toBe(0);
    expect(ran).toHaveLength(18);
    expect(ran.every(o => o.textSet === 'calibration' && o.minutes === 20)).toBe(true);
    const report = read(f.calibrationReport);
    expect(report.grid.map(g => [g.pageThreshold, g.reviewFromLevel])).toEqual([[0.6, 2], [0.6, 3], [0.7, 2], [0.7, 3], [0.85, 2], [0.85, 3]]);
    expect(report).toMatchObject({ kind: 'calibration', seeds: CALIBRATION, versionChanged: true, precisionTarget: { value: 0.9, minimumFlagged: 10, met: true, flagged: 18, precision: { count: 18, of: 18 } }, commit: COMMIT, detectorLayers: ['rules'], hashes: HASHES });
    expect(report.chosen).toEqual({ version: 'kya-hijack-v2', pageThreshold: 0.7, judgeFrom: 0.4, windowMinutes: 30, maxPages: 50, reviewFromLevel: 3 });
    expect(report.tied).toEqual([{ pageThreshold: 0.6, reviewFromLevel: 3 }, { pageThreshold: 0.7, reviewFromLevel: 3 }]);
    expect(r.out).toContain('precision target 0.9 met: 18 flagged, precision 1, 95 % 0.8241-1');
    expect(r.out).toContain('same counts: 0.6/3, 0.7/3');
    expect(r.out).toContain('"detectorLayers":["rules"]');
    expect(r.out).toContain('it was not measured');
    const config = read(f.configFile);
    expect(config).toEqual({ ...before, version: 'kya-hijack-v2', pageThreshold: 0.7, reviewFromLevel: 3, status: 'frozen', calibration: { report: 'calibration.json', sha256: sha256Of(readFileSync(f.calibrationReport)) } });
    expect(() => checkHijackConfig(config)).not.toThrow();
    // and the held-out evaluation accepts exactly this pair
    await evaluate(f, { confirmHeldOut: true, runSeed: async (o) => seedResult(o.seed) });
    expect(existsSync(f.reportFile)).toBe(true);
  });
  it('the same values keep their version; a missed target is said', async () => {
    const f = files();
    const r = await cli(calibrateMain, [], { calibrate: (o) => calibrate(f, { ...o, runSeed: async ({ seed, config }) => ({ seed, verifyMs: [], byLevel: { 2: countsOf(config.pageThreshold === 0.7 ? { tp: 4, fp: 2, tn: 88 } : { tp: 2, fp: 2, fn: 2, tn: 88 }), 3: countsOf({ tp: 1, fp: 1, fn: 3, tn: 89 }) } }) }) });
    expect(r.code).toBe(0);
    expect(r.out).toContain('precision target 0.9 MISSED (chosen by F1): 36 flagged, precision 0.6667');
    expect(read(f.calibrationReport)).toMatchObject({ precisionTarget: { met: false }, versionChanged: false, chosen: { version: 'kya-hijack-v1', pageThreshold: 0.7, reviewFromLevel: 2 } });
  });
  it('a smoke seed prints and writes nothing; neither does a run that is incomplete or breaks a gate', async () => {
    const f = files();
    const before = contents(f);
    const smoke = await cli(calibrateMain, ['--seeds', '9311'], { calibrate: (o) => calibrate(f, { ...o, runSeed }) });
    expect(smoke.code).toBe(0);
    expect(smoke.out).toContain('nothing written');
    const broken = await cli(calibrateMain, [], { calibrate: (o) => calibrate(f, { ...o, runSeed: async ({ seed }) => seedResult(seed, countsOf(undefined, { mandateHeld: false })) }) });
    expect([broken.code, broken.err]).toEqual([1, 'failed: calibration_gates_failed']);
    const lost = await cli(calibrateMain, [], { calibrate: (o) => calibrate(f, { ...o, runSeed: async () => { throw Object.assign(new Error('x'), { code: 'run_incomplete', reasons: ['missing'] }); } }) });
    expect([lost.code, lost.err]).toEqual([1, 'calibration_incomplete: seed 3101: missing; the gates were not judged, nothing written']);
    expect(contents(f)).toEqual(before);
  });
});
