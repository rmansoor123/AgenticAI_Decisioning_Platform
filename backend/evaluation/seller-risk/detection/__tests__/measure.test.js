// seller plan S3 Task 2: freezing the points and the one held-out run. The held-out seeds are never run here, not even to be refused: every
// guard is tried with invented seeds and a run that is a stand-in.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { assertPoints } from '../../../../services/seller-risk/detection/priority.js';
import { main } from '../cli.js';
import { ATTEMPTS_FILE, CODE_FILES, COMPARISONS, DEVELOPMENT_REPORT, DEVELOPMENT_SEEDS, HELD_OUT_REPORT, POINTS_FILE, assertTrialSeeds, codeHashes, runDevelopment, runHeldOut, runTrial, targetsOf } from '../measure.js';
import { linkSellersOf, sellersOf } from '../population.js';
import { LATER, unlisted } from '../later-changes.js';

const dir = mkdtempSync(path.join(tmpdir(), 'seller-priority-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SEEDS = [21, 22, 23];
const git = (...states) => { let i = 0; return { state: () => states[Math.min(i++, states.length - 1)] }; };
const clean = { commit: 'a'.repeat(40), changed: [] };
const dirty = { commit: 'a'.repeat(40), changed: ['x.js'] };
let made = 0;
const files = () => { const d = path.join(dir, String(made++)); return { pointsFile: `${d}-points.json`, developmentReport: `${d}-dev.json`, reportFile: `${d}-held.json`, attemptsFile: `${d}-attempts.jsonl` }; };
const cache = new Map();
const once = (name, f) => async (o) => { const key = `${name}${JSON.stringify(o)}`; if (!cache.has(key)) cache.set(key, await f(o)); return cache.get(key); };
const load = { sellers: once('s', ({ seed }) => sellersOf({ seed, count: 200 })), links: once('l', linkSellersOf) };
const freeze = async () => { const at = files(); const { attemptsFile: _none, ...of } = at; const report = await runDevelopment({ ...of, seeds: SEEDS, load }); return { at, report }; };

describe('development', () => {
  let at, report;
  beforeAll(async () => { ({ at, report } = await freeze()); });
  it('writes the points with the hashes of the code, and a report beside them; the same again', async () => {
    const text = readFileSync(at.pointsFile, 'utf8'), frozen = JSON.parse(text);
    expect(() => assertPoints(frozen)).not.toThrow();
    expect(frozen).toMatchObject({ version: 'seller-priority-v1', seeds: SEEDS, code: codeHashes() });
    expect(JSON.parse(readFileSync(at.developmentReport, 'utf8'))).toEqual(JSON.parse(JSON.stringify(report)));
    await runDevelopment({ ...at, seeds: SEEDS, load });
    expect(readFileSync(at.pointsFile, 'utf8')).toBe(text);
  });
  it('compares seven orders in two settings, and leaves each seed out once', () => {
    for (const setting of ['simulatedProvider', 'noProvider']) expect(Object.keys(report.results[setting])).toEqual(['measured', 'handSet', 'presentScore', 'arrival', 'withoutRegister', 'withoutBlockedLinks', 'withoutBoth']);
    expect(report.points.honestHighLeftOut.ci95[1]).toBeLessThanOrEqual(0.15);
    expect(Object.keys(report.targets)).toEqual(['fraudstersInFirstQuarter', 'honestHigh', 'honestHighByCountry']);
    expect(report.leftOut.seeds.map(s => s.seed)).toEqual(SEEDS);
    expect(report.leftOut.results.firstQuarter.found.of).toBe(report.results.simulatedProvider.measured.firstQuarter.found.of);
  });
  it('the three comparisons set findings to 0 and nothing else', () => {
    expect(COMPARISONS).toEqual({
      withoutRegister: ['business_register_inactive', 'business_not_verified'], withoutBlockedLinks: ['linked_to_blocked', 'near_blocked', 'strong_links_several'],
      withoutBoth: ['business_register_inactive', 'business_not_verified', 'linked_to_blocked', 'near_blocked', 'strong_links_several'],
    });
    const { measured, withoutBlockedLinks, withoutRegister } = report.results.noProvider;
    expect(withoutRegister.firstQuarter).toEqual(measured.firstQuarter);   // nothing of the register is known there
    expect(withoutBlockedLinks.priorities.fraud.high.count).toBe(0);
    expect(JSON.stringify(report.targets)).not.toMatch(/without/);
  });
  it('the limits say what the figures cannot show, with the counts of this report', () => {
    const text = report.limits.join('\n'), { honestHigh } = report.results.simulatedProvider.measured;
    const counts = (r) => `${r.count} of ${r.of}`;
    for (const part of [/country/, /present score/, /average over the ties/, /86 to 88 %/, /present path/]) expect(text).toMatch(part);
    for (const r of [honestHigh.byKind.name_changed, honestHigh.foreignDocument.with, honestHigh.all]) expect(text).toContain(counts(r));
  });
  it('no seller and no value of one in what is written', () => {
    expect(JSON.stringify(report)).not.toMatch(/sellerId|@|SIM-/i);
  });
  it('refused once the held-out sellers were measured', async () => {
    writeFileSync(at.reportFile, '{}');
    await expect(runDevelopment({ ...at, seeds: SEEDS, load })).rejects.toThrow('held_out_already_measured');
  });
});

describe('held out', () => {
  const NEVER = () => { throw new Error('was run'); };
  const refused = (at, over, code) => expect(runHeldOut({ ...at, seeds: [24], git: git(clean), sellers: NEVER, ...over })).rejects.toThrow(code);
  it('runs once, with the frozen points, and writes the report', async () => {
    const { at } = await freeze();
    const before = readFileSync(at.pointsFile, 'utf8');
    const report = await runHeldOut({ ...at, seeds: [24], git: git(clean), sellers: load.sellers });
    expect(report).toMatchObject({ kind: 'held_out', seeds: [24], commit: clean.commit });
    expect(report.leftOut).toBeUndefined();
    expect(readFileSync(at.pointsFile, 'utf8')).toBe(before);
    expect([at.reportFile, at.attemptsFile].map(f => existsSync(f))).toEqual([true, false]);
    await refused(at, {}, 'held_out_already_measured');
  });
  it('refuses a dirty tree, and a tree that changed during the run', async () => {
    const { at } = await freeze();
    await refused(at, { git: git(dirty) }, 'working_tree_dirty');
    await refused(at, { git: git(clean, dirty), sellers: load.sellers }, 'tree_changed_during_run');
    await refused(at, { git: git(clean, { ...clean, commit: 'b'.repeat(40) }), sellers: load.sellers }, 'tree_changed_during_run');
    expect(existsSync(at.reportFile)).toBe(false);
  });
  it('a run that fails leaves a trace without a figure, and no report; one that is refused before it starts leaves none', async () => {
    const { at } = await freeze();
    await refused(at, { git: git(dirty) }, 'working_tree_dirty');
    expect(existsSync(at.attemptsFile)).toBe(false);
    await expect(runHeldOut({ ...at, seeds: [24], git: git(clean), sellers: () => { throw Object.assign(new Error('SECRET of Ann'), { code: 'a b SECRET' }); } })).rejects.toThrow('SECRET');
    await expect(runHeldOut({ ...at, seeds: [24], git: git(clean, dirty), sellers: load.sellers })).rejects.toThrow('tree_changed_during_run');
    const lines = readFileSync(at.attemptsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines.map(l => Object.keys(l))).toEqual([['at', 'commit', 'code'], ['at', 'commit', 'code']]);
    expect(lines.map(l => [l.commit, l.code])).toEqual([[clean.commit, 'failed'], [clean.commit, 'tree_changed_during_run']]);
    expect(Number.isNaN(Date.parse(lines[0].at))).toBe(false);
    expect(existsSync(at.reportFile)).toBe(false);
  });
  it('refuses changed code, changed points or limits, and missing files', async () => {
    const { at } = await freeze();
    await refused(at, { code: { ...codeHashes(), [CODE_FILES[0]]: 'other' } }, 'frozen_code_changed');
    const frozen = JSON.parse(readFileSync(at.pointsFile, 'utf8'));
    writeFileSync(at.pointsFile, JSON.stringify({ ...frozen, limits: { ...frozen.limits, high: frozen.limits.high + 1 } }));
    await refused(at, {}, 'frozen_points_changed');
    rmSync(at.pointsFile);
    await refused(at, {}, 'points_not_frozen');
  });
  it('the files are where they belong, and the frozen ones belong to this code', () => {
    expect([POINTS_FILE, DEVELOPMENT_REPORT, HELD_OUT_REPORT].map(f => f.split('/backend/')[1])).toEqual(['services/seller-risk/detection/points-v1.json',
      'evaluation/seller-risk/detection/reports/seller-priority-development-5401-5406.json', 'evaluation/seller-risk/detection/reports/seller-priority-heldout-5201-5206.json']);
    expect(path.dirname(ATTEMPTS_FILE)).toBe(path.dirname(HELD_OUT_REPORT));
    expect(DEVELOPMENT_SEEDS).toEqual([5401, 5402, 5403, 5404, 5405, 5406]);
  });
});

describe('the frozen code', () => {
  it('is every file that the measurement imports, but for three named edges and four listed later imports', () => {
    const backend = fileURLToPath(new URL('../../../../', import.meta.url));
    // the present path is a comparison only; of the kya helpers one import is used (rateOf); the database is never asked
    const leaves = ['evaluation/seller-risk/present.js', 'evaluation/kya/verification-eval.js'];
    const found = new Set();
    const follow = (file) => {
      const name = path.relative(backend, file);
      if (found.has(name) || name.startsWith('shared/common/')) return;
      found.add(name);
      if (leaves.includes(name)) return;
      for (const [, to] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b[^;]*?from '(\.[^']+)';/gms)) follow(path.resolve(path.dirname(file), to));
    };
    follow(path.join(backend, 'evaluation/seller-risk/detection/measure.js'));
    expect(found.size).toBeGreaterThan(25);
    const later = LATER.imports.map(i => i.file);
    expect(later).toEqual(['outside', 'binding', 'token-box', 'http'].map(f => `services/seller-risk/verification/${f}.js`));
    expect([...CODE_FILES, ...later].sort()).toEqual([...found, 'services/kya/simulator/score.js'].sort());
    expect(unlisted(codeHashes(), JSON.parse(readFileSync(POINTS_FILE, 'utf8')).code)).toEqual([]);
  });
});

describe('trial', () => {
  it('seeds under 100 only, and writes nothing', async () => {
    for (const seeds of [[], [100], [1, 1], [0], [1.5], ['1'], null]) expect(() => assertTrialSeeds(seeds)).toThrow('seed_refused');
    const report = await runTrial({ seeds: SEEDS, load });
    expect(report.kind).toBe('trial');
    await expect(runTrial({ seeds: [21, 22], load })).rejects.toThrow('too_few_seeds');
  });
});

describe('targets', () => {
  const rate = (count, of) => ({ count, of, rate: count / of, ci95: [0, 1] });
  const country = (aboveAverage, isMeasured = true) => ({ aboveAverage, isMeasured, honest: 50, high: rate(1, 50) });
  const of = (found, high, countries) => targetsOf({ firstQuarter: { found }, honestHigh: { all: high }, countries });
  it('met at the limit, missed beyond it, by the exact share', () => {
    const verdicts = (t) => Object.values(t).map(x => x.verdict);
    expect(verdicts(of(rate(60, 100), rate(15, 100), { US: country(0.1) }))).toEqual(['met', 'met', 'met']);
    expect(verdicts(of(rate(59999, 100000), rate(15001, 100000), { US: country(0), NG: country(0.1001) }))).toEqual(['missed', 'missed', 'missed']);
    expect(of(rate(1, 2), rate(0, 2), { US: country(0.02), NG: country(0.5, false) }).honestHighByCountry).toMatchObject({ verdict: 'met', highest: { country: 'US', aboveAverage: 0.02 }, notMeasured: ['NG'] });
    expect(of(rate(1, 2), rate(0, 2), { NG: country(0.5, false) }).honestHighByCountry.verdict).toBe('not_measured');
  });
});

describe('the command', () => {
  const run = async (argv, over = {}) => { const out = vi.fn(), err = vi.fn(); const code = await main(argv, { out, err, development: vi.fn(), heldOut: vi.fn(), trial: vi.fn(), ...over }); return { code, out: out.mock.calls.join('\n'), err: err.mock.calls.join('\n') }; };
  it('one of three ways, and never two', async () => {
    const heldOut = vi.fn();
    for (const argv of [[], ['--development', '--held-out'], ['--held-out', '--seeds', '1'], ['--seeds', 'x'], ['--what']]) expect((await run(argv, { heldOut })).code).toBe(1);
    expect(heldOut).not.toHaveBeenCalled();
  });
  it('prints the figures, or only a code', async () => {
    const report = await runTrial({ seeds: SEEDS, load });
    const good = await run(['--seeds', '21,22,23'], { trial: async () => report });
    expect(good.code).toBe(0);
    expect(good.out).toMatch(/first quarter/);
    expect(good.out).toMatch(/present score \(no provider\)/);
    const { count, of } = report.results.noProvider.measured.firstQuarter.found, average = report.results.noProvider.measured.firstQuarter.tieAtTheBorder.rateOnAverage;
    const line = good.out.split('without a provider (today)')[1].split('\n').find(l => l.includes('measured points'));
    expect(line.indexOf(`${(average * 100).toFixed(1)}%`)).toBeGreaterThan(0);
    expect(line.indexOf(`${(average * 100).toFixed(1)}%`)).toBeLessThan(line.indexOf(`(${count}/${of}`));
    expect(await run(['--held-out'], { heldOut: async () => { throw Object.assign(new Error('x'), { code: 'working_tree_dirty' }); } })).toEqual({ code: 1, out: '', err: 'failed: working_tree_dirty' });
  });
});
