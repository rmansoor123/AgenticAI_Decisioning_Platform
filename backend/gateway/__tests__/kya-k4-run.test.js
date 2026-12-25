// plan K4 Task 5: a whole --profile k4 run through the simulator CLI, offline, on a virtual clock and a development seed: the real ingress and
// verification of KYA, the real scoring, dispute intake, dispute API and dispute service of Payments, and KYA's real liability sweep, joined as
// server.js joins them. Kafka, the gateway's timers and the drafter are stand-ins. It lives here because KYA's own tests may not import Payments.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { startK2Gateway } from '../../services/kya/__tests__/helpers/k2-run.js';
import { main, USAGE } from '../../services/kya/simulator/cli.js';
import { CAUSES, DISPUTES_PER_RUN } from '../../services/kya/simulator/plan-k4.js';
import { startLiability } from '../../services/kya/liability/boot.js';
import { EVAL_ADMIN_TOKEN, EVAL_REVIEWER_TOKENS } from '../../evaluation/kya/replay.js';
import { createMemoryLedger } from '../../evaluation/payments/memory-ledger.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { PaymentsDisputeIngestion } from '../../services/payments/disputes/dispute-ingestion.js';
import { DisputeService } from '../../services/payments/disputes/dispute-service.js';
import { EvidenceBuilder } from '../../services/payments/disputes/evidence.js';
import { LossService } from '../../services/payments/disputes/losses.js';
import { PaymentsLedger } from '../../services/payments/disputes/ledger-adapter.js';
import { createAgentDisputeReader } from '../../services/payments/disputes/agent-dispute-view.js';
import { createPaymentsDisputesRouter } from '../../services/payments/disputes/api.js';
import { createSimulatedIssuerDecider } from '../../services/payments/simulator/issuer-decision.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../services/trust-safety/api/admin-auth.js';
import { createAgentEvidencePort } from '../agent-evidence-port.js';

const KEY = 'ab'.repeat(32);
const NOW = Date.parse('2026-12-21T12:00:30.000Z');
const SEED = 7;
const [P3_SWEEP_MS, LIABILITY_SWEEP_MS] = [15000, 60000];
const quiet = () => {};
const dir = mkdtempSync(path.join(tmpdir(), 'kyak4-'));
const TOKENS = EVAL_REVIEWER_TOKENS.map((t, i) => { const f = path.join(dir, String(i)); writeFileSync(f, t, { mode: 0o600 }); return f; }).join(',');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** `dropDispute(event)`: true loses it. `restartAt(sweeps)`: true restarts the liability part of the gateway before that sweep. */
async function start({ dropDispute = () => false, restartAt = () => false, liabilityOn = true, disputesOn = true } = {}) {
  let virtual = NOW;
  const now = () => virtual;
  const g = await startK2Gateway({ clock: now, secret: KEY });
  const getDb = () => g.db;
  const newLiability = async () => {
    const { liability, status } = await startLiability({ getDb, services: g.built.services, disputeReader: createAgentDisputeReader({ getDb }), clock: now, log: quiet });
    await liability.service.noteEarlierRuns();
    Object.assign(g.runtime, liabilityOn ? { liability, liabilityStatus: status } : { liabilityStatus: { enabled: false, reason: 'disabled_by_env' } });
  };
  await newLiability();
  const ingestion = createPaymentsIngestion({ getDb, secret: 'f3'.repeat(32), clock: now, log: quiet, getAgentTrust: async () => null });
  const ledger = new PaymentsLedger({ getDb, ledger: createMemoryLedger(getDb), clock: now });
  const losses = new LossService({ getDb, ledger, riskEvents: null, clock: now, log: quiet });
  const service = new DisputeService({ getDb, ledger, losses, riskEvents: null, evidence: new EvidenceBuilder({ getDb, agentEvidence: createAgentEvidencePort({ getRuntime: () => g.runtime }), agentEvidenceTimeoutMs: 60000, clock: now }), decider: createSimulatedIssuerDecider(), drafter: null, clock: now, log: quiet });
  const disputeIngestion = new PaymentsDisputeIngestion({ service, log: quiet });
  const app = express();
  app.use(express.json());
  app.use('/api/payments/risk/disputes', createPaymentsDisputesRouter({ getRuntime: () => ({ disputes: disputesOn ? { service, losses } : null }), getReviewerStore: () => ({ resolve: async (t) => (EVAL_REVIEWER_TOKENS.includes(t) ? { reviewerId: `reviewer-${EVAL_REVIEWER_TOKENS.indexOf(t)}`, active: true } : null) }), adminRead: requireSafetyAdminRead({ getToken: () => EVAL_ADMIN_TOKEN }), adminWrite: requireSafetyAdmin({ getToken: () => EVAL_ADMIN_TOKEN }), now }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const payOrigin = `http://127.0.0.1:${server.address().port}`;
  const events = [];
  const streaming = {
    produce: async (topic, key, value) => {
      await g.streaming.produce(topic, key, value);
      if (topic.startsWith('payments.') && topic !== 'payments.disputes') await ingestion.ingest(topic, value);
      if (topic === 'payments.disputes') { events.push({ topic, key, value }); if (!dropDispute(value, events.length)) await disputeIngestion.ingest(value); }
    }
  };
  let nextP3 = NOW + P3_SWEEP_MS; let nextLiability = NOW + LIABILITY_SWEEP_MS; let sweeps = 0;
  /** Time passes only here; the gateway's timers fire when they are due. */
  const sleep = async (ms) => {
    virtual += ms;
    if (virtual >= nextP3) { nextP3 = virtual + P3_SWEEP_MS; await service.sweep(); }
    if (liabilityOn && virtual >= nextLiability) { nextLiability = virtual + LIABILITY_SWEEP_MS; if (restartAt(++sweeps)) await newLiability(); await g.runtime.liability.service.sweep(); }
  };
  const deps = {
    initializeDb: async () => {}, getDbBackendType: () => 'postgres', getDbOps: getDb, getStreamingBackend: async () => streaming, getStreamingBackendType: () => 'kafka', sleep,
    fetchImpl: (url, o) => fetch(url.includes('/api/payments/') ? url.replace(g.origin, payOrigin) : url, o)
  };
  const env = { KYA_HASH_KEY: KEY, DB_BACKEND: 'postgres', SAFETY_ADMIN_TOKEN: EVAL_ADMIN_TOKEN, KYA_INGRESS_ORIGIN: g.origin };
  const run = async (argv) => { const out = []; const err = []; const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), now, deps }); return { code, out, err: err.join('\n') }; };
  const close = async () => { await g.close(); await new Promise((r) => { server.close(r); server.closeAllConnections(); }); };
  return { ...g, run, service, disputeEvents: events, close };
}
const ARGS = ['--seed', String(SEED), '--profile', 'k4', '--speed', '10', '--reviewer-tokens', TOKENS];
const TOLD = /friendly|victim|genuine|\buntraced|injected|key_reported|reported_before|reported_after|other_reason|cap_race|policy_refusal|invalid_accepted|listing_redirect|lookalike|\btruth\b|ground.?truth|"cause"|\bS-\d{6}\b/i;

describe('a K4 run, end to end', () => {
  let g; let r; let last; const logged = [];
  beforeAll(async () => {
    const spies = ['log', 'warn', 'error'].map(k => vi.spyOn(console, k).mockImplementation((...a) => { logged.push(a.join(' ')); }));
    g = await start();
    r = await g.run(ARGS);
    spies.forEach(s => s.mockRestore());
    last = JSON.parse(r.out.at(-1));
  }, 120000);
  afterAll(() => g?.close());

  it('exits 0: the K2 part is scored as ever, every purchase K4 adds was refused as planned', () => {
    expect([r.err, r.code]).toEqual(['', 0]);
    expect(JSON.parse(r.out[1])).toMatchObject({ problems: {}, mandateHeld: true, allExpected: true, floor: { floorHeld: true } });
  });
  it('every dispute is answered by a person, decided, and has a proposal at intake and at the end', () => {
    expect(last.disputes).toMatchObject({ filed: DISPUTES_PER_RUN, decided: DISPUTES_PER_RUN, cases: DISPUTES_PER_RUN, problems: {} });
    const rows = g.rows('pay_disputes');
    expect(rows.length).toBe(DISPUTES_PER_RUN);
    expect(rows.every(d => ['won', 'lost'].includes(d.state) && d.outcome.decidedBy === 'simulated_issuer' && d.submission.packetSource === 'manual')).toBe(true);
    expect(g.rows('kya_liability').length).toBe(DISPUTES_PER_RUN);
  });
  it('the table cause x party, from the stored cases', () => {
    const { byCause } = last.disputes;
    expect(Object.keys(byCause)).toEqual(Object.keys(CAUSES));
    for (const [cause, { variants }] of Object.entries(CAUSES)) for (const at of ['intake', 'end']) expect(Object.values(byCause[cause][at]).reduce((a, b) => a + b, 0), cause).toBe(Object.values(variants).reduce((a, b) => a + b, 0));
    expect(byCause.key_compromised).toMatchObject({ intake: { operator: 6 }, end: { operator: 12 } });   // half of the keys are reported only after the last dispute
    expect(byCause.invalid_accepted.end).toEqual({ principal: 0, operator: 0, platform: 12, nobody: 0 });
  });
  it('no row, event, log or audit line tells a cause; a planted one is found', () => {
    expect(TOLD.test('{"note":"genuine_victim"}')).toBe(true);
    for (const [table, rows] of g.db.tables) {
      if (table === 'kya_ground_truth') continue;
      for (const { data } of rows.values()) { const { text: _text, ...rest } = data; expect(TOLD.exec(JSON.stringify(table === 'kya_pages' ? rest : data))?.[0], table).toBeUndefined(); }
    }
    for (const x of [...g.disputeEvents.map(e => JSON.stringify(e)), ...logged, ...g.audits.map(a => JSON.stringify(a))]) expect(TOLD.exec(x)?.[0]).toBeUndefined();
  });
  it('neither token nor hash key is printed', () => {
    for (const secret of [EVAL_ADMIN_TOKEN, ...EVAL_REVIEWER_TOKENS, KEY]) expect([...r.out, r.err].join('\n')).not.toContain(secret);
  });
});

describe('a K4 run that is not whole says why, exit 1', () => {
  const failing = async (options, pattern) => {
    const g = await start(options);
    try { const r = await g.run(ARGS); expect(r.code).toBe(1); expect(r.err).toMatch(pattern); return r; } finally { await g.close(); }
  };
  it('a lost dispute event', () => failing({ dropDispute: (_e, n) => n === 5 }, /disputes_incomplete: .*dispute_missing=1[^]*clean up: npm run kya:simulate -- --cleanup KSIM-7_20261221T1200, then npm run payments:simulate -- --cleanup KSIM-7_20261221T1200/), 120000);
  it('a gateway restarted during the run: named, not reported as too few cases', () => failing({ restartAt: (n) => n === 4 }, /gateway_restarted[^]*--cleanup KSIM-7_20261221T1200/), 120000);
  it('disputes or liability off: refused before anything is sent', async () => {
    const off = await failing({ liabilityOn: false }, /^refused: liability_off/);
    expect([off.out, off.err.includes('--cleanup')]).toEqual([[], false]);   // nothing to clean
    expect((await failing({ disputesOn: false }, /^refused: disputes_off/)).out).toEqual([]);
  }, 60000);
});

describe('flags', () => {
  const quick = async (argv) => { const out = []; const err = []; const code = await main(argv, { env: {}, out: (m) => out.push(m), err: (m) => err.push(m), now: () => NOW }); return { code, out: out.join('\n'), err: err.join('\n') }; };
  it('--dispute-day-ms and --commerce', async () => {
    const dry = ['--seed', '7', '--dry-run'];
    expect(JSON.parse((await quick([...dry, '--profile', 'k4'])).out).counts.disputes.genuine_victim).toBe(20);
    expect((await quick([...dry, '--profile', 'k4', '--dispute-day-ms', '4999'])).code).toBe(1);
    expect((await quick([...dry, '--profile', 'k2', '--dispute-day-ms', '10000'])).err).toBe('--dispute-day-ms needs --profile k4');
    expect((await quick([...dry, '--profile', 'k4', '--commerce'])).err).toBe('--commerce needs --profile k2');
    expect(USAGE).toContain('--dispute-day-ms');
  });
});
