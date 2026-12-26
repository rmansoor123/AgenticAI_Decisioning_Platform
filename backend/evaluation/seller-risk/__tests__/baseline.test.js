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
    expect(Object.keys(results.present)).toEqual(['full', 'basic']);
    expect(Object.keys(results.honest)).toEqual(['noProvider', 'simulatedProvider_present', 'simulatedProvider_optimistic']);
    expect(settings()).toHaveLength(7);
    for (const t of settings()) {
      const groups = [...Object.values(t.byClass), ...Object.values(t.byKind)];
      for (const g of groups) expect(g.approved.count + g.toPerson.count + g.rejected.count).toBe(g.sellers);
      expect(t.byClass.fraud.sellers + t.byClass.honest.sellers).toBe(100);
      expect(Object.values(t.honestNotApprovedByCountry).reduce((n, c) => n + c.of, 0)).toBe(t.byClass.honest.sellers);
    }
  });

  it('tried to ask the outside services, and none was reached', () => {
    expect(Object.keys(results.network.byHost).sort()).toEqual(['api.stopforumspam.org', 'ip-api.com', 'nominatim.openstreetmap.org']);
    // three questions per seller in the full plan: two kinds of sellers' statements, two repetitions
    expect(results.network.requests).toBe(3 * 100 * 2 * 2);
    expect(results.network.sockets).toBe(0);
  });

  it('the present path used its real tools: made-up results, and every seller finds itself', () => {
    for (const t of Object.values(results.present.full)) {
      expect(t.approvals.restOnInventedOrFormatOnly.count).toBe(t.approvals.byBasis.invented.count);
      expect(t.selfMatch.changed.of).toBe(100);
    }
    expect(results.present.full.statesNothing.selfMatch.changed.count).toBeGreaterThan(0);
    expect(results.present.full.statesNothing.approvals.byBasis.claim.count).toBe(0);
    const stated = results.present.full.statesVerified.approvals;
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

describe('what may run, and what is written', () => {
  const clean = { state: () => ({ commit: 'a'.repeat(40), changed: [] }) };
  const run = async () => ({ present: {}, honest: {}, network: { requests: 0, sockets: 0 } });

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
    for (const h of Object.values(report.hashes)) expect(h).toMatch(/^[0-9a-f]{64}$/);
    await expect(runBaseline({ reportFile, git: clean, run: asked })).rejects.toThrow('baseline_report_exists');
    expect(asked).toHaveBeenCalledTimes(1);
    expect(readFileSync(reportFile, 'utf8')).toBe(text);
  });

  it('needs a clean commit before and after', async () => {
    const reportFile = path.join(tmp(), 'r.json');
    const asked = vi.fn(run);
    await expect(runBaseline({ reportFile, git: { state: () => ({ commit: 'a'.repeat(40), changed: ['x'] }) }, run: asked })).rejects.toThrow('working_tree_dirty');
    expect(asked).not.toHaveBeenCalled();
    let calls = 0;
    const moving = { state: () => ({ commit: 'a'.repeat(40), changed: calls++ ? ['x'] : [] }) };
    await expect(runBaseline({ reportFile, git: moving, run: asked })).rejects.toThrow('tree_changed_during_run');
    expect(existsSync(reportFile)).toBe(false);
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
