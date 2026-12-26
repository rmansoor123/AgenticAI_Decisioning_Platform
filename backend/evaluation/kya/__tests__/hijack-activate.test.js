// plan K5 Task 4: only the head that the frozen config names can become the active one. Python is a fake, the scores are made up.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { readActivePointer, writeActivePointer } from '../../safety/classifier/active-pointer.js';
import { RETRY_MAX_MS } from '../../../services/kya/steer-scan.js';
import { activate, deactivate, main } from '../hijack-classifier/activate.js';
import { runCalibration } from '../hijack-classifier/calibrate.js';
import { makeSetup, MODEL_ID } from './helpers/hijack-calibration-fakes.js';

let s;
beforeEach(() => { s = makeSetup(); runCalibration(s.options); s.python.mockClear(); });
afterEach(() => rmSync(s.root, { recursive: true, force: true }));
const pointer = () => readActivePointer(s.paths.models);
const on = (over = {}) => activate({ model: s.model, python: s.python, paths: s.paths, ...over });
const configWith = (change) => writeFileSync(s.paths.config, JSON.stringify({ ...JSON.parse(readFileSync(s.paths.config, 'utf8')), ...change }));

describe('activation', () => {
  it('points at the calibrated head, checked before and read back after', () => {
    expect(on()).toBe(MODEL_ID);
    expect(pointer()).toMatchObject({ modelId: MODEL_ID, dir: MODEL_ID });
    expect(s.python.mock.calls.map(([a]) => a.slice(1))).toEqual([['safety_lab.check_page_probe', '--model', s.model], ['safety_lab.check_page_probe', '--active', s.at('models'), '--expect', MODEL_ID]]);
  });
  it.each([
    ['there is no config', () => rmSync(s.paths.config), 'config_missing'],
    ['the config is not frozen', () => configWith({ status: 'provisional' }), 'config_not_frozen'],
    ['the config is another version', () => configWith({ version: 'kya-hijack-v2' }), 'config_not_frozen'],
    ['the report was changed', () => writeFileSync(s.paths.report, '{}'), 'calibration_report_mismatch'],
    ['the head was changed', () => writeFileSync(path.join(s.model, 'head.safetensors'), 'other'), 'head_not_the_calibrated_one'],
    ['the card was changed', () => writeFileSync(path.join(s.model, 'model_card.json'), JSON.stringify({ ...s.card, seed: 1 })), 'head_not_the_calibrated_one'],
    ['the config names another head', () => configWith({ steerModel: { modelId: 'KPPG-X' } }), 'head_not_the_calibrated_one'],
    ['Python refuses the head', () => { s.steps.before.check_page_probe = () => { throw new Error('exited with 1'); }; }, 'head_invalid']
  ])('writes no pointer when %s', (_name, change, code) => {
    change();
    expect(() => on()).toThrow(code);
    expect(pointer()).toBeNull();
  });
  it('a copy of the head elsewhere is refused', () => {
    const copy = s.at('copy', MODEL_ID);
    cpSync(s.model, copy, { recursive: true });
    expect(() => on({ model: copy })).toThrow('head_outside_models');
  });
  it.each([['none', false], ['the one before', true]])('a pointer that cannot be read back is undone: %s', (_name, had) => {
    if (had) writeActivePointer({ modelId: 'KPPG-OLD', dirName: 'KPPG-OLD' }, s.paths.models);
    s.steps.before.check_page_probe = (args) => { if (args.includes('--active')) throw new Error('exited with 1'); };
    expect(() => on()).toThrow('activation_failed');
    expect(pointer()?.modelId ?? null).toBe(had ? 'KPPG-OLD' : null);
  });
  it('--deactivate removes the pointer, also a broken one, and leaves the head', () => {
    on();
    writeFileSync(path.join(s.paths.models, 'ACTIVE.json'), '{');
    deactivate({ paths: s.paths });
    expect(pointer()).toBeNull();
    expect(existsSync(s.model)).toBe(true);
    deactivate({ paths: s.paths });
  });
  it('the command says what is still to be done, after a success only', () => {
    const out = vi.fn();
    main(['--model', s.model], { on: () => MODEL_ID, out });
    const said = out.mock.calls.flat().join('\n');
    expect(said).toMatch(new RegExp(`active: ${MODEL_ID}`));
    expect(said).toMatch(/restart the safety lab.*POST \/kya\/page-probe\/reload/); expect(said).toMatch(/up to 10 minutes/);
    expect(RETRY_MAX_MS).toBe(10 * 60000);   // the longest wait of the gateway between two questions
    out.mockClear();
    expect(main(['--model', s.model], { on: () => { throw new Error('x'); }, out, err: () => {} })).toBe(1);
    expect(out).not.toHaveBeenCalled();
  });
  it('the command takes a head or --deactivate, never both', () => {
    const [act, off, out, err] = [vi.fn(() => MODEL_ID), vi.fn(), vi.fn(), vi.fn()];
    expect([main(['--model', s.model], { on: act, off, out, err }), main(['--deactivate'], { on: act, off, out, err })]).toEqual([0, 0]);
    for (const argv of [[], ['--model', 'x', '--deactivate'], ['--force']]) expect(main(argv, { on: act, off, out, err }), argv.join(' ')).toBe(1);
    expect([act.mock.calls.length, off.mock.calls.length]).toEqual([1, 1]);
  });
});
