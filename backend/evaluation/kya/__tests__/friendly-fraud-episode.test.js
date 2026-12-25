// plan K4 Task 5.1 and 5.2: one development seed through the real services of both sides. Nothing it stores, publishes or logs tells a
// cause; an episode that is not whole gives nothing; the replay without the K4 option is what it was.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { BACKEND } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { runEpisode } from '../friendly-fraud/episode.js';
import { tablesOf, assertControl } from '../friendly-fraud/metrics.js';
import { replayKyaPlan } from '../replay.js';
import { assertSimulatorFrozen } from '../simulator-freeze.js';
import { planK4Run, CAUSES, DISPUTES_PER_RUN } from '../../../services/kya/simulator/plan-k4.js';
import { planRun } from '../../../services/kya/simulator/plan.js';
import { simRunIdFor } from '../../../services/kya/simulator/ids.js';

const SEED = 7;
const ANCHOR = Date.parse('2026-12-21T12:00:00.000Z');
/** Words that only the plan's truth uses. `key_compromised`, `outside_mandate` and `key_retired` are missing on purpose: they are also a
 *  revocation reason and rule names, which KYA stores for what it found out itself. */
const TOLD = /friendly|victim|genuine|\buntraced|injected|key_reported|reported_before|reported_after|other_reason|cap_race|policy_refusal|invalid_accepted|listing_redirect|lookalike|\btruth\b|ground.?truth|"cause"|\bS-\d{6}\b/i;
const leaks = (texts) => texts.map(t => TOLD.exec(t)?.[0]).filter(Boolean);

describe('one episode', () => {
  let e; let stored; const logged = [];
  beforeAll(async () => {
    const spies = ['log', 'warn', 'error'].map(k => vi.spyOn(console, k).mockImplementation((...a) => { logged.push(a.join(' ')); }));
    e = await runEpisode({ seed: SEED, purpose: 'development', inspect: (s) => { stored = s; } });
    spies.forEach(s => s.mockRestore());
  }, 120000);

  it('every dispute of the plan is there, decided, with evidence and a proposal at intake and at the end', () => {
    expect(e.rows.length).toBe(DISPUTES_PER_RUN);
    for (const [cause, { variants }] of Object.entries(CAUSES)) for (const [variant, n] of Object.entries(variants)) expect(e.rows.filter(r => r.cause === cause && r.variant === variant).length, variant).toBe(n);
    for (const r of e.rows) {
      expect(['supports', 'contradicts', 'incomplete']).toContain(r.verdict);
      for (const p of [r.intake, r.end]) { expect([null, 'principal', 'operator', 'platform']).toContain(p.party); expect(typeof p.rule).toBe('string'); }
      expect(Object.keys(r.paired).sort()).toEqual(['0', '0.25', '0.5', '1']);
    }
  });
  it('what the definitions force, and only that: a key reported before intake, a refusal of the platform\'s own', () => {
    const of = (variant) => e.rows.filter(r => r.variant === variant);
    for (const r of [...of('reported_before'), ...of('key_reported_before')]) expect(r.intake).toEqual({ party: 'operator', rule: 'key_compromised' });
    for (const r of [...of('reported_after'), ...of('key_reported_after')]) expect([r.intake.rule === 'key_compromised', r.end.rule]).toEqual([false, 'key_compromised']);
    for (const code of ['mandate_agent_mismatch', 'idempotency_conflict', 'credential_revoked']) for (const r of of(code)) expect(r.end, code).toEqual({ party: 'platform', rule: 'accepted_invalid' });
  });
  it('a victim without a trace gets the same answers as friendly fraud: the error the rules must make is in the data', () => {
    const answers = (variant) => new Set(e.rows.filter(r => r.variant === variant).map(r => `${r.verdict}/${r.end.rule}`));
    for (const a of answers('untraced')) expect(answers('plain')).toContain(a);
    expect(tablesOf(e.rows, { levels: [0, 0.25, 0.5, 1], minimumCell: 20 }).harmful.victimWronglySupported.count).toBeGreaterThan(0);
  });
  it('what the report calls built in is what the plan and the rules gave', () => expect(tablesOf(e.rows, { levels: [0, 0.25, 0.5, 1], minimumCell: 20 }).builtIn).toEqual({ checked: DISPUTES_PER_RUN, differing: 0 }));
  it('the control holds', () => expect(() => assertControl(e.rows)).not.toThrow());
  it('a planted cause is found, in a row, an event, a log line and an id', () => {
    expect(leaks(['{"disputeId":"PDS-a","note":"friendly_fraud"}', '{"eventId":"PDE-victim-1"}', 'dispute of S-000123 opened', '{"cause":"x"}'])).toHaveLength(4);
  });
  it('no row, event or log line tells a cause', () => {
    const tables = stored.tables.filter(([t]) => t !== 'kya_ground_truth');
    expect(tables.map(([t]) => t)).toEqual(expect.arrayContaining(['kya_requests', 'kya_verifications', 'kya_liability', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'financial_ledger']));
    for (const [table, rows] of tables) expect(leaks(rows.map(r => { const { text: _listing, ...rest } = r; return JSON.stringify(table === 'kya_pages' ? rest : r); })), table).toEqual([]);
    expect(stored.events.length).toBe(DISPUTES_PER_RUN);
    expect(leaks(stored.events.map(x => JSON.stringify(x)))).toEqual([]);
    expect(leaks(logged)).toEqual([]);
  });
});

describe('an episode that is not whole gives nothing', () => {
  const incomplete = (over, reason) => expect(runEpisode({ seed: SEED, purpose: 'development', ...over })).rejects.toMatchObject({ code: 'episode_incomplete', reasons: expect.arrayContaining([reason]) });
  it('a purchase that was not paid as planned', async () => {
    await incomplete({ replay: (plan, o) => replayKyaPlan(plan, { ...o, extend: async (ctx) => { const x = await o.extend(ctx); return { ...x, after: (r) => x.after({ ...r, handoffs: new Map([...r.handoffs].slice(0, 100)) }) }; } }) }, 'dispute_not_paid');
  }, 120000);
  it('a dispute that Payments refuses', async () => {
    await incomplete({ planOf: (o) => { const plan = planK4Run(o); return { ...plan, disputes: plan.disputes.map((d, i) => (i ? d : { ...d, amountCents: d.amountCents + 1 })) }; } }, 'dispute_refused:amount_exceeds_checkout');
  }, 120000);
});

describe('what K4 left alone', () => {
  it('the frozen simulator files', () => expect(() => assertSimulatorFrozen()).not.toThrow());
  it('the simulated issuer and its weights are those of before K4', () => {
    const sha = (f) => createHash('sha256').update(readFileSync(path.join(BACKEND, f))).digest('hex');
    expect(sha('services/payments/simulator/issuer-decision.js')).toBe('c6ae58702a995e9848b4e10eddf1084b972e81b716ab21bf075f371844545416');
    expect(sha('services/payments/config/dispute-evidence-v1.json')).toBe('aa6f9bb9f5068934da42992724f44a222de97ad2b5ab65805cc22264a431e71a');
  });
  it('no file outside evaluation/ knows the assumption `recognition`, but for the reader that shows the committed report', () => {
    const files = [];
    const walk = (dir) => { for (const n of readdirSync(dir)) { const p = path.join(dir, n); if (n === 'node_modules' || p === path.join(BACKEND, 'evaluation')) continue; if (statSync(p).isDirectory()) walk(p); else if (/\.(m?jsx?|json)$/.test(n)) files.push(p); } };
    for (const d of [BACKEND, path.join(BACKEND, '../src')]) walk(d);
    expect(files.length).toBeGreaterThan(500);
    expect(files.filter(f => /\brecognition\b/.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f)).sort()).toEqual(['services/growth-platform/agents/ProductAdoptionAgent.js', 'services/kya/liability/evaluation-report.js']);   // "feature recognition": older than KYA, no part of it
    // it is read for the page and the rule card (Task 6); nothing that scores, drafts, proposes or decides may import the reader
    expect(files.filter(f => !f.includes('__tests__') && /evaluation-report\.js['"]/.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f)).sort()).toEqual(['services/kya/api.js', 'services/kya/governance/rule-card.js']);
  });
  it('the replay without the K4 option returns what it did: no new key, and an option that does nothing changes no answer', async () => {
    const plan = planRun({ runId: simRunIdFor(SEED, ANCHOR), seed: SEED, minutes: 10 });
    const answers = (r) => r.outcomes.map(({ stepId, status, verdict, codes, skipped }) => ({ stepId, status, verdict, codes, skipped }));
    const plain = await replayKyaPlan(plan, { anchorMs: ANCHOR });
    expect(Object.keys(plain)).toEqual(['outcomes', 'audits', 'analyst', 'verifierStatus', 'stores']);
    await expect(replayKyaPlan(plan, { anchorMs: ANCHOR, extend: async () => ({}) })).rejects.toMatchObject({ code: 'extend_needs_k2' });
    expect(answers(await replayKyaPlan(plan, { anchorMs: ANCHOR }))).toEqual(answers(plain));
  }, 60000);
});
