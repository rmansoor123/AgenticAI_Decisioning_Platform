// Plan P2 ruling 18 + amendments A3 / A24: thresholds are selected on the calibration seeds only, by the declared objective,
// and kept at the prior when the observed-only objective (simulated 3-D Secure benefit excluded) would rank a different
// candidate first. The held-out report is write-once and is never produced by this suite against the real seeds (A3).
import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  loadPreventionConfig, candidateConfigs, objectiveOf, observedObjectiveOf, feasible, choose, decideSelection, runSelection, selectionReportPath
} from '../prevention-select.js';
import { assertHeldOutUnspent, heldOutReportPath, main } from '../prevention-eval-cli.js';
import { PREVENTION_DISCLOSURES } from '../prevention-eval.js';
import { PAY_PREVENTION_SELECTION_SEEDS, PAY_PREVENTION_HELD_OUT_SEEDS } from '../seeds.js';
import { ACTIONS_V1 } from '../../../services/payments/__tests__/helpers/actions-v1.js';
import { validateActionsConfig } from '../../../agents/core/payment-risk/actions.js';
import { FEATURE_IDS } from '../../../agents/core/payment-risk/features.js';

const M = (over = {}) => ({ benign: { n: 1000, challenges: 100, challengesPer1000: 100, challengeFailures: 2, challengeFailureUsd: 40, falseDeclines: 1, falseDeclinesPer1000: 1, falseDeclineUsd: 25, reviews: 10, ...(over.benign || {}) }, fraud: { blockedUsd: 5000, blockedObservedUsd: 800, blockedSimulatedUsd: 4200, ...(over.fraud || {}) } });
const PRIOR = { threeDsMinAmount: 0, binHoldRawGte: 10 };
const PC = loadPreventionConfig('pay-prevention-v1');
const tmpDir = () => mkdtempSync(path.join(tmpdir(), 'paysel-'));
const sink = () => { const o = { text: '', err: '' }; o.out = (t) => { o.text += `${t}\n`; }; o.errf = (t) => { o.err += `${t}\n`; }; return o; };

/** A stubbed runPosture: metrics per candidate version from `table` (keyed "a-b"), recording every seed set it was given. */
function stubRun(table, calls = []) {
  return async ({ seeds, posture, config }) => {
    calls.push({ seeds: [...seeds], posture, version: config.version });
    const m = config.version.match(/^pay-actions-cand-(.+)-(\d+)$/);
    const key = m ? `${m[1]}-${m[2]}` : config.version;
    return { metrics: table[key] ?? M(), perSeed: [], skipped: [] };
  };
}

describe('prevention selection (ruling 18)', () => {
  it('the declared config loads; the grid has 9 valid candidates including the v1 prior', () => {
    const c = loadPreventionConfig('pay-prevention-v1');
    const cands = candidateConfigs(ACTIONS_V1, c.grid);
    expect(cands).toHaveLength(9);
    for (const k of cands) expect(() => validateActionsConfig(structuredClone(k.config), { featureIds: FEATURE_IDS })).not.toThrow();
    expect(cands.filter(k => k.params.threeDsMinAmount === 0 && k.params.binHoldRawGte === 10)).toHaveLength(1);
    const prior = cands.find(k => k.params.threeDsMinAmount === 0 && k.params.binHoldRawGte === 10);
    expect(prior.config.rules).toEqual(ACTIONS_V1.rules);
    expect(() => loadPreventionConfig('../x')).toThrow(/pay-prevention-vN/);
  });
  it('objective = blocked - false-decline USD - challenge-failure USD - $2 x challenges - $5 x reviews; constraints', () => {
    const obj = { challengeCostUsd: 2, reviewCostUsd: 5 };
    expect(objectiveOf(M(), obj)).toBe(5000 - 25 - 40 - 200 - 50);
    expect(feasible(M(), { challengesPer1000LegitMax: 150, falseDeclinesPer1000LegitMax: 5 })).toEqual({ ok: true, failed: [] });
    expect(feasible(M({ benign: { challengesPer1000: 151, falseDeclinesPer1000: 6 } }), { challengesPer1000LegitMax: 150, falseDeclinesPer1000LegitMax: 5 }).failed).toEqual(['challengesPer1000LegitMax', 'falseDeclinesPer1000LegitMax']);
  });
  it('A24 observed-only objective: the same costs, benefit = observed blocks only (simulated 3-D Secure blocks excluded)', () => {
    const obj = { challengeCostUsd: 2, reviewCostUsd: 5 };
    expect(observedObjectiveOf(M(), obj)).toBe(800 - 25 - 40 - 200 - 50);
    expect(objectiveOf(M(), obj) - observedObjectiveOf(M(), obj)).toBe(4200);
    expect(() => observedObjectiveOf({ benign: M().benign, fraud: { blockedUsd: 1 } }, obj)).toThrow(/blockedObservedUsd/);
  });
  it('choose: best feasible; ties go to the prior; none feasible keeps the prior', () => {
    const r = (a, b, objective, ok = true) => ({ params: { threeDsMinAmount: a, binHoldRawGte: b }, objective, feasible: { ok } });
    expect(choose([r(0, 10, 100), r(25, 10, 150), r(100, 20, 999, false)], PRIOR).params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 10 });
    expect(choose([r(0, 10, 100), r(25, 10, 100.005)], PRIOR).params).toEqual(PRIOR);
    expect(choose([r(0, 10, 1, false), r(25, 10, 2, false)], PRIOR)).toMatchObject({ params: PRIOR, noneFeasible: true });
  });
  it('the held-out report is write-once', () => {
    const p = path.join(tmpDir(), 'x.json');
    expect(() => assertHeldOutUnspent(p)).not.toThrow();
    writeFileSync(p, '{}');
    expect(() => assertHeldOutUnspent(p)).toThrow(/held-out seeds 1501-1506 were already evaluated/);
  });
  it('the selection code path never names the held-out seeds', () => {
    const src = readFileSync(new URL('../prevention-select.js', import.meta.url), 'utf8');
    expect(src.length).toBeGreaterThan(500);
    expect(src).not.toMatch(/PAY_PREVENTION_HELD_OUT_SEEDS|15\d\d/);
  });
});

describe('A24: both rankings decide; disagreement keeps the prior', () => {
  const r = (a, b, objective, observedObjective, ok = true) => ({ params: { threeDsMinAmount: a, binHoldRawGte: b }, objective, observedObjective, feasible: { ok, failed: ok ? [] : ['x'] } });
  it('agreement: the plan objective\'s choice is adopted', () => {
    const d = decideSelection([r(0, 10, 100, 10), r(25, 20, 300, 50), r(100, 20, 200, 20)], PRIOR);
    expect(d.plan.params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(d.observedOnly.params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(d.chosen.params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(d.rankingsAgree).toBe(true);
    expect(d.keptPriorReason).toBe(null);
  });
  it('disagreement: the prior is kept even though the plan objective prefers another candidate', () => {
    const d = decideSelection([r(0, 10, 100, 60), r(25, 20, 300, 50), r(100, 20, 200, 20)], PRIOR);
    expect(d.plan.params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(d.observedOnly.params).toEqual(PRIOR);
    expect(d.chosen.params).toEqual(PRIOR);
    expect(d.rankingsAgree).toBe(false);
    expect(d.keptPriorReason).toBe('observed_only_ranking_disagrees');
  });
  it('the rankings list feasible candidates best first by each objective', () => {
    const d = decideSelection([r(0, 10, 100, 60), r(25, 20, 300, 50), r(100, 10, 999, 999, false)], PRIOR);
    expect(d.rankings.plan.map(x => x.objective)).toEqual([300, 100]);
    expect(d.rankings.observedOnly.map(x => x.observedObjective)).toEqual([60, 50]);
  });
  it('none feasible: the prior stays and says so', () => {
    const d = decideSelection([r(0, 10, 1, 1, false), r(25, 20, 2, 2, false)], PRIOR);
    expect(d.chosen).toMatchObject({ params: PRIOR, noneFeasible: true });
    expect(d.keptPriorReason).toBe('none_feasible');
  });
});

describe('runSelection with stubbed evaluations (calibration seeds, enforced posture only)', () => {
  const base = { benign: { challengesPer1000: 100, falseDeclinesPer1000: 1 } };
  it('agreement branch: chosen file is pay-actions-v2.json; the report carries both rankings and the disclosures', async () => {
    const calls = [];
    const table = { '25-20': M({ fraud: { blockedUsd: 9000, blockedObservedUsd: 2000 }, ...base }) };
    const report = await runSelection({ pc: PC, base: ACTIONS_V1, runPosture: stubRun(table, calls) });
    expect(calls).toHaveLength(9);
    for (const c of calls) { expect(c.seeds).toEqual([...PAY_PREVENTION_SELECTION_SEEDS]); expect(c.posture).toBe('enforced'); }
    for (const c of calls) for (const s of PAY_PREVENTION_HELD_OUT_SEEDS) expect(c.seeds).not.toContain(s);
    expect(report.chosen).toMatchObject({ params: { threeDsMinAmount: 25, binHoldRawGte: 20 }, file: 'pay-actions-v2.json', noneFeasible: false, rankingsAgree: true, keptPriorReason: null });
    expect(report.rankings.plan[0].params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(report.rankings.observedOnly[0].params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(report.disclosures).toEqual([...PREVENTION_DISCLOSURES]);
    expect(report.candidates).toHaveLength(9);
    for (const c of report.candidates) expect(typeof c.observedObjective).toBe('number');
  });
  it('disagreement branch: the plan objective prefers a simulated-heavy candidate, the observed-only one does not: prior kept', async () => {
    const table = { '25-20': M({ fraud: { blockedUsd: 9000, blockedObservedUsd: 100 }, ...base }) };
    const report = await runSelection({ pc: PC, base: ACTIONS_V1, runPosture: stubRun(table) });
    expect(report.rankings.plan[0].params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(report.rankings.observedOnly[0].params).not.toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
    expect(report.chosen).toMatchObject({ params: PRIOR, file: 'pay-actions-v1.json', rankingsAgree: false, keptPriorReason: 'observed_only_ranking_disagrees' });
    expect(report.chosen.planChoice.params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 20 });
  });
});

describe('CLI --select / --write / --held-out (stubbed evaluations; temp paths; A3: never the real held-out seeds)', () => {
  const winner = { '25-20': M({ fraud: { blockedUsd: 9000, blockedObservedUsd: 2000 } }) };
  const loser = { '25-20': M({ fraud: { blockedUsd: 9000, blockedObservedUsd: 100 } }) };
  const pathsIn = (d) => ({ selection: path.join(d, 'sel.json'), v2: path.join(d, 'pay-actions-v2.json'), heldOut: path.join(d, 'ho.json') });

  it('the real report paths are under reports/prevention', () => {
    expect(selectionReportPath).toMatch(/reports\/prevention\/pay-actions-selection\.json$/);
    expect(heldOutReportPath).toMatch(/reports\/prevention\/pay-prevention-held-out-1501-1506\.json$/);
  });
  it('flag rules: --select and --held-out exclusive; --write needs --select', async () => {
    const o = sink();
    expect(await main(['--select', '--held-out'], { out: o.out, err: o.errf, runPosture: stubRun({}) })).toBe(1);
    expect(o.err).toMatch(/mutually exclusive/);
    expect(await main(['--write'], { out: o.out, err: o.errf, runPosture: stubRun({}) })).toBe(1);
    expect(o.err).toMatch(/--write needs --select/);
  });
  it('--select (dry) writes nothing', async () => {
    const d = tmpDir(); const p = pathsIn(d); const o = sink();
    expect(await main(['--select'], { out: o.out, err: o.errf, runPosture: stubRun(winner), paths: p })).toBe(0);
    expect(JSON.parse(o.text).chosen.file).toBe('pay-actions-v2.json');
    expect(existsSync(p.selection) || existsSync(p.v2)).toBe(false);
  });
  it('--select --write (agreement): writes the report and a valid v2 once; refuses to overwrite', async () => {
    const d = tmpDir(); const p = pathsIn(d); const o = sink();
    expect(await main(['--select', '--write'], { out: o.out, err: o.errf, runPosture: stubRun(winner), paths: p })).toBe(0);
    const rep = JSON.parse(readFileSync(p.selection, 'utf8'));
    expect(rep.chosen.file).toBe('pay-actions-v2.json');
    expect(rep.disclosures).toEqual([...PREVENTION_DISCLOSURES]);
    const v2 = JSON.parse(readFileSync(p.v2, 'utf8'));
    expect(v2.version).toBe('pay-actions-v2');
    expect(() => validateActionsConfig(v2, { featureIds: FEATURE_IDS })).not.toThrow();
    expect(v2.rules.find(x => x.action === 'require_3ds').minAmount).toBe(25);
    expect(v2.rules.find(x => x.action === 'velocity_hold').triggers.find(t => t.kind === 'bin').rawGte).toBe(20);
    const o2 = sink();
    expect(await main(['--select', '--write'], { out: o2.out, err: o2.errf, runPosture: stubRun(winner), paths: p })).toBe(1);
    expect(o2.err).toMatch(/refusing to overwrite the selection report/);
  });
  it('--select --write (disagreement): writes the report only, no v2', async () => {
    const d = tmpDir(); const p = pathsIn(d); const o = sink();
    expect(await main(['--select', '--write'], { out: o.out, err: o.errf, runPosture: stubRun(loser), paths: p })).toBe(0);
    expect(JSON.parse(readFileSync(p.selection, 'utf8')).chosen).toMatchObject({ file: 'pay-actions-v1.json', keptPriorReason: 'observed_only_ranking_disagrees' });
    expect(existsSync(p.v2)).toBe(false);
    expect(o.text).toMatch(/prior kept/);
  });
  it('--held-out: evaluates the active file on the held-out seeds, both postures, once; a second run refuses', async () => {
    const d = tmpDir(); const p = pathsIn(d); const calls = []; const o = sink();
    expect(await main(['--held-out'], { out: o.out, err: o.errf, runPosture: stubRun({}, calls), paths: p })).toBe(0);
    expect(new Set(calls.map(c => c.posture))).toEqual(new Set(['as_configured', 'enforced']));
    for (const c of calls) expect(c.seeds).toEqual([...PAY_PREVENTION_HELD_OUT_SEEDS]);
    const rep = JSON.parse(readFileSync(p.heldOut, 'utf8'));
    expect(rep).toMatchObject({ evaluatedOnce: true, seeds: [...PAY_PREVENTION_HELD_OUT_SEEDS] });
    expect(rep.disclosures).toEqual([...PREVENTION_DISCLOSURES]);
    expect(Object.keys(rep.actions)).toContain('pay-actions-v1');
    expect(calls).toHaveLength(2 * Object.keys(rep.actions).length);
    const o2 = sink(); const calls2 = [];
    expect(await main(['--held-out'], { out: o2.out, err: o2.errf, runPosture: stubRun({}, calls2), paths: p })).toBe(1);
    expect(o2.err).toMatch(/already evaluated/);
    expect(calls2).toHaveLength(0);
  });
});
