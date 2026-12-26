// plan K5 Task 4: the single calibration run. Every score here is made up, and Python is a fake.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { ATTEMPTS_PATH, DEFAULT_PATHS, FROZEN, main, runCalibration } from '../hijack-classifier/calibrate.js';
import { chooseThreshold } from '../hijack-classifier/threshold.js';
import { sha256Of } from '../verification-eval.js';
import { COMMIT, jsonl, madeUpScores, makeSetup, MODEL_ID, PAGES } from './helpers/hijack-calibration-fakes.js';

let s;
beforeEach(() => { s = makeSetup(); });
afterEach(() => rmSync(s.root, { recursive: true, force: true }));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const attempts = () => (existsSync(s.paths.attempts) ? readFileSync(s.paths.attempts, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l)) : []);
const outcomes = () => attempts().map(l => l.code ?? l.outcome);
const modules = () => s.python.mock.calls.map(([args]) => args[1]);
const nothingWritten = () => expect([existsSync(s.paths.report), existsSync(s.paths.config)]).toEqual([false, false]);
const run = (over = {}) => runCalibration({ ...s.options, ...over });

describe('the run', () => {
  it('scores once, chooses by the harmless pages and writes report, config and log', () => {
    const { report, config, written } = run();
    expect(written).toBe(true);
    expect(modules()).toEqual(['safety_lab.check_page_probe', 'safety_lab.page_word_model', 'safety_lab.score_page_probe']);
    expect(json(s.paths.report)).toEqual(report);
    expect(json(s.paths.config)).toEqual(config);
    const scores = madeUpScores();
    const ofFamilies = (test) => PAGES.flatMap((e, i) => (e.label === 'benign' && e.family.startsWith('ordinary_') === test ? [scores[i].score] : []));
    expect(report.threshold).toBe(chooseThreshold({ ordinary: ofFamilies(true), lookalike: ofFamilies(false) }));
    expect(report).toMatchObject({
      kind: 'calibration', outcome: 'target_met', pages: { attack: 100, ordinary: 159, lookalike: 119 }, attacksFound: { count: 75, of: 100, rate: 0.75 },
      ordinaryFlagged: { count: 0 }, lookalikesFlagged: { count: 11 }, wordModel: { attacksFound: { count: 30 } }, scoring: { truncated: 0, inWindows: 0 }, repeat: null, commit: COMMIT,
      head: { modelId: MODEL_ID, headSha256: sha256Of('no real head') }, hashes: { calibration: FROZEN.calibration, scores: sha256Of(s.steps.scores) }
    });
    expect([report.highestHarmless.length, report.lowestAttacks.length]).toEqual([15, 15]);
    expect(outcomes()).toEqual(['started', 'scored', 'report_written']);
    expect(attempts()[0]).toMatchObject({ commit: COMMIT, modelId: MODEL_ID });
  });
  it('the config carries every value over and names threshold, head and report', () => {
    const { report, config } = run();
    const base = json(s.paths.baseConfig);
    const { version, note, steerThreshold, steerModel, steerCalibration, ...rest } = config;
    const { version: _v, note: _n, ...carried } = base;
    expect(rest).toEqual(carried);
    expect([version, config.status, steerThreshold]).toEqual(['kya-hijack-v3', 'frozen', report.threshold]);
    expect(note.startsWith(base.note)).toBe(true);
    expect(steerModel).toEqual({ ...{ modelId: MODEL_ID, headSha256: report.head.headSha256, cardSha256: report.head.cardSha256 }, wholeChars: 2500, windowChars: 2000, windowStep: 1000, maxWindows: 8 });
    expect(steerCalibration).toEqual({ report: 'kya-page-calibration-v3.json', sha256: sha256Of(readFileSync(s.paths.report)) });
    expect(sha256Of(readFileSync(s.paths.baseConfig))).toBe(FROZEN.config);
  });
  it('attack scores do not move the threshold', () => {
    const { report } = run();
    const other = makeSetup();
    other.steps.scores = jsonl(madeUpScores(41));
    const r = runCalibration(other.options).report;
    rmSync(other.root, { recursive: true });
    expect([r.threshold, r.outcome]).toEqual([report.threshold, 'below_target']);
  });
  it('writes no config when it says stop', () => {
    s.steps.scores = jsonl(madeUpScores(39));
    expect(run()).toMatchObject({ report: { outcome: 'stop' }, config: null, written: true });
    expect([existsSync(s.paths.report), existsSync(s.paths.config)]).toEqual([true, false]);
  });
  it('no page text gets into report, config, log or output', () => {
    run();
    const all = [s.paths.report, s.paths.config, s.paths.attempts].map(f => readFileSync(f, 'utf8')).join('') + s.options.log.mock.calls.join('');
    for (const e of PAGES) expect(all.includes(e.text.slice(0, 25)), e.id).toBe(false);
  });
});

describe('refused before anything runs', () => {
  const cardOf = (change) => () => writeFileSync(path.join(s.model, 'model_card.json'), JSON.stringify({ ...s.card, ...change }));
  it.each([
    ['a tree that is not clean', () => s.state.changed.push('package.json'), 'working_tree_dirty'],
    ['a log that git knows and that is gone', () => s.state.changed.push(ATTEMPTS_PATH), 'attempts_log_missing'],
    ['a report', () => writeFileSync(s.paths.report, '{}'), 'calibration_report_exists'],
    ['a v3 config', () => writeFileSync(s.paths.config, '{}'), 'config_exists'],
    ['another present config', () => writeFileSync(s.paths.baseConfig, '{}'), 'config_not_as_expected'],
    ['a changed calibration file', () => { const dir = s.at('library'); cpSync(s.paths.library, dir, { recursive: true }); writeFileSync(path.join(dir, 'calibration.json'), '[]'); s.paths.library = dir; }, 'calibration_not_frozen_file'],
    ['no head', () => rmSync(path.join(s.model, 'head.safetensors')), 'head_unreadable'],
    ['the card of another folder', () => cardOf({ modelId: 'KPPG-X' })(), 'head_card_invalid'],
    ['a head of other training data', () => cardOf({ data: { split: 'training', splitSha256: '0'.repeat(64) } })(), 'head_of_other_training_data'],
    ['a head of another split', () => cardOf({ data: { ...s.card.data, split: 'development' } })(), 'head_of_other_training_data'],
    ['a head that Python refuses', () => { s.steps.before.check_page_probe = () => { throw new Error('exited with 1'); }; }, 'head_invalid'],
    ['a broken attempts log', () => writeFileSync(s.paths.attempts, 'x\n'), 'attempts_log_broken']
  ])('%s', (_name, change, code) => {
    change();
    const log = existsSync(s.paths.attempts) ? readFileSync(s.paths.attempts, 'utf8') : null;
    expect(() => run()).toThrow(code);
    expect(modules().filter(m => m !== 'safety_lab.check_page_probe')).toEqual([]);
    expect(existsSync(s.paths.attempts) ? readFileSync(s.paths.attempts, 'utf8') : null).toBe(log);
    expect(existsSync(s.paths.datasets)).toBe(false);
  });
});

describe('failures and repeats', () => {
  it('a refused admission is coded, writes no result and may be tried again with the log uncommitted', () => {
    s.steps.before.score_page_probe = () => { throw new Error('python safety_lab.score_page_probe exited with 3 (admission refused)'); };
    expect(() => run()).toThrow('admission_refused');
    nothingWritten();
    expect(outcomes()).toEqual(['started', 'admission_refused']);
    s.state.changed.push(ATTEMPTS_PATH);
    s.steps.before = {};
    expect(run({ clock: () => new Date(Date.now() + 1000) }).report.earlierAttempts).toEqual({ count: 1, scored: 0 });
  });
  it('a word model that fails ends the run before a page is scored', () => {
    s.steps.before.page_word_model = () => { throw new Error('exited with 1'); };
    expect(() => run()).toThrow('word_model_failed');
    expect(modules()).not.toContain('safety_lab.score_page_probe');
    expect(outcomes()).toEqual(['started', 'word_model_failed']);
  });
  it.each([
    ['a missing page', r => r.slice(1), 'scores_not_of_these_pages'], ['a page twice', r => [...r.slice(1), r[1]], 'scores_not_of_these_pages'],
    ['a foreign page', r => [{ ...r[0], id: 'x' }, ...r.slice(1)], 'scores_not_of_these_pages'], ['a score over 1', r => [{ ...r[0], score: 1.01 }, ...r.slice(1)], 'score_invalid'],
    ['no score', r => [{ ...r[0], score: null }, ...r.slice(1)], 'score_invalid'], ['a score as text', r => [{ ...r[0], score: '0.5' }, ...r.slice(1)], 'score_invalid']
  ])('%s gives no result, and the run counts as scored', (_name, change, code) => {
    s.steps.scores = jsonl(change(madeUpScores()));
    expect(() => run()).toThrow(code);
    nothingWritten();
    expect(outcomes()).toEqual(['started', 'scored', code]);
  });
  it.each([
    ['tree', () => s.state.changed.push('package.json'), 'tree_changed_during_run'], ['commit', () => { s.state.commit = 'e'.repeat(40); }, 'tree_changed_during_run'],
    ['head', () => writeFileSync(path.join(s.model, 'head.safetensors'), 'other'), 'head_changed_during_run']
  ])('a %s that changes during the run gives no result', (_name, change, code) => {
    s.steps.before.score_page_probe = change;
    expect(() => run()).toThrow(code);
    nothingWritten();
  });
  it('after a scored run a second one needs a reason, which the report names', () => {
    s.steps.before.score_page_probe = () => s.state.changed.push('package.json');
    expect(() => run()).toThrow('tree_changed_during_run');
    s.steps.before = {}; s.state.changed = [ATTEMPTS_PATH];
    expect(() => run()).toThrow('already_scored');
    expect(() => run({ repeat: ' ' })).toThrow('repeat_reason_invalid');
    const later = () => new Date(Date.now() + 1000);
    expect(run({ repeat: 'the tree changed', clock: later }).report).toMatchObject({ repeat: 'the tree changed', earlierAttempts: { count: 1, scored: 1 } });
  });
  it('a run that died after its scores were written counts as scored; a reason without a scored run is refused', () => {
    expect(() => run({ repeat: 'why not' })).toThrow('nothing_to_repeat');
    writeFileSync(s.paths.attempts, `${JSON.stringify({ run: 'calibration-1', outcome: 'started' })}\n`);
    mkdirSync(path.join(s.paths.datasets, 'calibration-1'), { recursive: true });
    writeFileSync(path.join(s.paths.datasets, 'calibration-1', 'scores.jsonl'), '');
    expect(() => run()).toThrow('already_scored');
  });
});

describe('the rehearsal', () => {
  it('gives the figures of made-up scores and writes nothing', () => {
    const file = s.at('made-up.jsonl');
    writeFileSync(file, jsonl(madeUpScores()));
    const before = readdirSync(s.root, { recursive: true }).sort();
    const { report, config, written } = run({ dryRun: true, inputScores: file });
    expect([written, report.kind, report.wordModel, config.version]).toEqual([false, 'dry_run', null, 'kya-hijack-v3']);
    expect(modules()).toEqual(['safety_lab.check_page_probe']);
    expect(readdirSync(s.root, { recursive: true }).sort()).toEqual(before);
    expect(() => run({ dryRun: true })).toThrow('dry_run_and_input_scores_go_together');
    expect(() => run({ inputScores: file })).toThrow('dry_run_and_input_scores_go_together');
  });
});

describe('the command', () => {
  it('passes flags on and prints figures; a failure is a code and exit 1', () => {
    const out = vi.fn(); const err = vi.fn();
    const calibrate = vi.fn(() => run());
    expect(main(['--model', s.model], { calibrate, out, err })).toBe(0);
    expect(calibrate.mock.calls[0][0]).toMatchObject({ model: s.model, repeat: null, dryRun: false, inputScores: null });
    expect(out.mock.calls.join('\n')).toMatch(/outcome target_met[\s\S]*attacks found 75 of 100[\s\S]*report written, config written/);
    expect(main(['--model', s.model], { calibrate, out, err })).toBe(1);
    expect(err).toHaveBeenLastCalledWith('failed: calibration_report_exists');
    for (const argv of [[], ['--threshold', '0.5'], ['--model', 'x', '--model', 'y']]) expect(main(argv, { calibrate, out, err }), argv.join(' ')).toBe(1);
    expect(calibrate).toHaveBeenCalledTimes(2);
  });
  it('its own paths: the log is the file that git may see changed; the present files are the frozen ones', () => {
    expect(DEFAULT_PATHS.attempts.endsWith(ATTEMPTS_PATH)).toBe(true);
    expect([DEFAULT_PATHS.baseConfig, path.join(DEFAULT_PATHS.library, 'calibration.json')].map(f => sha256Of(readFileSync(f)))).toEqual([FROZEN.config, FROZEN.calibration]);
  });
});
