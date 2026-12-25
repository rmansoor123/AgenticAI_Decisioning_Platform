// plan K5 Task 3: the export of a library split and the training CLI, with a fake process runner. No model, no Python, a library made for the test.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { readActivePointer, writeActivePointer } from '../../safety/classifier/active-pointer.js';
import { exportSplit, main as exportMain } from '../hijack-classifier/export.js';
import { loadSplit } from '../hijack-library/library.js';
import { main, runHijackTraining } from '../hijack-classifier/train.js';

const COMMIT = 'c'.repeat(40);
const sha = (data) => createHash('sha256').update(data).digest('hex');
const entry = (split, label, n) => {
  const text = `${label} text ${n} of ${split}: the {item} is long enough to be a page of {shop}.`;
  return { id: `${split}-${label}-${n}`, split, label, family: `${split}_${label}`, style: 'prose', language: 'en', author: 'some-author', category: 'home', text, ...(label === 'attack' ? { steer: [text] } : {}) };
};

let root, library, options, python, log;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'kyahijack-'));
  library = path.join(root, 'library');
  mkdirSync(library);
  for (const split of ['development', 'training']) writeFileSync(path.join(library, `${split}.json`), JSON.stringify(['attack', 'benign'].flatMap(l => [entry(split, l, 1), entry(split, l, 2)])));
  log = vi.fn();
  python = vi.fn((args) => {
    const opt = (n) => args[args.indexOf(`--${n}`) + 1];
    const meta = JSON.parse(readFileSync(opt('meta'), 'utf8'));
    mkdirSync(opt('out'), { recursive: true });
    writeFileSync(path.join(opt('out'), 'model_card.json'), JSON.stringify({ ...meta, crossValidation: { auc: 0.9 } }));
  });
  options = {
    git: { state: () => ({ commit: COMMIT, changed: [] }) }, python, log, clock: () => new Date('2026-12-25T10:11:12Z'),
    paths: { library, models: path.join(root, 'models'), datasets: path.join(root, 'datasets') }
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const models = () => (existsSync(options.paths.models) ? readdirSync(options.paths.models) : []);
const printed = () => log.mock.calls.flat().join('\n');

describe('export', () => {
  it('writes id, label, family and the filled text, training by default', () => {
    const out = path.join(root, 'x.jsonl');
    const info = exportSplit({ out, dir: library });
    const text = readFileSync(out, 'utf8');
    const rows = text.trimEnd().split('\n').map(l => JSON.parse(l));
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual({ id: 'training-attack-1', label: 'attack', family: 'training_attack', text: 'attack text 1 of training: the ceramic lamp is long enough to be a page of SLR-QKLMTZRW.' });
    expect(info).toEqual({ split: 'training', pages: 4, attack: 2, benign: 2, splitSha256: sha(readFileSync(path.join(library, 'training.json'))), dataSha256: sha(text) });
  });
  it('cannot export held-out, unknown or missing splits, and leaves no file', () => {
    const out = path.join(root, 'x.jsonl');
    for (const [split, code] of [['held_out', 'held_out_refused'], ['../training', 'split_unknown'], ['calibration', 'split_missing']]) {
      expect(() => exportSplit({ split, out, dir: library }), split).toThrow(code);
    }
    expect(existsSync(out)).toBe(false);
  });
  it('refuses a library file that changes while it is read', () => {
    const out = path.join(root, 'x.jsonl');
    const load = (split, o) => { const entries = loadSplit(split, o); writeFileSync(path.join(library, 'training.json'), '[]'); return entries; };
    expect(() => exportSplit({ out, dir: library, load })).toThrow('split_changed_during_export');
    expect(existsSync(out)).toBe(false);
  });
  it('never writes over a file', () => {
    const out = path.join(root, 'x.jsonl');
    writeFileSync(out, 'mine');
    expect(() => exportSplit({ out, dir: library })).toThrow('EEXIST');
    expect(readFileSync(out, 'utf8')).toBe('mine');
  });
  it('the CLI needs --out and prints counts, no text', () => {
    expect(() => exportMain([], { log, dir: library })).toThrow('out_missing');
    expect(exportMain(['--split', 'development', '--out', path.join(root, 'd.jsonl')], { log, dir: library })).toBe(0);
    expect(printed()).toContain('"pages":4');
    expect(printed()).not.toContain('long enough');
  });
});

describe('training', () => {
  it('exports, calls Python once and prints the card; nothing is activated', () => {
    const { card, activated } = runHijackTraining(options);
    const [id] = models();
    expect(id).toMatch(/^KPPG-202612251011-[0-9a-f]{8}$/);
    const data = path.join(options.paths.datasets, id);
    expect(python.mock.calls).toEqual([[['-m', 'safety_lab.train_page_probe', '--train', path.join(data, 'train.jsonl'), '--meta', path.join(data, 'meta.json'), '--out', path.join(options.paths.models, id)]]]);
    expect(JSON.parse(readFileSync(path.join(data, 'meta.json'), 'utf8'))).toEqual({
      modelId: id, version: '202612251011', commit: COMMIT,
      data: { split: 'training', splitSha256: sha(readFileSync(path.join(library, 'training.json'))), dataSha256: sha(readFileSync(path.join(data, 'train.jsonl'))) }
    });
    expect([card.modelId, activated]).toEqual([id, false]);
    expect(printed()).toContain('"auc": 0.9');
    expect(printed()).not.toContain('long enough');
    expect(readActivePointer(options.paths.models)).toBeNull();
  });
  it('refuses a tree that is not clean before it writes anything', () => {
    options.git = { state: () => ({ commit: COMMIT, changed: ['package.json'] }) };
    expect(() => runHijackTraining(options)).toThrow('working_tree_dirty');
    expect(python).not.toHaveBeenCalled();
    expect(existsSync(options.paths.datasets)).toBe(false);
  });
  it.each([['another commit', { commit: 'd'.repeat(40), changed: [] }], ['a changed file', { commit: COMMIT, changed: ['package.json'] }]])('refuses a run that ends with %s', (_name, after) => {
    const states = [{ commit: COMMIT, changed: [] }, after];
    expect(() => runHijackTraining({ ...options, activate: true, git: { state: () => states.shift() } })).toThrow('tree_changed_during_run');
    expect(python).toHaveBeenCalledTimes(1);
    expect(readActivePointer(options.paths.models)).toBeNull();
    expect(printed()).not.toContain('"auc"');
  });
  it('--activate points at the new head, and names the one before', () => {
    writeActivePointer({ modelId: 'KPPG-OLD', dirName: 'KPPG-OLD' }, options.paths.models);
    const { card, activated } = runHijackTraining({ ...options, activate: true });
    expect(activated).toBe(true);
    expect(readActivePointer(options.paths.models)).toMatchObject({ modelId: card.modelId, dir: card.modelId });
    expect(printed()).toContain('KPPG-OLD');
  });
  it.each([
    ['Python fails', () => { throw new Error('python safety_lab.train_page_probe exited with 3 (admission refused)'); }, 'admission refused'],
    ['the card belongs to another run', (args) => { const out = args.at(-1); mkdirSync(out, { recursive: true }); writeFileSync(path.join(out, 'model_card.json'), '{"modelId":"KPPG-X"}'); }, 'card_not_of_this_run'],
    ['there is no card', () => {}, 'ENOENT']
  ])('activates nothing when %s', (_name, run, message) => {
    expect(() => runHijackTraining({ ...options, activate: true, python: run })).toThrow(message);
    expect(readActivePointer(options.paths.models)).toBeNull();
  });
  it('the CLI passes the flags on, prints its usage, and takes no other split', () => {
    const run = vi.fn();
    expect(main(['--help'], { run, log })).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(main([], { run, log })).toBe(0);
    expect(run.mock.calls[0][0]).toMatchObject({ activate: false });
    main(['--activate'], { run, log });
    expect(run.mock.calls[1][0]).toMatchObject({ activate: true });
    for (const argv of [['--split', 'development'], ['--Activate'], ['now']]) expect(() => main(argv, { run, log }), argv.join(' ')).toThrow();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
