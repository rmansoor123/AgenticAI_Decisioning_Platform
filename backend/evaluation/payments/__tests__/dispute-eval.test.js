// Plan P3 Task 13 (R6, ruling 16): the offline dispute evaluation runs the REAL dispute pipeline on a private memory db with
// the real simulated issuer, is deterministic, keeps the ledger balanced, discloses that outcomes are simulated, and the
// held-out report is write-once.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runDisputeEpisode, disputeMetrics, ANALYST_POLICIES, DISPUTE_EVAL_DISCLOSURES } from '../dispute-eval.js';
import { main, assertDisputeHeldOutUnspent } from '../dispute-eval-cli.js';
import { PAY_DISPUTE_HELD_OUT_SEEDS, PAY_DISPUTE_SEEDS, PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_SPENT_HELD_OUT_SEEDS, PAY_HELD_OUT_SEEDS, PAY_PREVENTION_HELD_OUT_SEEDS } from '../seeds.js';
import { createMemoryLedger } from '../memory-ledger.js';
import { fakeQueryDb } from '../../shared/memory-query-db.js';
import { runDisputeEvaluation, DISPUTE_EVAL_LIMITATIONS, assertEpisodeComplete } from '../dispute-eval.js';
import { planFor } from '../datasets.js';
import { DISPUTE_RATES } from '../../../services/payments/simulator/disputes.js';

// The evaluation must never reach the live database: the factory throws and counts every call.
const factory = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../../shared/common/database-factory.js', () => ({
  getDbOps: () => { factory.calls++; throw new Error('live database touched'); },
  initializeDb: async () => { factory.calls++; throw new Error('live database touched'); },
  getDbBackendType: () => 'none'
}));

describe('dispute seeds', () => {
  it('held-out 1601-1606 are fresh and disjoint from every earlier set', () => {
    expect([...PAY_DISPUTE_HELD_OUT_SEEDS]).toEqual([1601, 1602, 1603, 1604, 1605, 1606]);
    expect(PAY_DISPUTE_SEEDS).toBe(PAY_CALIBRATION_SEEDS);
    const others = new Set([...PAY_CALIBRATION_SEEDS, ...PAY_REFERENCE_SEEDS, ...PAY_SPENT_HELD_OUT_SEEDS, ...PAY_HELD_OUT_SEEDS, ...PAY_PREVENTION_HELD_OUT_SEEDS]);
    for (const s of PAY_DISPUTE_HELD_OUT_SEEDS) expect(others.has(s)).toBe(false);
  });
});

describe('memory ledger double', () => {
  it('writes one balanced pair per record with the live ledger account rules', async () => {
    const db = fakeQueryDb();
    const l = createMemoryLedger(() => db);
    const r = await l.record({ type: 'REVERSAL', amount: 5, reference: 'PLG-x', metadata: { debitAccount: 'SETTLEMENT', creditAccount: 'SUSPENSE' } });
    const rows = [...db.tables.get('financial_ledger').values()].map(x => x.data);
    expect(rows.map(x => [x.entryType, x.accountType]).sort()).toEqual([['CREDIT', 'SUSPENSE'], ['DEBIT', 'SETTLEMENT']]);
    expect(r.debit.entryId).toBe(`${r.entryId}-D`);
    await expect(l.record({ type: 'NOPE', amount: 1 })).rejects.toThrow(/Invalid transaction type/);
  });
});

describe('episodes (seed 1101, the real pipeline offline)', () => {
  it('submit_manual: every chargeback ends decided by the simulated issuer; deterministic; balanced', async () => {
    const a = await runDisputeEpisode({ seed: 1101, policy: 'submit_manual' });
    const b = await runDisputeEpisode({ seed: 1101, policy: 'submit_manual' });
    expect(a).toEqual(b);
    expect(a.rows.length).toBeGreaterThan(5);
    expect(a.refused).toEqual({});
    expect(a.rows.every(r => ['won', 'lost'].includes(r.state) && r.decidedBy === 'simulated_issuer')).toBe(true);
    expect(a.ledgerBalanced).toBe(true);
    const m = disputeMetrics([a]);
    expect(m.split.deterministicUsd).toBe(0);
    expect(m.byPattern.benign.approved).toBeGreaterThan(0);
  });
  it('accept_all: every chargeback is accepted by the analyst, no simulated decision', async () => {
    const e = await runDisputeEpisode({ seed: 1101, policy: 'accept_all' });
    expect(e.rows.every(r => r.state === 'accepted' && r.decidedBy === 'analyst_accepted')).toBe(true);
    const m = disputeMetrics([e]);
    expect(m.split.simulatedDecisionUsd).toBe(0);
    expect(m.losses.bySource.chargeback_accepted).toBeGreaterThan(0);
    expect(ANALYST_POLICIES).toEqual(['submit_manual', 'accept_all']);
    expect(DISPUTE_EVAL_DISCLOSURES).toContain('issuer_decisions_simulated');
  });
});

describe('CLI', () => {
  const dir = () => mkdtempSync(path.join(tmpdir(), 'paydsp-'));
  const fakeRun = async ({ seeds }) => ({ reportVersion: 'pay-dispute-eval-v1', seeds, policies: {} });
  it('held-out is write-once and takes no --seeds; --write writes the calibration report only once', async () => {
    const d = dir();
    const paths = { heldOut: path.join(d, 'h.json'), calibration: path.join(d, 'c.json') };
    const out = []; const err = [];
    expect(await main(['--held-out', '--seeds', '1601'], { out: (m) => out.push(m), err: (m) => err.push(m), run: fakeRun, paths })).toBe(1);
    expect(await main(['--held-out'], { out: (m) => out.push(m), err: (m) => err.push(m), run: fakeRun, paths })).toBe(0);
    expect(await main(['--held-out'], { out: (m) => out.push(m), err: (m) => err.push(m), run: fakeRun, paths })).toBe(1);
    expect(err.join('\n')).toMatch(/already evaluated/);
    expect(await main(['--write'], { out: () => {}, err: () => {}, run: fakeRun, paths })).toBe(0);
    expect(await main(['--write'], { out: () => {}, err: (m) => err.push(m), run: fakeRun, paths })).toBe(1);
    const spent = path.join(d, 'x.json');
    writeFileSync(spent, '{}');
    expect(() => assertDisputeHeldOutUnspent(spent)).toThrow(/already evaluated/);
  });
});

describe('extra (Task 13 implementer)', () => {
  it('memory ledger: REVERSAL takes its accounts from metadata; ids are deterministic per instance', async () => {
    const db = fakeQueryDb();
    const l = createMemoryLedger(() => db);
    const a = await l.record({ type: 'DISPUTE_OPENED', amount: 2.5, reference: 'PLG-a', metadata: {} });
    const b = await l.record({ type: 'REVERSAL', amount: 2.5, reference: 'PLG-b', metadata: { debitAccount: 'SETTLEMENT', creditAccount: 'SUSPENSE' } });
    expect([a.debit.account, a.credit.account]).toEqual(['SUSPENSE', 'SETTLEMENT']);
    expect([b.debit.account, b.credit.account]).toEqual(['SETTLEMENT', 'SUSPENSE']);
    expect(a.entryId).toBe('LED-EVAL-000001');
    expect(b.entryId).toBe('LED-EVAL-000002');
    await expect(l.record({ type: 'DISPUTE_LOSS', amount: 0 })).rejects.toThrow(/positive/);
  });

  it('submit_manual decides through the simulated issuer; accept_all posts every chargeback as an analyst loss of the same total', async () => {
    const s = await runDisputeEpisode({ seed: 1101, policy: 'submit_manual' });
    const a = await runDisputeEpisode({ seed: 1101, policy: 'accept_all' });
    expect(s.rows.length).toBe(a.rows.length);
    const ms = disputeMetrics([s]);
    const ma = disputeMetrics([a]);
    expect(ms.split.decisions).toEqual({ simulated_issuer: s.rows.length, deterministic: 0 });
    expect(ma.split.decisions).toEqual({ simulated_issuer: 0, deterministic: a.rows.length });
    const chargebackUsd = a.rows.reduce((t, r) => t + r.amountCents, 0) / 100;
    expect(ma.losses.totalUsd).toBeCloseTo(chargebackUsd, 2);
    expect(ma.losses.byBasis.analyst).toBeCloseTo(chargebackUsd, 2);
    // lost amounts are simulated-issuer losses only; won ones leave no loss row
    const lostUsd = s.rows.filter(r => r.state === 'lost').reduce((t, r) => t + r.amountCents, 0) / 100;
    expect(ms.split.simulatedDecisionUsd).toBeCloseTo(lostUsd, 2);
    expect(ms.losses.bySource.chargeback_lost).toBeCloseTo(lostUsd, 2);
    expect(s.rows.some(r => r.state === 'won')).toBe(true);
    expect(s.rows.some(r => r.state === 'lost')).toBe(true);
    // every category occurs on every plan (dispute coverage)
    for (const c of Object.values(ms.byCategory)) expect(c.chargebacks).toBeGreaterThan(0);
    expect(ms.attention).toEqual({});
    expect(factory.calls).toBe(0);
  });

  it('the report carries the disclosures, limits (Task 9 M1, no drafter), model versions and rounded numbers', async () => {
    const r = await runDisputeEvaluation({ seeds: [1101] });
    expect(Object.keys(r.policies)).toEqual(['submit_manual', 'accept_all']);
    expect(r.disclosures).toEqual([...DISPUTE_EVAL_DISCLOSURES]);
    expect(r.limitations).toEqual([...DISPUTE_EVAL_LIMITATIONS]);
    expect(r.limitations.join(' ')).toMatch(/Task 9 M1/);
    expect(r.limitations.join(' ')).toMatch(/drafter is not exercised/);
    expect(r.models).toEqual({ reasons: expect.any(String), evidenceWeights: expect.any(String), issuerDecision: 'sim-issuer-decision-v1' });
    const json = JSON.stringify(r);
    expect(json).not.toMatch(/\d{13,}/);
    for (const m of json.matchAll(/:(-?\d+\.\d+)/g)) expect(m[1].split('.')[1].length).toBeLessThanOrEqual(4);
    expect(factory.calls).toBe(0);
  });

  it('CLI refuses held-out seeds through --seeds and --write with --seeds; --help prints usage', async () => {
    const d = mkdtempSync(path.join(tmpdir(), 'paydsp-'));
    const paths = { heldOut: path.join(d, 'h.json'), calibration: path.join(d, 'c.json') };
    const err = []; const out = [];
    const calls = [];
    const run = async ({ seeds }) => { calls.push([...seeds]); return { seeds }; };
    expect(await main(['--seeds', '1101,1603'], { out: () => {}, err: (m) => err.push(m), run, paths })).toBe(1);
    expect(await main(['--seeds', '1101', '--write'], { out: () => {}, err: (m) => err.push(m), run, paths })).toBe(1);
    expect(await main(['--seeds', 'x'], { out: () => {}, err: (m) => err.push(m), run, paths })).toBe(1);
    expect(calls).toEqual([]);
    expect(await main(['--seeds', '1101,1102'], { out: (m) => out.push(m), err: () => {}, run, paths })).toBe(0);
    expect(await main([], { out: (m) => out.push(m), err: () => {}, run, paths })).toBe(0);
    expect(calls).toEqual([[1101, 1102], [...PAY_DISPUTE_SEEDS]]);
    expect(await main(['--help'], { out: (m) => out.push(m), err: () => {}, run, paths })).toBe(0);
    expect(out.at(-1)).toMatch(/Usage/);
    expect(err.join('\n')).toMatch(/held-out seed/);
  });
});

describe('fix round 1 (I1 coverage padding, I2 strict writes, M1, M2)', () => {
  it('I1: per pattern the padded count and the natural rate are reported apart; padded rows stay in strength / win-rate cells', async () => {
    const e = await runDisputeEpisode({ seed: 1101, policy: 'submit_manual' });
    const { plan } = planFor(1101);
    const padded = plan.disputes.filter(d => d.coverage === true).length;
    expect(padded).toBeGreaterThan(0);
    expect(e.rows.filter(r => r.coverage).length).toBe(padded);
    const b = disputeMetrics([e]).byPattern.benign;
    expect(b.coverageForced).toBe(padded);
    expect(b.chargebacks).toBe(e.rows.filter(r => r.pattern === 'benign').length);
    expect(b.perThousandApprovedNatural).toBeCloseTo(((b.chargebacks - padded) / b.approved) * 1000, 4);
    expect(b.perThousandApprovedNatural).toBeLessThan(b.perThousandApproved);
    expect(b.plannedPerThousand).toBe(DISPUTE_RATES.benign * 1000);
    expect(b.decided).toBe(b.chargebacks);   // padded rows are decided and counted in the win rate
    const m = disputeMetrics([e]);
    expect(Object.values(m.byCategory).reduce((t, c) => t + c.coverageForced, 0)).toBe(padded);
  });
  it('I1 + M2: disclosures and limitations name the coverage floor and the structural credit_not_processed strength', () => {
    expect(DISPUTE_EVAL_DISCLOSURES).toContain('benign_dispute_coverage_floor');
    expect(DISPUTE_EVAL_DISCLOSURES).toContain('credit_not_processed_strength_structural');
    const text = DISPUTE_EVAL_LIMITATIONS.join(' ');
    expect(text).toMatch(/coverage floor/);
    expect(text).toMatch(/0\.006/);
    expect(text).toMatch(/credit_not_processed/);
    expect(text).toMatch(/0\.05 floor/);
  });
  it('I2: an episode with a refusal, an attention flag, a received intake or a missing row is incomplete', async () => {
    const e = await runDisputeEpisode({ seed: 1101, policy: 'accept_all' });
    expect(e.planned).toBe(e.rows.length);
    expect(e.received).toBe(0);
    expect(() => assertEpisodeComplete(e)).not.toThrow();
    const bad = [
      { ...e, refused: { amount_exceeds_checkout: 1 } },
      { ...e, attention: { 'posting_refused:over_amount': 1 } },
      { ...e, received: 1 },
      { ...e, rows: e.rows.slice(1) }
    ];
    for (const x of bad) expect(() => assertEpisodeComplete(x)).toThrow(expect.objectContaining({ code: 'dispute_eval_incomplete' }));
  });
  it('I2: strict evaluation throws on such an episode; M1: a truncated sweep throws the code', async () => {
    await expect(runDisputeEpisode({ seed: 1101, policy: 'submit_manual', serviceConfig: { maxScan: 1 } })).rejects.toMatchObject({ code: 'dispute_eval_incomplete' });
    const r = await runDisputeEvaluation({ seeds: [1101], strict: true });
    expect(r.complete).toBe(true);
  });
  it('I2 + M1: --held-out and --write refuse an incomplete or failing run and write no file; a later good run still writes', async () => {
    const d = mkdtempSync(path.join(tmpdir(), 'paydsp-'));
    const paths = { heldOut: path.join(d, 'h.json'), calibration: path.join(d, 'c.json') };
    const err = [];
    const seen = [];
    const failing = async () => { throw Object.assign(new Error('dispute episode incomplete'), { code: 'dispute_eval_incomplete' }); };
    const incompleteReport = async ({ seeds, strict }) => { seen.push(strict); return { seeds, complete: false, policies: { submit_manual: { refused: { response_window: 1 }, attention: {}, received: 0 } } }; };
    const good = async ({ seeds, strict }) => { seen.push(strict); return { seeds, complete: true, policies: { submit_manual: { refused: {}, attention: {}, received: 0 } } }; };
    expect(await main(['--held-out'], { out: () => {}, err: (m) => err.push(m), run: failing, paths })).toBe(1);
    expect(existsSync(paths.heldOut)).toBe(false);
    expect(await main(['--held-out'], { out: () => {}, err: (m) => err.push(m), run: incompleteReport, paths })).toBe(1);
    expect(existsSync(paths.heldOut)).toBe(false);
    expect(await main(['--write'], { out: () => {}, err: (m) => err.push(m), run: incompleteReport, paths })).toBe(1);
    expect(existsSync(paths.calibration)).toBe(false);
    expect(err.join('\n')).toMatch(/dispute_eval_incomplete/);
    expect(await main(['--held-out'], { out: () => {}, err: () => {}, run: good, paths })).toBe(0);
    expect(JSON.parse(readFileSync(paths.heldOut, 'utf8')).evaluatedOnce).toBe(true);
    expect(seen.every(x => x === true)).toBe(true);
    // the exploratory print path is not strict and writes nothing
    const plain = [];
    expect(await main([], { out: () => {}, err: () => {}, run: async ({ seeds, strict }) => { plain.push(strict); return { seeds }; }, paths })).toBe(0);
    expect(plain).toEqual([false]);
  });
});
