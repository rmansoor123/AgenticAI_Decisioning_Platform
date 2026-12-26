// buyer risk B3a: the held-out seeds are run once. No held-out world is made here: the worlds are given to it.
import { it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { ATTEMPTS_FILE, HELD_OUT_REPORT, assertNotMeasured, measureHeldOutOnce } from '../held-out.js';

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
const run = (more = {}) => measureHeldOutOnce({ measure: (world) => ({ seeds: [6201, 6202].map(s => world(s).seed) }), git, worldOf, ...files, ...more });

it('writes the report once; the second run is refused before a world is made', async () => {
  const report = await run();
  expect(report).toMatchObject({ kind: 'held_out', simulator: 'buyer-simulator-v2', commit: COMMIT, seeds: [6201, 6202, 6203, 6204, 6205, 6206], results: { seeds: [6201, 6202] } });
  expect(JSON.parse(readFileSync(files.reportFile, 'utf8'))).toEqual(report);
  made = [];
  await expect(run()).rejects.toMatchObject({ code: 'held_out_already_measured' });
  expect(made).toEqual([]);
  expect(() => assertNotMeasured(files.reportFile)).toThrow('held_out_already_measured');
});
it('is refused before a world is made when the tree is not clean or the rules are not frozen', async () => {
  state.changed = ['x'];
  await expect(run()).rejects.toMatchObject({ code: 'working_tree_dirty' });
  state.changed = [];
  await expect(run({ check: () => { throw Object.assign(new Error('points_not_frozen'), { code: 'points_not_frozen' }); } })).rejects.toMatchObject({ code: 'points_not_frozen' });
  expect([made, existsSync(files.reportFile), existsSync(files.attemptsFile)]).toEqual([[], false, false]);
});
it('a run that fails leaves a line with its code and no figure, and no report', async () => {
  await expect(run({ measure: (world) => { world(6201); throw new Error('secret 0.93'); } })).rejects.toThrow('secret');
  const [line] = readFileSync(files.attemptsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  expect(line).toEqual({ at: expect.any(String), commit: COMMIT, code: 'failed' });
  expect(existsSync(files.reportFile)).toBe(false);
});
it('a tree that changed during the run gives no report', async () => {
  await expect(run({ measure: () => { state = { commit: 'b'.repeat(40), changed: [] }; return {}; } })).rejects.toMatchObject({ code: 'tree_changed_during_run' });
  expect(existsSync(files.reportFile)).toBe(false);
});
it('gives out held-out worlds only, and none was measured yet', async () => {
  await expect(run({ measure: (world) => world(6401) })).rejects.toMatchObject({ code: 'seed_is_for_development' });
  expect([existsSync(HELD_OUT_REPORT), existsSync(ATTEMPTS_FILE)]).toEqual([false, false]);
});
