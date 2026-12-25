// plan K4 Task 5.2: what the friendly-fraud evaluation refuses, in which order, and that it writes once. Planning and replaying throw in
// this file: it names reserved seeds, and they must never run here. Episodes are made by hand.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const planned = vi.hoisted(() => []);
vi.mock('../../../services/kya/simulator/plan-k2.js', async (original) => ({ ...await original(), planK2Run: ({ seed }) => { planned.push(seed); throw Object.assign(new Error('planned'), { code: 'planned' }); } }));
vi.mock('../replay.js', async (original) => ({ ...await original(), replayKyaPlan: async () => { throw new Error('replayed'); } }));
const { runFriendlyFraudEvaluation, calibrate, sealOf, CONFIG_FILE, ATTEMPTS_FILE } = await import('../friendly-fraud/evaluation.js');
const { main } = await import('../friendly-fraud/cli.js');
const { KYA_K4_SEEDS } = await import('../seeds.js');
const { CAUSES } = await import('../../../services/kya/simulator/plan-k4.js');
const { gitFake: plainGit, COMMIT } = await import('./helpers/verification-fakes.js');

const OWN = ['backend/evaluation/kya/config/friendly-fraud-eval-v1.json', ATTEMPTS_FILE];
const HELD_OUT = [...KYA_K4_SEEDS.held_out];
/** With the history of the attempts log and the report: nothing was ever there. */
const gitFake = (over = {}) => plainGit({ linesEver: () => [], everHad: () => false, ...over });
const LEVELS = [0, 0.25, 0.5, 1];
const paired = Object.fromEntries(LEVELS.map(l => [l, { without: { p: 0.3, won: false }, with: { p: 0.3 + l / 2, won: l === 1 } }]));
const rowsOf = (seed) => Object.entries(CAUSES).flatMap(([cause, { variants }]) => Object.entries(variants).flatMap(([variant, n]) => Array.from({ length: n }, () => ({ seed, cause, variant, verdict: 'supports', intake: { party: 'principal', rule: 'authorised_purchase' }, end: { party: 'principal', rule: 'authorised_purchase' }, paired }))));
const CALIBRATED = 'c'.repeat(40);
const ran = [];
const runSeed = async ({ seed, purpose }) => { ran.push([seed, purpose]); return { seed, rows: rowsOf(seed) }; };
const INPUTS = { rules: 'kya-liability-v3', weights: 'w1', files: { 'a.js': 'h1' } };
const provisional = () => { const { seal: _s, calibration: _c, ...c } = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); return { ...c, status: 'provisional' }; };
function files(config = provisional()) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kyaff-'));
  const f = { configFile: path.join(dir, 'config.json'), reportFile: path.join(dir, 'report.json') };
  writeFileSync(f.configFile, JSON.stringify(config));
  return { dir, ...f };
}
const frozen = (over = {}) => { const c = { ...provisional(), status: 'frozen', calibration: { seeds: [...KYA_K4_SEEDS.calibration], commit: CALIBRATED } }; return files({ ...c, seal: sealOf(c, INPUTS), ...over }); };
const evaluate = ({ dir: _dir, ...f }, over = {}) => runFriendlyFraudEvaluation({ git: gitFake(), inputs: () => INPUTS, runSeed, ...f, ...over });
const cli = async (argv, options) => { const out = []; const err = []; const code = await main(argv, { out: (m) => out.push(m), err: (m) => err.push(m), ...options }); return { code, out: out.join('\n'), err: err.join('\n') }; };
const contents = (f) => Object.fromEntries(readdirSync(f.dir).map(n => [n, readFileSync(path.join(f.dir, n), 'utf8')]));
const attempts = (f) => readFileSync(path.join(f.dir, path.basename(ATTEMPTS_FILE)), 'utf8').trim().split('\n').map(l => JSON.parse(l));
beforeEach(() => { ran.length = 0; planned.length = 0; });

describe('held-out: refusals', () => {
  it('in the order of the plan, each before a plan is made, with nothing written and only the reason printed', async () => {
    const dirty = gitFake({ state: () => ({ commit: COMMIT, changed: ['notes.txt'] }) });
    const wrong = { seeds: [HELD_OUT[0]], confirmHeldOut: false, git: { ...dirty, changedSince: () => ['backend/services/kya/constants.js'] } };   // all of it wrong; one thing after the other is put right
    const refused = async (f, over = {}) => {
      const before = contents(f);
      const r = await cli([], { evaluate: () => evaluate(f, { ...wrong, ...over }) });
      expect([r.code, r.out]).toEqual([1, '']);
      expect(contents(f)).toEqual(before);
      return r.err;
    };
    const withReport = (f) => { writeFileSync(f.reportFile, 'old'); return f; };
    expect(await refused(withReport(files()))).toBe('failed: config_not_frozen');
    expect(await refused(withReport(frozen({ seal: 'x' })))).toBe('failed: config_hash_changed');
    expect(await refused(withReport(frozen()))).toBe('failed: changed_since_calibration');
    wrong.git = dirty;
    expect(await refused(withReport(frozen()))).toBe('failed: heldout_report_exists');
    const f = frozen();
    expect(await refused(f)).toBe('failed: seeds_not_the_held_out_set');
    expect(await refused(f, { seeds: HELD_OUT })).toBe('failed: confirm_held_out_missing');
    expect(await refused(f, { seeds: HELD_OUT, confirmHeldOut: true })).toBe('failed: working_tree_dirty');
    expect([ran, planned]).toEqual([[], []]);
  });
  it('nothing may have changed since the commit of the calibration but the config it froze and the attempts log', async () => {
    const asked = [];
    const after = (files) => gitFake({ changedSince: (commit) => { asked.push(commit); return files; } });
    for (const file of ['backend/services/kya/liability/service.js', 'backend/services/kya/constants.js', 'backend/evaluation/shared/memory-query-db.js', 'package-lock.json']) await expect(evaluate(frozen(), { confirmHeldOut: true, git: after([OWN[0], file]) })).rejects.toMatchObject({ code: 'changed_since_calibration' });
    expect([new Set(asked), ran]).toEqual([new Set([CALIBRATED]), []]);
    await evaluate(frozen(), { confirmHeldOut: true, git: after(OWN) });
    expect(ran).toHaveLength(6);
  });
  it('a frozen config without the commit of its calibration, or with another one than was sealed, is refused', async () => {
    const c = { ...provisional(), status: 'frozen' };
    await expect(evaluate(files({ ...c, seal: sealOf(c, INPUTS) }), { confirmHeldOut: true })).rejects.toMatchObject({ code: 'config_not_frozen' });
    await expect(evaluate(frozen({ calibration: { seeds: [...KYA_K4_SEEDS.calibration], commit: COMMIT } }), { confirmHeldOut: true })).rejects.toMatchObject({ code: 'config_hash_changed' });
    expect(ran).toEqual([]);
  });
  it('the seal covers every value of the config, the rules, the weights and the files', async () => {
    const ask = (f, over = {}) => evaluate(f, { confirmHeldOut: true, ...over });
    for (const changed of [{ minimumCell: 10 }, { recognitionLevels: [0, 1] }, { minutes: 30 }, { note: 'x' }, { extra: 1 }]) await expect(ask(frozen(changed))).rejects.toMatchObject({ code: 'config_hash_changed' });
    for (const over of [{ rules: 'v4' }, { weights: 'w2' }, { files: { 'a.js': 'h2' } }]) await expect(ask(frozen(), { inputs: () => ({ ...INPUTS, ...over }) })).rejects.toMatchObject({ code: 'config_hash_changed' });
    expect(ran).toEqual([]);
  });
  it('a held-out seed never runs as anything else, and no other seed as held-out', async () => {
    const f = frozen();
    for (const seeds of [[HELD_OUT[0]], [7, HELD_OUT[5]], HELD_OUT.slice(1), [...HELD_OUT, 7], [7], [...KYA_K4_SEEDS.calibration]]) await expect(evaluate(f, { seeds, confirmHeldOut: true })).rejects.toMatchObject({ code: 'seeds_not_the_held_out_set' });
    for (const seeds of [[HELD_OUT[0]], [7, HELD_OUT[5]]]) await expect(evaluate(f, { seeds })).rejects.toMatchObject({ code: 'seeds_not_the_held_out_set' });
    for (const seed of [...KYA_K4_SEEDS.calibration, 3070, 3071, 3073, 3201, 3301, 0]) await expect(evaluate(f, { seeds: [seed] })).rejects.toMatchObject({ code: 'seed_purpose_mismatch' });
    for (const seeds of [[], [7, 7], '7', null]) await expect(evaluate(f, { seeds })).rejects.toMatchObject({ code: 'seeds_invalid' });
    expect(ran).toEqual([]);
  });
  it('a git that fails refuses', async () => {
    await expect(evaluate(frozen(), { confirmHeldOut: true, git: gitFake({ state: () => { throw Object.assign(new Error('x'), { code: 'git_unavailable' }); } }) })).rejects.toMatchObject({ code: 'git_unavailable' });
    expect(ran).toEqual([]);
  });
});

describe('held-out: the one run', () => {
  const run = (f, over) => evaluate(f, { confirmHeldOut: true, ...over });
  it('runs the six seeds, writes before it prints, logs the attempt, and never runs again', async () => {
    const f = frozen();
    const seen = [];
    expect(await main([], { out: () => seen.push(existsSync(f.reportFile)), err: (m) => seen.push(m), evaluate: () => run(f) })).toBe(0);
    expect(new Set(seen)).toEqual(new Set([true]));
    expect(ran).toEqual(HELD_OUT.map(s => [s, 'held_out']));
    const r = JSON.parse(readFileSync(f.reportFile, 'utf8'));
    expect(r).toMatchObject({ version: 'kya-friendly-fraud-v1', kind: 'held_out', seeds: HELD_OUT, commit: COMMIT, control: { recognition: 0, identical: true } });
    expect(r.harmful.victimWronglySupported).toMatchObject({ count: 120, of: 120 });
    expect(Object.keys(r).indexOf('harmful')).toBeLessThan(Object.keys(r).indexOf('evidence'));
    expect(attempts(f).map(a => a.outcome)).toEqual(['started', 'report_written']);
    await expect(run(f)).rejects.toMatchObject({ code: 'heldout_report_exists' });
    expect(ran).toHaveLength(6);
  });
  it('a second attempt only after one that printed no number, and the report names every attempt', async () => {
    const f = frozen();
    await expect(run(f, { runSeed: async () => { throw Object.assign(new Error('x'), { code: 'episode_incomplete', reasons: ['a'] }); } })).rejects.toMatchObject({ code: 'held_out_incomplete' });
    writeFileSync(path.join(f.dir, path.basename(ATTEMPTS_FILE)), `${JSON.stringify({ id: 'cut-off', startedAt: 't0', at: 't0', commit: COMMIT, outcome: 'started' })}\n`, { flag: 'a' });
    const r = await run(f);
    expect(r.attempts.map(a => a.outcome)).toEqual(['held_out_incomplete', 'no_end_recorded', 'this_report']);
    for (const a of r.attempts) expect(Object.keys(a)).toEqual(['startedAt', 'commit', 'outcome']);
    expect(JSON.parse(readFileSync(f.reportFile, 'utf8')).attempts).toEqual(r.attempts);
  });
  it('a report that was written once is spent for good, also when it or its log is gone', async () => {
    const f = frozen();
    await run(f);
    ran.length = 0;
    rmSync(f.reportFile);
    await expect(run(f)).rejects.toMatchObject({ code: 'held_out_spent' });
    const line = JSON.stringify({ id: 'x', startedAt: 't', at: 't', commit: COMMIT, outcome: 'report_written' });
    await expect(run(frozen(), { git: gitFake({ linesEver: (file) => (file === ATTEMPTS_FILE ? [line] : []) }) })).rejects.toMatchObject({ code: 'held_out_spent' });
    await expect(run(frozen(), { git: gitFake({ everHad: (file) => file.endsWith('kya-friendly-fraud-heldout-3401-3406.json') }) })).rejects.toMatchObject({ code: 'held_out_spent' });
    await expect(run(frozen(), { git: gitFake({ linesEver: () => ['not json'] }) })).rejects.toMatchObject({ code: 'attempts_log_invalid' });
    expect(ran).toEqual([]);
  });
  it('two runs at once: one report, and the other one prints no metric', async () => {
    const f = frozen();
    let started = 0; let go; const both = new Promise((r) => { go = r; });
    const together = async (o) => { if (o.seed === HELD_OUT[0] && ++started === 2) go(); await both; return runSeed(o); };
    const results = await Promise.all([1, 2].map(() => cli([], { evaluate: () => run(f, { runSeed: together }) })));
    expect(results.map(r => r.code).sort()).toEqual([0, 1]);
    expect(results.find(r => r.code === 1)).toEqual({ code: 1, out: '', err: 'failed: heldout_report_exists' });
  });
  it('an incomplete episode, a missing cause, a failed control or a changed tree: a code, no metric, nothing written', async () => {
    const at = (seed, change) => async (o) => (o.seed === seed ? change(await runSeed(o)) : runSeed(o));
    let states = 0;
    const cases = [
      [{ runSeed: at(HELD_OUT[2], () => { throw Object.assign(new Error('x'), { code: 'episode_incomplete', reasons: ['dispute_not_paid'] }); }) }, `held_out_incomplete: seed ${HELD_OUT[2]}: dispute_not_paid; nothing written`],
      [{ runSeed: at(HELD_OUT[2], () => { throw new Error('won=4'); }) }, `held_out_incomplete: seed ${HELD_OUT[2]}: Error; nothing written`],
      [{ runSeed: at(HELD_OUT[1], (r) => ({ ...r, rows: r.rows.filter(x => x.variant !== 'untraced') })) }, `held_out_incomplete: seed ${HELD_OUT[1]}: cause_missing_genuine_victim; nothing written`],
      [{ runSeed: at(HELD_OUT[3], (r) => ({ ...r, rows: r.rows.map((x, i) => (i ? x : { ...x, paired: { ...x.paired, 0: x.paired[1] } })) })) }, 'failed: control_failed'],
      [{ git: gitFake({ state: () => ({ commit: states++ ? 'b'.repeat(40) : COMMIT, changed: [] }) }) }, 'held_out_incomplete: tree_changed_during_run; nothing written']
    ];
    for (const [over, message] of cases) {
      const f = frozen();
      const r = await cli([], { evaluate: () => run(f, over) });
      expect(r).toEqual({ code: 1, out: '', err: message });
      expect(existsSync(f.reportFile)).toBe(false);
      expect(attempts(f)).toHaveLength(2);
    }
  });
});

describe('smoke and calibration', () => {
  it('development seeds: prints, writes nothing, whatever the config says', async () => {
    const f = files();
    const before = contents(f);
    const r = await cli(['--seeds', '7,8'], { evaluate: (o) => evaluate(f, o) });
    expect([r.code, r.err]).toEqual([0, '']);
    expect(JSON.parse(r.out)).toMatchObject({ kind: 'smoke', seeds: [7, 8] });
    expect(ran).toEqual([[7, 'development'], [8, 'development']]);
    expect(contents(f)).toEqual(before);
  });
  it('calibration: exactly its seeds, complete, prints no result, then freezes the config', async () => {
    const f = files();
    const r = await cli(['--calibrate'], { calibrateRun: () => calibrate({ configFile: f.configFile, git: gitFake(), inputs: () => INPUTS, runSeed }) });
    expect([r.code, r.err]).toEqual([0, '']);
    expect(ran).toEqual(KYA_K4_SEEDS.calibration.map(s => [s, 'calibration']));
    expect(r.out).not.toMatch(/principal|supports|rate|won/);
    const c = JSON.parse(readFileSync(f.configFile, 'utf8'));
    expect(c).toMatchObject({ status: 'frozen', calibration: { seeds: [...KYA_K4_SEEDS.calibration], commit: COMMIT } });
    expect(c.seal).toBe(sealOf(c, INPUTS));
    ran.length = 0;
    await evaluate(f, { confirmHeldOut: true });
    expect(ran).toHaveLength(6);
  });
  it('a tree that changed while the calibration ran freezes nothing', async () => {
    for (const later of [{ commit: 'b'.repeat(40), changed: [] }, { commit: COMMIT, changed: ['backend/services/kya/constants.js'] }]) {
      const f = files(); const before = contents(f); let n = 0;
      await expect(calibrate({ configFile: f.configFile, git: gitFake({ state: () => (n++ ? later : { commit: COMMIT, changed: [] }) }), inputs: () => INPUTS, runSeed })).rejects.toMatchObject({ code: 'calibration_incomplete', message: 'calibration_incomplete: tree_changed_during_run; nothing written' });
      expect(contents(f)).toEqual(before);
    }
  });
  it('a calibration that is not complete, or a config that is frozen, changes nothing', async () => {
    for (const [f, over, code] of [[files(), { runSeed: async () => { throw Object.assign(new Error('x'), { code: 'episode_incomplete', reasons: ['a'] }); } }, 'calibration_incomplete'], [files(), { git: gitFake({ state: () => ({ commit: COMMIT, changed: ['x'] }) }) }, 'working_tree_dirty'], [frozen(), {}, 'config_already_frozen']]) {
      const before = contents(f);
      await expect(calibrate({ configFile: f.configFile, git: gitFake(), inputs: () => INPUTS, runSeed, ...over })).rejects.toMatchObject({ code });
      expect(contents(f)).toEqual(before);
    }
  });
  it('flags: unknown ones, empty seeds and two purposes at once are refused', async () => {
    const never = { evaluate: () => { throw new Error('ran'); }, calibrateRun: () => { throw new Error('ran'); } };
    for (const argv of [['--seeds', ''], ['--seeds', '7,x'], ['--what'], ['--calibrate', '--seeds', '7'], ['--calibrate', '--confirm-held-out']]) expect((await cli(argv, never)).code, argv.join(' ')).toBe(1);
  });
});
