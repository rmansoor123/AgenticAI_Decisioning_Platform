// seller plan S1 Task 5: both paths on a small run (seed 1, 100 sellers) with the real agent and tools, and the refusals.
// Never the development seeds: the baseline is run once, by hand.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import net from 'net';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { DEVELOPMENT_SEEDS, REPORT_FILE, assertSeeds, runBaseline, runBoth, runTrial } from '../baseline.js';
import { main } from '../cli.js';
import { sealMachine } from '../sealed.js';
import { openPresentPath } from '../present.js';
import { honestWithProvider, honestWithoutProvider } from '../honest.js';
import { planSellers } from '../../../services/seller-risk/simulator/plan.js';
import { createSimulatedProvider } from '../../../services/seller-risk/simulator/provider.js';
import { SANCTIONED_NAMES } from '../../../services/seller-risk/simulator/catalog.js';
import { honestDecision } from '../../../services/seller-risk/decision.js';
import { CHECKS } from '../../../services/seller-risk/checks/result.js';
import { rated } from '../../kya/verification-eval.js';

const DATA = path.resolve('backend/data');
const stateOf = (dir) => (existsSync(dir) ? readdirSync(dir).map(f => [f, statSync(path.join(dir, f)).mtimeMs, statSync(path.join(dir, f)).size]) : null);
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'seller-baseline-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

describe('one small run', () => {
  let results, dataBefore;
  const globalsBefore = [globalThis.fetch, globalThis.setTimeout, Math.random, net.Socket.prototype.connect, console.log, process.env.API_MODE];
  beforeAll(async () => {
    dataBefore = stateOf(DATA);
    results = await runBoth({ seeds: [1], count: 100, repetitions: 2 });
  });
  const settings = () => [...Object.values(results.present).flatMap(Object.values), ...Object.values(results.honest)];

  it('gives every seller exactly one decision in each setting', () => {
    expect(Object.keys(results.present)).toEqual(['chosen', 'full', 'basic']);
    expect(Object.keys(results.honest)).toEqual(['noProvider', 'simulatedProvider_present', 'simulatedProvider_optimistic']);
    expect(settings()).toHaveLength(18);
    for (const by of Object.values(results.present)) expect(Object.keys(by)).toEqual(['nothing', 'kycVerified', 'bankVerified', 'both', 'bothAndIdScan']);
    for (const t of settings()) {
      for (const c of ['fraud', 'honest']) expect(t.usAndOther.us[c].sellers + t.usAndOther.other[c].sellers).toBe(t.byClass[c].sellers);
      const groups = [...Object.values(t.byClass), ...Object.values(t.usAndOther).flatMap(Object.values), ...Object.values(t.byKind)];
      for (const g of groups) expect(g.approved.count + g.toPerson.count + g.rejected.count).toBe(g.sellers);
      expect(t.byClass.fraud.sellers + t.byClass.honest.sellers).toBe(100);
      expect(Object.values(t.honestNotApprovedByCountry).reduce((n, c) => n + c.of, 0)).toBe(t.byClass.honest.sellers);
    }
  });

  it('tried to ask the outside services, and none was reached', () => {
    expect(Object.keys(results.network.byHost).sort()).toEqual(['api.stopforumspam.org', 'ip-api.com', 'nominatim.openstreetmap.org']);
    // questions per seller and repetition: three with all checks, two with the standard ones (no internet address), none with the basic
    const perPlan = { COMPREHENSIVE: 3, STANDARD: 2, BASIC: 0 };
    const asked = Object.values(results.present).flatMap(Object.values).flatMap(t => Object.entries(t.plansChosen)).reduce((n, [plan, sellers]) => n + perPlan[plan] * sellers, 0);
    expect(results.network.requests).toBe(2 * asked);
    expect(results.network.sockets).toBe(0);
  });

  it('the chosen plan is the one the rules pick: all checks without a statement, the standard ones for "verified"', () => {
    const { chosen, full } = results.present;
    expect(chosen.nothing.plansChosen).toEqual({ COMPREHENSIVE: 100 });
    expect(chosen.both.plansChosen).toEqual({ STANDARD: 100 });
    for (const one of ['kycVerified', 'bankVerified']) expect(chosen[one].plansChosen.STANDARD).toBeGreaterThan(80);
    // nothing is open any more, except for sellers from a country on the agent's list
    expect(chosen.bothAndIdScan.plansChosen.BASIC).toBeGreaterThan(80);
    expect(chosen.nothing.byKind).toEqual(full.nothing.byKind);
  });

  it('counts the points that the risk model adds', () => {
    const { nothing, both } = results.present.chosen;
    expect(nothing.riskModelPoints.lowest).toBeGreaterThanOrEqual(10);
    expect(both.riskModelPoints.lowest).toBeGreaterThan(nothing.riskModelPoints.lowest);
  });

  it('shows the bank code rule: it fits US codes only, and a statement replaces it', () => {
    const { nothing, kycVerified, bankVerified } = results.present.chosen;
    for (const t of [nothing, kycVerified]) {
      expect(t.bankLowersRisk.us.rate).toBeGreaterThan(0.8);
      expect(t.bankLowersRisk.other.rate).toBeLessThan(0.1);
    }
    expect([bankVerified.bankLowersRisk.us.rate, bankVerified.bankLowersRisk.other.rate]).toEqual([1, 1]);
    expect(nothing.bankPoints).toEqual({ lowest: -10, highest: 15 });
  });

  it('asks the rules again without the made-up results', () => {
    const { nothing, both } = results.present.chosen;
    expect(nothing.approvals.notApprovedWithoutThem.of).toBeGreaterThan(0);
    expect(nothing.approvals.notApprovedWithoutThem.count).toBe(nothing.approvals.notApprovedWithoutThem.of);
    expect(both.approvals.notApprovedWithoutThem.of).toBeGreaterThan(0);
    expect(both.approvals.notApprovedWithoutThem.count).toBe(0);
  });

  it('the present path used its real tools: made-up results, and every seller finds itself', () => {
    for (const t of Object.values(results.present.full)) {
      expect(t.approvals.restOnInventedOrFormatOnly.count).toBe(t.approvals.byBasis.invented.count);
      expect(t.selfMatch.changed.of).toBe(100);
    }
    expect(results.present.full.nothing.selfMatch.changed.count).toBeGreaterThan(0);
    expect(results.present.full.nothing.approvals.byBasis.claim.count).toBe(0);
    const stated = results.present.full.both.approvals;
    expect(stated.byBasis.claim.count).toBe(stated.byBasis.claim.of);
  });

  it('without a provider the honest decision approves nobody, because identity and bank are not confirmed', () => {
    const t = results.honest.noProvider;
    expect(t.byClass.fraud.approved.count + t.byClass.honest.approved.count).toBe(0);
    expect(t.missing.identity.count).toBe(100);
    expect(t.missing.bank.count).toBeGreaterThan(90);
    const noted = t.duplicatesNoted;
    expect(noted.returning_banned_earlier.count).toBe(0);
    expect(noted.stolen_identity.count + noted.ordinary.count).toBe(0);
  });

  it('is the same again', async () => {
    expect(await runBoth({ seeds: [1], count: 100, repetitions: 2 })).toEqual({ ...results, riskModel: results.riskModel });
  });

  it('leaves the machine as it was and the real data untouched', () => {
    expect([globalThis.fetch, globalThis.setTimeout, Math.random, net.Socket.prototype.connect, console.log, process.env.API_MODE]).toEqual(globalsBefore);
    expect(stateOf(DATA)).toEqual(dataBefore);
  });
});

it('sealMachine refuses requests and sockets, counts them, and keeps nothing that is stored', async () => {
  const machine = sealMachine();
  try {
    await expect(fetch('https://example.com/x')).rejects.toThrow('sealed');
    expect(() => net.connect(80, 'localhost')).toThrow('sealed');
    machine.setSellers([{ data: { sellerId: 'a' } }]);
    await machine.db.insert('sellers', 'seller_id', 'b', { sellerId: 'b' });
    expect(await machine.db.getAll('sellers', 10, 0)).toHaveLength(1);
    expect(await machine.db.getAll('alerts', 10, 0)).toEqual([]);
  } finally { machine.restore(); }
  expect(machine.tried).toEqual({ requests: 1, byHost: { 'example.com': 1 }, sockets: 1 });
});

it('every repetition of every setting and seed has its own random numbers', async () => {
  const seeds = [];
  const seal = () => { const m = sealMachine(); const start = m.startRun; m.startRun = (s) => { seeds.push(s); start(s); }; return m; };
  await runBoth({ seeds: [1, 2], count: 100, repetitions: 3, seal });
  // 5 statements: 3 repetitions of the chosen plan, 2 of each bound
  expect(seeds).toHaveLength(2 * 5 * (3 + 2 + 2));
  expect(new Set(seeds).size).toBe(seeds.length);
});

it('counts a decision that changes in a later repetition only', async () => {
  // in the third repetition the list of sellers stays empty, so nobody finds itself
  let started = 0;
  const seal = () => {
    const m = sealMachine();
    const { startRun, setSellers } = m;
    m.startRun = (s) => { started++; startRun(s); };
    m.setSellers = (rows) => setSellers(started === 3 ? [] : rows);
    return m;
  };
  const { spread } = (await runBoth({ seeds: [1], count: 100, repetitions: 3, seal })).present.chosen.nothing;
  expect(spread.repetitions).toBe(3);
  expect(spread.decisionChanges.count).toBeGreaterThan(0);
  expect(spread.approved.honest.max).toBeGreaterThan(spread.approved.honest.min);
});

describe('the path itself', () => {
  const withPath = async (work) => {
    const machine = sealMachine();
    try { return await work(await openPresentPath({ machine, sanctionedNames: SANCTIONED_NAMES }), machine); } finally { machine.restore(); }
  };
  const sellers = planSellers({ seed: 1, count: 100 }).sellers;

  it('bans the earlier seller of a pair before the next one applies', async () => {
    const [ordinary, next] = sellers.filter(s => s.truth.kind === 'ordinary' && s.sellerData.country === 'US');
    const like = { ...next, sellerData: { ...next.sellerData, businessCategory: ordinary.sellerData.businessCategory } };
    const asPair = (bannedBefore) => ({ ...ordinary, truth: { ...ordinary.truth, kind: 'returning_banned', attributes: { ...ordinary.truth.attributes, bannedBefore } } });
    // share of blocked sellers among those like the second one, which finds itself too
    const blockedBefore = (first) => withPath(async (p) => {
      const [, second] = await p.run([first, like], { plan: 'full', states: 'nothing', randomSeed: 1, details: true });
      return second.evidence.find(e => e.source === 'analyze_historical_patterns').data.fraudRate;
    });
    expect([await blockedBefore(ordinary), await blockedBefore(asPair(true)), await blockedBefore(asPair(false))]).toEqual([0, 0, 0.5]);
  });

  it('refuses to run with a language model', async () => {
    const { getLLMClient } = await import('../../../agents/core/llm-client.js');
    const client = getLLMClient('SELLER_ONBOARDING');
    client.enabled = true;
    try { await expect(withPath(async () => 'ran')).rejects.toThrow('language_model_enabled'); } finally { client.enabled = false; }
  });

  it('a failed look for duplicates is an error, not "no duplicates"', async () => {
    const [first, second] = sellers;
    const broken = { ...first, sellerData: { ...first.sellerData, sellerId: null } };
    await expect(honestWithoutProvider({ sellers: [broken, second] }, [{ evidence: [] }, { evidence: [] }], async () => null)).rejects.toThrow('duplicate_lookup_failed');
  });

  it('with the simulated provider, uses its answers for that seed and variant, and the truth about companies', () => {
    const plan = planSellers({ seed: 3, count: 200 });
    for (const [seed, variant] of [[3, 'present'], [3, 'optimistic'], [4, 'present']]) {
      const provider = createSimulatedProvider({ plan, seed, variant });
      const expected = plan.sellers.map(({ sellerData, truth }) => honestDecision({ checks: CHECKS.map(c => provider.check(c, sellerData.sellerId, plan.runId)), isCompany: truth.isCompany }));
      expect(honestWithProvider(plan, seed, variant)).toEqual(expected.map(d => ({ action: d.action, missing: d.missing.map(m => m.check), contradicted: d.contradicted.map(c => c.check) })));
    }
    expect(honestWithProvider(plan, 3, 'present').filter((r, i) => !plan.sellers[i].truth.isCompany && r.missing.includes('business'))).toEqual([]);
  });
});

describe('what may run, and what is written', () => {
  const clean = { state: () => ({ commit: 'a'.repeat(40), changed: [] }) };
  const shares = (approved, of) => ({ approved: rated(approved, of), toPerson: rated(of - approved, of), rejected: rated(0, of) });
  const table = (approved, changes = 0) => ({ byClass: { fraud: shares(approved, 10), honest: shares(approved + 1, 20) },
    usAndOther: { us: { fraud: shares(1, 2), honest: shares(1, 4) }, other: { fraud: shares(approved - 1, 8), honest: shares(approved, 16) } }, bankLowersRisk: { us: rated(5, 6), other: rated(1, 24) }, bankPoints: { lowest: -10, highest: 15 }, spread: { decisionChanges: rated(changes, 30) }, riskModelPoints: { lowest: 10, highest: 16 } });
  const STATED = { nothing: table(1), kycVerified: table(2), bankVerified: table(7), both: table(8), bothAndIdScan: table(9) };
  const run = async () => ({
    present: { chosen: STATED }, honest: {}, network: { requests: 0, sockets: 0 }, riskModel: { trained: false, distinctScores: 2, lowest: 0.5153, highest: 0.5154 },
  });

  it('trials take seeds under 100 only; the baseline exactly its six', () => {
    for (const s of [100, 5071, 5101, 5106, 5201, 5206]) expect(() => assertSeeds([s], 'trial')).toThrow('seed_refused');
    for (const bad of [[], [1, 1], ['1'], [-1], [1.5], null]) expect(() => assertSeeds(bad, 'trial')).toThrow('seeds_invalid');
    expect(() => assertSeeds([1, 99], 'trial')).not.toThrow();
    for (const seeds of [[5101], [...DEVELOPMENT_SEEDS.slice(1), 5201], [...DEVELOPMENT_SEEDS, 5071], [1]]) expect(() => assertSeeds(seeds, 'development')).toThrow('seed_refused');
    expect(() => assertSeeds([...DEVELOPMENT_SEEDS], 'development')).not.toThrow();
  });

  it('writes the report once, with commit, hashes, assumptions and limits; the statement about live comes first', async () => {
    const reportFile = path.join(tmp(), 'reports', 'r.json');
    const asked = vi.fn(run);
    await runBaseline({ reportFile, git: clean, run: asked });
    expect(asked).toHaveBeenCalledWith({ seeds: [...DEVELOPMENT_SEEDS], count: 200, repetitions: 20 });
    const text = readFileSync(reportFile, 'utf8');
    const report = JSON.parse(text);
    expect(Object.keys(report).slice(0, 2)).toEqual(['version', 'about']);
    expect(report.about[0]).toContain('NOT the whole live behaviour');
    expect(report).toMatchObject({ kind: 'development', commit: 'a'.repeat(40), assumptions: { rates: { outage: expect.any(Number) } } });
    expect(Object.keys(report)[2]).toBe('approvals');
    expect(report.approvals.present_chosen).toMatchObject({
      all: { fraud: { nothing: { count: 1, of: 10 }, kycVerified: { count: 2 }, bankVerified: { count: 7 }, both: { count: 8, of: 10 }, bothAndIdScan: { count: 9 } }, honest: { nothing: { count: 2 }, both: { count: 9 } } },
      us: { fraud: { nothing: { count: 1, of: 2 } } }, other: { honest: { both: { count: 8, of: 16 } } },
    });
    expect(Object.keys(report.hashes).sort()).toEqual([
      'agents/core/base-agent.js', 'agents/core/threshold-manager.js', 'agents/specialized/seller-onboarding-agent.js', 'agents/tools/external-apis.js', 'agents/tools/fraud-databases.js', 'agents/tools/free-apis.js', 'agents/tools/ofac-screening.js',
      'evaluation/kya/verification-eval.js', ...['baseline', 'honest', 'present', 'score', 'sealed'].map(f => `evaluation/seller-risk/${f}.js`), 'services/ato/simulator/rng.js',
      'services/ml-platform/models/onboarding-feature-extractor.js', 'services/ml-platform/models/onboarding-risk-model.js', 'services/seller-risk/assess.js', 'services/seller-risk/checks/from-tool-result.js', 'services/seller-risk/checks/result.js',
      'services/seller-risk/decision.js', 'services/seller-risk/simulator/catalog.js', 'services/seller-risk/simulator/plan.js', 'services/seller-risk/simulator/provider.js',
    ]);
    for (const h of Object.values(report.hashes)) expect(h).toMatch(/^[0-9a-f]{64}$/);
    await expect(runBaseline({ reportFile, git: clean, run: asked })).rejects.toThrow('baseline_report_exists');
    expect(asked).toHaveBeenCalledTimes(1);
    expect(readFileSync(reportFile, 'utf8')).toBe(text);
  });

  it('says in words what the numbers rest on, from the run itself', async () => {
    const { about } = await runTrial({ seeds: [1], run });
    const text = about.join('\n');
    expect(text).toContain('no trained weights');
    expect(text).toContain('about 0.515');
    expect(text).toContain('10 to 16 points of risk for a seller who states nothing');
    expect(text).toContain('5 of 6 sellers from the US and 1 of 24 from other countries');
    expect(text).toContain('25 points');
    expect(text).toMatch(/stated ID scan: 20 points less for a valid one and 15 less for a matching face.*Nobody verifies/);
    expect(text).toContain("`nothing` (the form's default)");
    expect(text).toContain('No decision changed in the repetitions');
    expect(text).toContain('API_MODE=simulation');
    expect(text).toContain('no fresh result');
    const other = await runTrial({ seeds: [1], run: async () => ({ ...await run(), present: { chosen: { ...STATED, nothing: table(1, 3) } }, riskModel: { trained: true, lowest: 0.1, highest: 0.9 } }) });
    expect(other.about.join('\n')).toContain('3 decisions changed in the repetitions');
    expect(other.about.join('\n')).not.toContain('no trained weights');
  });

  it('the summary starts with the approvals, both statements side by side', async () => {
    const out = vi.fn();
    expect(await main(['--seeds', '1'], { out, err: vi.fn(), trial: (o) => runTrial({ ...o, run }) })).toBe(0);
    const [title, head, fraud] = out.mock.calls[0][0].split('\n');
    expect(title).toContain('Approved');
    expect(head).toMatch(/nothing.*kycVerified.*bankVerified.*both.*ID scan/);
    expect(fraud).toMatch(/chosen.*fraud.*10\.0%.*20\.0%.*70\.0%.*80\.0%.*90\.0%/);
    expect(out.mock.calls[0][0]).toMatch(/chosen, US, honest.*\n.*chosen, other, fraud/);
  });

  it('needs a clean commit before and after', async () => {
    const reportFile = path.join(tmp(), 'r.json');
    const asked = vi.fn(run);
    await expect(runBaseline({ reportFile, git: { state: () => ({ commit: 'a'.repeat(40), changed: ['x'] }) }, run: asked })).rejects.toThrow('working_tree_dirty');
    expect(asked).not.toHaveBeenCalled();
    let calls = 0;
    const moving = { state: () => ({ commit: 'a'.repeat(40), changed: calls++ ? ['x'] : [] }) };
    await expect(runBaseline({ reportFile, git: moving, run: asked })).rejects.toThrow('tree_changed_during_run');
    let asks = 0;
    const newCommit = { state: () => ({ commit: (asks++ ? 'b' : 'a').repeat(40), changed: [] }) };
    await expect(runBaseline({ reportFile, git: newCommit, run: asked })).rejects.toThrow('tree_changed_during_run');
    expect(existsSync(reportFile)).toBe(false);
  });

  it('a trial needs at least one repetition', async () => {
    const asked = vi.fn(run);
    for (const repetitions of [0, -1, 1.5, '2', 101]) await expect(runTrial({ seeds: [1], repetitions, run: asked })).rejects.toThrow('repetitions_invalid');
    expect(asked).not.toHaveBeenCalled();
    const err = vi.fn();
    expect(await main(['--seeds', '1', '--repetitions', '0'], { out: vi.fn(), err })).toBe(1);
    expect(err).toHaveBeenCalledWith('failed: repetitions_invalid');
  });

  it('a trial writes nothing', async () => {
    const before = stateOf(path.dirname(REPORT_FILE));
    expect(await runTrial({ seeds: [1], run })).toMatchObject({ kind: 'trial', commit: null });
    expect(stateOf(path.dirname(REPORT_FILE))).toEqual(before);
  });

  it('the command refuses anything unclear and shows a code only', async () => {
    const baseline = vi.fn(), trial = vi.fn();
    for (const argv of [[], ['--seeds'], ['--write-report', '--seeds', '1'], ['--write-report', '--count', '100'], ['--seeds', ''], ['--seeds', '1,x'], ['--seeds', '1', '--count', 'many'], ['--sead', '1']]) {
      expect(await main(argv, { out: vi.fn(), err: vi.fn(), baseline, trial })).toBe(1);
    }
    expect(baseline).not.toHaveBeenCalled();
    expect(trial).not.toHaveBeenCalled();
    for (const seed of ['5101', '5201', '5071']) {
      const err = vi.fn();
      expect(await main(['--seeds', seed], { out: vi.fn(), err })).toBe(1);
      expect(err).toHaveBeenCalledWith('failed: seed_refused');
    }
  });

  it('never replaces a file that appears during the run', async () => {
    const reportFile = path.join(tmp(), 'r.json');
    const late = async () => { writeFileSync(reportFile, 'other'); return run(); };
    await expect(runBaseline({ reportFile, git: clean, run: late })).rejects.toThrow('baseline_report_exists');
    expect(readFileSync(reportFile, 'utf8')).toBe('other');
  });
});
