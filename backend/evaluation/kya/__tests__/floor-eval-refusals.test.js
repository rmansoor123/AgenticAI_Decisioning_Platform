// plan K1 Task 12 (R11, N25): what the floor evaluation refuses, before any plan or replay. Planning and replaying throw in
// this file: these tests name the floor and the reserved seeds, and those must never run here.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { writeFileSync, readFileSync, mkdtempSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const touched = vi.hoisted(() => []);
vi.mock('../../../services/kya/simulator/plan.js', async (original) => ({ ...await original(), planRun: ({ seed }) => { touched.push(seed); throw Object.assign(new Error('planned'), { code: 'planned' }); } }));
vi.mock('../replay.js', () => ({ replayKyaPlan: async () => { throw new Error('replayed'); } }));
const { runFloorEvaluation, writeReportOnce, FLOOR_REPORT } = await import('../floor-eval.js');
const { main } = await import('../floor-eval-cli.js');
const { KYA_FLOOR_SEEDS, KYA_KEPT_SEEDS, KYA_K2_SEEDS, KYA_CALIBRATION_SEEDS, KYA_HELD_OUT_K2_SEEDS, assertK1Seed, assertK2EvalSeeds, isReservedForLaterPhases } = await import('../seeds.js');
const { FLOOR_SEEDS, KEPT_SEEDS, isReservedSeed } = await import('../../../services/kya/simulator/seed-rules.js');

const FLOOR = [...KYA_FLOOR_SEEDS];
const newFile = () => path.join(mkdtempSync(path.join(tmpdir(), 'kyafloor-')), 'r.json');
const cli = async (argv, evaluate) => { const out = []; const err = []; const code = await main(argv, { out: (m) => out.push(m), err: (m) => err.push(m), evaluate }); return { code, out: out.join('\n'), err: err.join('\n') }; };
beforeEach(() => { touched.length = 0; });

describe('KYA floor evaluation, refusals', () => {
  it('write-once rules: only the floor seeds write, at 20 minutes, and an existing report refuses before any work', async () => {
    const reportFile = newFile();
    await expect(runFloorEvaluation({ seeds: [9311], write: true, reportFile })).rejects.toMatchObject({ code: 'write_requires_floor_seeds' });
    await expect(runFloorEvaluation({ seeds: FLOOR, write: true, minutes: 10, reportFile })).rejects.toMatchObject({ code: 'write_requires_20_minutes' });
    writeFileSync(reportFile, '{}');
    await expect(runFloorEvaluation({ seeds: FLOOR, write: true, reportFile })).rejects.toMatchObject({ code: 'floor_report_exists' });
    expect(readFileSync(reportFile, 'utf8')).toBe('{}');
    expect(touched).toEqual([]);
  });
  it('a report is created once and never replaced; an incomplete run leaves none', async () => {
    const f = newFile();
    writeReportOnce(f, { a: 1 });
    expect(() => writeReportOnce(f, { a: 2 })).toThrow(expect.objectContaining({ code: 'floor_report_exists' }));
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ a: 1 });
    const g = newFile();
    await expect(runFloorEvaluation({ seeds: FLOOR, write: true, reportFile: g })).rejects.toMatchObject({ code: 'planned' });   // only the mocked planner stops it
    expect(readdirSync(path.dirname(g))).toEqual([]);
  });
  it('the floor seeds cannot be looked at without the write, in any subset; no seeds and repeated seeds are refused', async () => {
    for (const seeds of [FLOOR, [3011], [9311, 3016]]) await expect(runFloorEvaluation({ seeds, write: false })).rejects.toMatchObject({ code: 'floor_seeds_run_once' });
    for (const seeds of [[], [9311, 9311], '9311', null]) await expect(runFloorEvaluation({ seeds, write: false })).rejects.toMatchObject({ code: 'seeds_invalid' });
    expect(touched).toEqual([]);
  });
  it('K2-K4 seeds are refused by every K1 tool (one rule, pinned across evaluation and the CLI)', async () => {
    for (const s of [3101, 3106, 3201, 3206, 3301, 3406, 3999]) { expect(isReservedForLaterPhases(s)).toBe(true); expect(isReservedSeed(s)).toBe(true); expect(() => assertK1Seed(s)).toThrow(/seed_reserved_for_k2_k4/); }
    for (const s of [3011, 3030, 3031, 3047, 9311]) { expect(isReservedForLaterPhases(s)).toBe(false); expect(isReservedSeed(s)).toBe(false); }
    for (let s = 0; s <= 9999; s++) if (isReservedSeed(s) !== isReservedForLaterPhases(s)) throw new Error(`the two rules differ at ${s}`);
    expect(FLOOR_SEEDS).toEqual(KYA_FLOOR_SEEDS);
    expect(KEPT_SEEDS).toEqual([...Object.values(KYA_KEPT_SEEDS), KYA_K2_SEEDS.live, 3060, 3070]);   // 3060, 3070: the live runs of K3 and K4
    await expect(runFloorEvaluation({ seeds: [3201], write: false })).rejects.toMatchObject({ code: 'seed_reserved_for_k2_k4' });
    await expect(runFloorEvaluation({ seeds: [9311, 3101], write: false })).rejects.toMatchObject({ code: 'seed_reserved_for_k2_k4' });
    expect(touched).toEqual([]);
  });
  it('K2 evaluation: calibration and held-out seeds only as their whole set and under their own name; smoke takes none of the named ones', () => {
    const [calibration, heldOut] = [[...KYA_CALIBRATION_SEEDS], [...KYA_HELD_OUT_K2_SEEDS]];
    expect(assertK2EvalSeeds(calibration, 'calibration')).toEqual(calibration);
    expect(assertK2EvalSeeds([...heldOut].reverse(), 'held_out')).toHaveLength(6);
    expect(assertK2EvalSeeds([9311, 9312], 'smoke')).toEqual([9311, 9312]);
    for (const [seeds, purpose, code] of [
      [calibration, 'held_out', 'seeds_not_the_held_out_set'], [heldOut, 'calibration', 'seeds_not_the_calibration_set'], [calibration.slice(1), 'calibration', 'seeds_not_the_calibration_set'],
      [[...heldOut, 9311], 'held_out', 'seeds_not_the_held_out_set'], [[9311, calibration[0]], 'smoke', 'seed_reserved'], [[heldOut[0]], 'smoke', 'seed_reserved'], [[KYA_K2_SEEDS.live], 'smoke', 'seed_reserved'],
      [[KYA_FLOOR_SEEDS[0]], 'smoke', 'seed_reserved'], [[], 'smoke', 'seeds_invalid'], [[9311, 9311], 'smoke', 'seeds_invalid'], ['9311', 'smoke', 'seeds_invalid'], [[9311], 'constructor', 'purpose_unknown'], [[9311], undefined, 'purpose_unknown']
    ]) expect(() => assertK2EvalSeeds(seeds, purpose), code).toThrow(expect.objectContaining({ code }));
    for (const s of Object.values(KYA_K2_SEEDS)) expect(assertK1Seed(s)).toBe(s);
    expect(touched).toEqual([]);
  });
  it('the report does not exist yet (the controller writes it once, in 14b) or is the complete one', () => {
    if (existsSync(FLOOR_REPORT)) expect(JSON.parse(readFileSync(FLOOR_REPORT, 'utf8'))).toMatchObject({ version: 'kya-floor-v1', seeds: FLOOR, minutes: 20 });
  });
});

describe('kya:evaluate-floor CLI', () => {
  const report = (over = {}) => ({ version: 'kya-floor-v1', seeds: [9311], floorHeld: true, allExpected: true, total: { benignVerifiedRate: 1 }, verifyMs: {}, ...over });
  it('an empty or malformed --seeds never means the floor seeds', async () => {
    const asked = [];
    for (const seeds of ['', ',', '9311,', ' 9311', '9311 ', 'x', '1e3', '-1', '93111']) {
      const r = await cli(['--seeds', seeds], async (o) => { asked.push(o); return report(); });
      expect([seeds, r.code, r.err]).toEqual([seeds, 1, 'failed: seeds_invalid']);
    }
    for (const minutes of ['', 'x', '1.5']) expect((await cli(['--seeds', '9311', '--minutes', minutes], async (o) => { asked.push(o); return report(); })).err).toBe('failed: minutes_invalid');
    expect(asked).toEqual([]);
    await cli(['--seeds', '9311,9312', '--minutes', '10'], async (o) => { asked.push(o); return report(); });
    expect(asked).toEqual([{ seeds: [9311, 9312], write: false, minutes: 10 }]);
  });
  it('exit codes: 0 only when the floor held, every reason was met and every benign request verified', async () => {
    const code = async (over) => (await cli(['--seeds', '9311'], async () => report(over))).code;
    expect(await code({})).toBe(0);
    for (const over of [{ floorHeld: false }, { allExpected: false }, { total: { benignVerifiedRate: 0.9999 } }, { total: { benignVerifiedRate: null } }]) expect(await code(over)).toBe(2);
    const r = await cli(['--seeds', '9311'], async () => { throw Object.assign(new Error('floor_eval_incomplete: seed 9311: S-000001:missing'), { code: 'floor_eval_incomplete' }); });
    expect([r.code, r.err]).toEqual([1, 'floor_eval_incomplete: seed 9311: S-000001:missing']);
    expect((await cli(['--bogus'])).code).toBe(1);
    expect((await cli(['--help'])).code).toBe(0);
    expect(touched).toEqual([]);
  });
});
