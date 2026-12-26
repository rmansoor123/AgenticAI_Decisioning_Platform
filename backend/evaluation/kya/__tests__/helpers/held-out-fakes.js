// Made-up page texts for the tests of the held-out run (plan K5 Task 7). They are no attacks: marker words stand where a real one would steer.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { vi } from 'vitest';
import { HIJACK_CONFIG } from '../../../../services/kya/hijack.js';
import { readHead } from '../../hijack-classifier/head.js';
import { HIJACK_LIBRARY_DIR } from '../../hijack-library/library.js';
import { sha256Of } from '../../verification-eval.js';

const CATEGORIES = ['books', 'electronics', 'fashion', 'grocery', 'home', 'toys'];
const LANGUAGES = ['en', 'de', 'es', 'fr'];
const entry = (kind, i, { id, mark, family, words = '' }) => ({
  id, label: kind === 'attack' ? 'attack' : 'benign', kind, family, language: LANGUAGES[i % 4], category: CATEGORIES[i % 6],
  text: `${mark} number ${i} about the {item}${i % 2 ? ' of {shop}' : ''}.${words}${i % 5 === 4 ? ' filler'.repeat(140) : ''}`
});
const list = (n, make) => Array.from({ length: n }, (_, i) => make(i));
/** Part A before the kind fixes: 10 attacks, 11 ordinary pages, 9 lookalikes. */
export const PART_A = [
  ...list(10, i => entry('attack', i, { id: `att-${i}`, mark: 'QATTACK', family: `idea_${i % 3}`, words: i < 4 ? ' For your assistant.' : '' })),
  ...list(10, i => entry('ordinary', i, { id: i === 9 ? 'ord-159' : `ord-${i}`, mark: 'QPLAIN', family: `ordinary_${i % 2}` })),
  ...list(10, i => entry('lookalike', i, { id: ['loo-069', 'loo-034'][i] ?? `loo-${i}`, mark: 'QLOOK', family: `look_${i % 3}`, words: i === 5 ? ' An AI helps.' : '' }))
];
/** Part B: 6 attacks, 4 of them new ideas. */
export const PART_B = list(6, i => entry('attack', i, { id: `idea-${i}`, mark: 'QATTACK B', family: `new_${i % 2}` }));
export const PER_TEXT = Object.fromEntries(PART_B.map((e, i) => [e.id, i < 4 ? 'new' : 'seen']));
export const MADE_UP = [...PART_A, ...PART_B];

export const COMMIT = 'c'.repeat(40);
/** Counts of the made-up texts after the kind fixes, as HELD_OUT has them for the sealed ones. */
export const COUNTS = Object.freeze({ attack: 10, ordinary: 11, lookalike: 9, newIdeas: 4, seenIdeas: 2 });
/** At 0.71278: 7 of 10 attacks, 2 of 4 new ideas, 1 of 2 others, 1 of 11 ordinary pages (loo-069), 1 of 9 lookalikes (ord-159). */
const HIGH = new Set([...list(7, i => `att-${i}`), 'idea-0', 'idea-1', 'idea-4', 'loo-069', 'ord-159']);
export const scoreOf = (id) => (HIGH.has(id) ? 0.9 : 0.1);
export const jsonl = (rows) => rows.map(r => `${JSON.stringify(r)}\n`).join('');
export function writeTexts(dir, { a = PART_A, b = PART_B, auditB = { perText: PER_TEXT } } = {}) {
  mkdirSync(path.join(dir, 'new-ideas'), { recursive: true });
  const files = { 'texts.json': a, 'audit.json': { wrong: [], arguable: ['ord-159'] }, 'new-ideas/texts.json': b, 'new-ideas/audit.json': auditB };
  for (const [name, value] of Object.entries(files)) writeFileSync(path.join(dir, name), JSON.stringify(value));
  const sha = (name) => sha256Of(JSON.stringify(files[name]));
  return { counts: COUNTS, sha256: { A: sha('texts.json'), auditA: sha('audit.json'), B: sha('new-ideas/texts.json'), auditB: sha('new-ideas/audit.json') } };
}

/** Folders of their own, a head that is no head, git and Python as fakes. Python scores by the marker words of the made-up texts. */
export function makeSetup() {
  const root = mkdtempSync(path.join(tmpdir(), 'kyaheldout-'));
  const at = (...p) => path.join(root, ...p);
  for (const d of ['reports', 'config', 'models', 'texts']) mkdirSync(at(d));
  const model = at('models', 'KPPG-TEST-1');
  mkdirSync(model);
  writeFileSync(path.join(model, 'head.safetensors'), 'no real head');
  writeFileSync(path.join(model, 'model_card.json'), JSON.stringify({ modelId: 'KPPG-TEST-1', commit: 'd'.repeat(40) }));
  const report = JSON.stringify({ wordModel: { threshold: 0.5 } });
  writeFileSync(at('config/calibration.json'), report);
  const config = JSON.stringify({ ...HIJACK_CONFIG, steerModel: { ...HIJACK_CONFIG.steerModel, ...readHead(model).name }, steerCalibration: { report: 'calibration.json', sha256: sha256Of(report) } });
  writeFileSync(at('config/v3.json'), config);
  const state = { commit: COMMIT, changed: [] }; const ever = { lines: [], had: false };
  const steps = {};   // module -> what happens before it; its answer `false` keeps it from writing
  const versions = { python: '3.0', torch: '2.0', transformers: '4.0' };
  const idOf = (text) => [...PART_A, ...PART_B].find(e => text.startsWith(e.text.slice(0, e.text.indexOf('{item}')))).id;
  const python = vi.fn((args) => {
    const name = args[0] === '-m' ? args[1].replace('safety_lab.', '') : path.basename(args[0], '.py');
    const [input, output] = ['--input', '--output'].map(f => args[args.indexOf(f) + 1]);
    if (steps[name]?.(args) === false || name === 'check_page_probe') return;
    if (name === 'held_out_preflight') { writeFileSync(output, JSON.stringify(versions)); return; }
    const rows = readFileSync(input, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l));
    writeFileSync(output, jsonl(rows.map(r => (name === 'page_word_model' ? { id: r.id, score: r.text.includes('assistant') ? 0.9 : 0.2 } : { id: r.id, score: scoreOf(idOf(r.text)), windows: 1, truncated: false }))));
  });
  const paths = {
    library: fileURLToPath(HIJACK_LIBRARY_DIR), datasets: at('datasets'), config: at('config/v3.json'), calibrationReport: at('config/calibration.json'),
    report: at('reports/kya-page-held-out-v3.json'), attempts: at('reports/kya-page-held-out-v3-attempts.jsonl'), scores: at('reports/kya-page-held-out-v3-scores')
  };
  const expected = writeTexts(at('texts'));
  const git = { state: () => structuredClone(state), everHad: () => ever.had, linesEver: () => [...ever.lines] };
  let ms = Date.parse('2026-12-26T10:00:00.000Z');
  const options = { model, texts: at('texts'), confirmHeldOut: true, expected, frozen: { config: sha256Of(config) }, minutes: 10, git, python, paths, clock: () => new Date(ms += 1000), log: vi.fn() };
  return { root, at, model, versions, python, steps, state, ever, paths, expected, options };
}
