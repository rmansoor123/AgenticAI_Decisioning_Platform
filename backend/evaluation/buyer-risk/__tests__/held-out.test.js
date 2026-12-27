// buyer risk B3a: the held-out seeds are run once. No held-out world is made here: the worlds are given to it.
import { it, expect, beforeEach, afterEach } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { ASSUMPTIONS } from '../simulator/plan.js';
import { ATTEMPTS_FILE, HELD_OUT_REPORT, assertNotMeasured, measureHeldOutOnce } from '../held-out.js';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const COMMIT = 'a'.repeat(40);
let dir, files, made, state;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'buyer-held-out-'));
  files = { reportFile: path.join(dir, 'reports', 'r.json'), attemptsFile: path.join(dir, 'reports', 'a.jsonl') };
  made = []; state = { commit: COMMIT, changed: [] };
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const git = { state: () => state };
const worldOf = (seed) => { made.push(seed); return { seed }; };
const run = (more = {}) => measureHeldOutOnce({ measure: (world) => ({ seeds: [6201, 6202].map(s => world(s).seed) }), check: () => {}, git, worldOf, ...files, ...more });
const attempts = () => readFileSync(files.attemptsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const states = () => attempts().map(l => l.state);
const refused = async (code, more) => { made = []; await expect(run(more)).rejects.toMatchObject({ code }); expect(made).toEqual([]); };

it('writes the report once; the second run is refused before a world is made, also when somebody removed the report', async () => {
  const report = await run();
  expect(report).toMatchObject({ kind: 'held_out', simulator: ASSUMPTIONS.version, commit: COMMIT, seeds: [6201, 6202, 6203, 6204, 6205, 6206], results: { seeds: [6201, 6202] } });
  expect(JSON.parse(readFileSync(files.reportFile, 'utf8'))).toEqual(report);
  expect(attempts()).toEqual([{ at: expect.any(String), commit: COMMIT, state: 'started' }, { at: expect.any(String), commit: COMMIT, state: 'finished' }]);
  await refused('held_out_already_measured');
  rmSync(files.reportFile);
  await refused('held_out_already_measured');
  expect(() => assertNotMeasured(files)).toThrow('held_out_already_measured');
});
it('is refused before a world is made when the tree is not clean, and without a check that the points are frozen', async () => {
  state.changed = ['x'];
  await refused('working_tree_dirty');
  state.changed = [];
  await refused('check_missing', { check: undefined });
  await refused('points_not_frozen', { check: () => { throw Object.assign(new Error('points_not_frozen'), { code: 'points_not_frozen' }); } });
  expect([existsSync(files.reportFile), existsSync(files.attemptsFile)]).toEqual([false, false]);
});
it('a run that was killed after its first world blocks the next one until a person clears it', async () => {
  let isRunning;
  const reached = new Promise((resolve) => { isRunning = resolve; });
  run({ measure: (world) => { world(6201); isRunning(); return new Promise(() => {}); } });   // never ends, as after a kill
  await reached;
  expect(states()).toEqual(['started']);
  await refused('attempt_not_cleared');
  expect(() => assertNotMeasured(files)).toThrow('attempt_not_cleared');
  for (const line of ['{"state":"cleared"}', '{"state":"cleared","by":" ","why":"x"}']) { appendFileSync(files.attemptsFile, `${line}\n`); await refused('attempt_not_cleared'); }
  appendFileSync(files.attemptsFile, `${JSON.stringify({ state: 'cleared', by: 'a person', why: 'the machine went off, no figure was seen' })}\n`);
  expect((await run()).kind).toBe('held_out');
});
it('a run that failed leaves its code and no figure, and blocks the next one too: figures may have been printed', async () => {
  await expect(run({ measure: (world) => { world(6201); throw new Error('secret 0.93'); } })).rejects.toThrow('secret');
  expect(attempts()).toEqual([expect.objectContaining({ state: 'started' }), { at: expect.any(String), commit: COMMIT, state: 'failed', code: 'failed' }]);
  expect(existsSync(files.reportFile)).toBe(false);
  await refused('attempt_not_cleared');
});
it('a file of attempts that cannot be read is no permission', async () => {
  await expect(run({ measure: () => { throw new Error('x'); } })).rejects.toThrow();
  appendFileSync(files.attemptsFile, '{"state":"clea');
  await refused('attempts_unreadable');
});
it('two at a time: neither makes a world', async () => {
  // the other one starts between our look at the file and our own line
  await refused('attempt_not_cleared', { check: () => { mkdirSync(path.dirname(files.attemptsFile)); appendFileSync(files.attemptsFile, '{"state":"started"}\n'); } });
});
it('a tree that changed during the run gives no report; its own line of attempts is no change', async () => {
  await expect(run({ measure: () => { state = { commit: 'b'.repeat(40), changed: [] }; return {}; } })).rejects.toMatchObject({ code: 'tree_changed_during_run' });
  expect(existsSync(files.reportFile)).toBe(false);
  rmSync(files.attemptsFile);
  state = { commit: COMMIT, changed: [] };
  await expect(run({ measure: () => { state = { commit: COMMIT, changed: ['backend/x.js'] }; return {}; } })).rejects.toMatchObject({ code: 'tree_changed_during_run' });
  rmSync(files.attemptsFile);
  state = { commit: COMMIT, changed: [] };
  expect((await run({ measure: () => { state = { commit: COMMIT, changed: [path.relative(ROOT, files.attemptsFile)] }; return {}; } })).kind).toBe('held_out');
});
it('gives out held-out worlds only, and keeps report and attempts beside each other', async () => {
  await expect(run({ measure: (world) => world(6401) })).rejects.toMatchObject({ code: 'seed_is_for_development' });
  expect([HELD_OUT_REPORT, ATTEMPTS_FILE].map(f => path.relative(ROOT, f))).toEqual(['backend/evaluation/buyer-risk/reports/buyer-priority-heldout-6201-6206.json', 'backend/evaluation/buyer-risk/reports/buyer-priority-heldout-attempts.jsonl']);
});
