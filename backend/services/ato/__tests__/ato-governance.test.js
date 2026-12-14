// Plan ATO-4 rulings 18-19 / R5: ATO fairness uses the phase e bucketing and minimum cells with step-up / lock rates;
// the ATO audit is a separate scope; coverage maps every ATO policy (no unmapped subject) with identifiers verified or
// marked unverified; the ato-risk-v1 model card comes from the committed model_card.json (whitelisted fields).
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { computeFairness, FAIRNESS_CONFIG } from '../../../agents/core/safety/governance/fairness.js';
import { FairnessStore, summarizeAudit } from '../../../agents/core/safety/governance/fairness-store.js';
import { FRAMEWORKS, VERIFICATION } from '../../../agents/core/safety/governance/frameworks.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE } from '../../../agents/core/safety/governance/coverage-core.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE } from '../../trust-safety/governance/coverage-marketplace.js';
import { MARKETPLACE_PACK } from '../../trust-safety/policies/marketplace-pack.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { ATO_POLICIES, ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ATO_CONTROLS, ATO_COVERAGE, ATO_NOTES } from '../governance/coverage-ato.js';
import { loadAtoChecks, ATO_FAIRNESS_RATES } from '../governance/fairness-source.js';
import { atoModelCards } from '../model/card.js';
import { MODEL_CARD_URL } from '../model/model-meta.js';
import { atoGovernanceExtension } from '../governance/extension.js';

const W = { windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z' };

describe('fairness with configured rates and array actions', () => {
  const check = (sellerId, country, wouldBe, effective = []) => ({ sellerId, at: '2026-12-10T00:00:00.000Z', wouldBe, effective, policyByRate: { step_up: ATO_POLICY_IDS.STEP_UP, lock: ATO_POLICY_IDS.LOCK }, policyId: ATO_POLICY_IDS.STEP_UP, groups: { language: 'en', country, account_age: 'y2_plus' } });
  it('step-up and lock rates per group, minimum cells honoured, alerts name the ATO policy', () => {
    const checks = [];
    for (let i = 0; i < 50; i++) checks.push(check(`US-${i % 8}`, 'US', i < 5 ? ['step_up'] : []));   // the largest group: the reference
    for (let i = 0; i < 40; i++) checks.push(check(`DE-${i % 8}`, 'DE', i < 16 ? ['step_up', 'lock'] : []));
    for (let i = 0; i < 10; i++) checks.push(check(`FR-${i}`, 'FR', ['step_up']));   // < 20 checks: insufficient
    const r = computeFairness(checks, { rates: ATO_FAIRNESS_RATES });
    const de = r.dimensions.country.groups.find(g => g.key === 'DE');
    expect(de.rates.wouldBe).toEqual({ step_up: 0.4, lock: 0.4, actioned: 0.4 });
    expect(r.dimensions.country.groups.find(g => g.key === 'FR')).toEqual({ key: 'FR', status: 'insufficient_data' });
    const alert = r.alerts.find(a => a.dimension === 'country' && a.group === 'DE' && a.rate === 'lock');
    expect(alert).toMatchObject({ kind: 'reference_zero', contributingPolicies: [{ policyId: 'TS-ATO-LOCK' }] });
    expect(r.alerts.find(a => a.group === 'DE' && a.rate === 'step_up').contributingPolicies).toEqual([{ policyId: 'TS-ATO-STEP-UP' }]);
  });
  it('the default (no rates) output is unchanged for scalar checks', () => {
    const scalar = Array.from({ length: 30 }, (_, i) => ({ sellerId: `S${i % 6}`, wouldBe: i % 3 ? 'allow' : 'block', effective: 'allow', policyId: 'TS-X', groups: { language: 'en', country: 'US', account_age: 'y1_2' } }));
    const r = computeFairness(scalar);
    expect(r.config).toEqual(FAIRNESS_CONFIG);
    expect(Object.keys(r.dimensions.country.groups[0].rates.wouldBe)).toEqual(['flag', 'escalate', 'block', 'actioned']);
  });
});

describe('fairness store scope', () => {
  it('stores and lists by scope; rows without a scope are marketplace', async () => {
    const db = fakeQueryDb();
    const s = new FairnessStore({ getDb: () => db });
    const result = { config: {}, totals: {}, dimensions: {}, alerts: [] };
    await s.record({ ...W, windowDays: 7, result, source: {}, actor: 'a' });
    const ato = await s.record({ ...W, windowDays: 7, result, source: {}, actor: 'a', scope: 'ato' });
    expect((await s.latest({ scope: 'ato' })).auditId).toBe(ato.auditId);
    expect((await s.latest({ scope: 'marketplace' })).scope).toBeUndefined();
    expect((await s.list({ scope: 'marketplace' })).every(a => (a.scope ?? 'marketplace') === 'marketplace')).toBe(true);
    // D-m4: the list view shows the scope; an unscoped list holds both.
    expect((await s.list()).map(a => summarizeAudit(a).scope).sort()).toEqual(['ato', 'marketplace']);
  });
});

describe('loadAtoChecks', () => {
  it('one check per scored step-up-eligible event in the window, action sets from ato_actions, groups from sellers, ts-bounded reads', async () => {
    const db = fakeQueryDb();
    await db.insert('sellers', 'seller_id', 'SLR-1', { sellerId: 'SLR-1', country: 'DE', createdAt: '2024-01-01T00:00:00.000Z' });
    const ev = (id, type, ts, scored = true) => db.insert('auth_events', 'event_id', id, { eventId: id, sellerId: 'SLR-1', type, ts, score: scored ? { value: 40, band: 'grey' } : null });
    await ev('AEV-1', 'LOGIN_SUCCESS', '2026-12-06T00:00:00.000Z');
    await ev('AEV-2', 'BANK_CHANGED', '2026-12-07T00:00:00.000Z');
    await ev('AEV-3', 'MFA_CHALLENGE_ISSUED', '2026-12-07T00:00:00.000Z', false);
    await ev('AEV-4', 'LOGIN_SUCCESS', '2026-11-01T00:00:00.000Z');   // outside the window
    await db.insert('ato_actions', 'action_id', 'ACT-1', { actionId: 'ACT-1', eventId: 'AEV-2', policyId: ATO_POLICY_IDS.STEP_UP, action: 'STEP_UP', outcome: 'would_have', ts: '2026-12-07T00:00:00.000Z' });
    await db.insert('ato_actions', 'action_id', 'ACT-2', { actionId: 'ACT-2', eventId: 'AEV-2', policyId: ATO_POLICY_IDS.LOCK, action: 'LOCK', outcome: 'would_have', ts: '2026-12-07T00:00:00.000Z' });
    const { checks, source } = await loadAtoChecks(() => db, W);
    expect(checks.map(c => [c.at, c.wouldBe, c.effective])).toEqual([['2026-12-06T00:00:00.000Z', [], []], ['2026-12-07T00:00:00.000Z', ['lock', 'step_up'], []]]);
    expect(checks[0].groups).toEqual({ language: 'de', country: 'DE', account_age: 'y2_plus' });
    expect(source).toMatchObject({ events: 2, actions: 2, sellersMissing: 0, truncated: false });
    for (const c of db.calls.filter(x => x.op === 'query')) expect(c.where).toMatch(/data->>'ts' >= \? AND data->>'ts' < \?/);
  });
});

describe('final fix minor 10: actioned attribution follows the policy actually recorded', () => {
  it('lock-only checks name TS-ATO-LOCK for the actioned rate on both bases (not the step-up default)', async () => {
    const db = fakeQueryDb();
    let n = 0;
    const add = async (sellerId, country, lock) => {
      const id = `AEV-F${n++}`;
      const ts = `2026-12-0${6 + (n % 4)}T00:00:00.000Z`;
      if (n <= 1 || !(await db.getById('sellers', 'seller_id', sellerId))) await db.insert('sellers', 'seller_id', sellerId, { sellerId, country, createdAt: '2024-01-01T00:00:00.000Z' });
      await db.insert('auth_events', 'event_id', id, { eventId: id, sellerId, type: 'LOGIN_SUCCESS', ts, score: { value: 60, band: 'grey' } });
      if (lock) await db.insert('ato_actions', 'action_id', `ACT-${id}`, { actionId: `ACT-${id}`, eventId: id, policyId: ATO_POLICY_IDS.LOCK, action: 'LOCK', outcome: 'case_opened', ts });
    };
    for (let i = 0; i < 40; i++) await add(`SLR-US-${i % 8}`, 'US', false);
    for (let i = 0; i < 25; i++) await add(`SLR-DE-${i % 5}`, 'DE', i < 10);
    const { checks } = await loadAtoChecks(() => db, W);
    const r = computeFairness(checks, { rates: ATO_FAIRNESS_RATES });
    for (const basis of ['wouldBe', 'effective']) {
      const alert = r.alerts.find(a => a.dimension === 'country' && a.group === 'DE' && a.rate === 'actioned' && a.basis === basis);
      expect(alert, basis).toBeTruthy();
      expect(alert.contributingPolicies, basis).toEqual([{ policyId: 'TS-ATO-LOCK' }]);
    }
    // the default (scalar, no policyByBasis) attribution is unchanged
    const plain = checks.map(({ policyByBasis, ...c }) => c);
    expect(computeFairness(plain, { rates: ATO_FAIRNESS_RATES }).alerts.find(a => a.group === 'DE' && a.rate === 'actioned').contributingPolicies).toEqual([{ policyId: 'TS-ATO-STEP-UP' }]);
  });
});

describe('coverage', () => {
  const policies = [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies, ...ATO_POLICIES];
  const m = buildCoverageMatrix({ mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE, ...ATO_COVERAGE], policies, controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS, ...ATO_CONTROLS], notes: ATO_NOTES });
  it('every ATO policy and control is mapped; no unknown item; the two catalogues exist with valid verification', () => {
    expect(m.errors).toEqual([]);
    for (const p of ATO_POLICIES) expect(m.subjects.find(s => s.id === p.policyId).items.length, p.policyId).toBeGreaterThan(0);
    for (const k of ['mitre_attack', 'nist_sp_800_63b']) {
      const f = FRAMEWORKS.find(x => x.key === k);
      expect(f, k).toBeTruthy();
      for (const i of f.items) expect(VERIFICATION).toContain(i.verification);
      expect(f.source.note || f.source.url).toBeTruthy();
    }
  });
  it('identifiers default to unverified (no source in the repository; ruling 19)', () => {
    const attack = FRAMEWORKS.find(x => x.key === 'mitre_attack');
    for (const k of ['mitre_attack', 'nist_sp_800_63b']) {
      const f = FRAMEWORKS.find(x => x.key === k);
      expect(f.items.length).toBeGreaterThan(0);
      expect(f.items.filter(i => i.verification !== 'unverified').map(i => i.id)).toEqual([]);
      expect(f.source.url).toBeUndefined();
    }
    expect(attack.items.map(i => i.id)).toEqual(expect.arrayContaining(['T1078', 'T1110.004', 'T1566', 'T1621', 'T1539', 'T1657']));
  });
});

describe('ato-risk-v1 model card', () => {
  it('reads whitelisted fields of the committed card', () => {
    const { cards, unavailable } = atoModelCards();
    expect(unavailable).toEqual([]);
    expect(cards[0]).toMatchObject({ kind: 'ato_model', modelId: 'ato-risk-v1', status: 'SHADOW (TS-ATO-MODEL)', artifacts: { modelCard: true } });
    expect(cards[0].details.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cards[0].limitations.length).toBeGreaterThan(0);
  });
  it('a missing or malformed card is reported, never thrown', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'card-'));
    const bad = path.join(dir, 'model_card.json');
    writeFileSync(bad, '[1,2]');
    expect(atoModelCards({ url: bad })).toEqual({ cards: [], unavailable: [{ kind: 'ato_model', reason: 'model card unreadable' }] });
    expect(atoModelCards({ url: path.join(dir, 'nope.json') }).unavailable).toHaveLength(1);
  });
});

describe('ato-risk-v1 model card (binding: no overstated capability)', () => {
  const committed = JSON.parse(readFileSync(MODEL_CARD_URL, 'utf8'));
  it('carries the trainer limitations verbatim and in full, and the leave-one-type-out results', () => {
    const [card] = atoModelCards().cards;
    expect(card.limitations).toEqual(committed.limitations);
    expect(card.limitations.join(' ')).toMatch(/simulated traffic only/);
    expect(card.limitations.join(' ')).toMatch(/leaveOneTypeOut/);
    expect(card.metrics.leaveOneTypeOut.credential_stuffing.auc).toBe(committed.leaveOneTypeOut.credential_stuffing.auc);
    expect(card.metrics.leaveOneTypeOut.credential_stuffing.auc).toBeLessThan(0.6);
    expect(card.metrics.perAttackType.phishing.eventRecallHigh).toBe(committed.testPerAttackType.phishing.eventRecallHigh);
  });
  it('a long or oversized limitation is never cut (no silent shortening of a caveat)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'card-'));
    const f = path.join(dir, 'model_card.json');
    const long = `${'x'.repeat(450)} end`;
    writeFileSync(f, JSON.stringify({ modelId: 'ato-risk-v1', limitations: [long] }));
    expect(atoModelCards({ url: f }).cards[0].limitations).toEqual([long]);
  });
  it('no limitation is dropped past 20 items; a nested metric object keeps its structure and a non-numeric leaf survives', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'card-'));
    const f = path.join(dir, 'model_card.json');
    const lim = Array.from({ length: 25 }, (_, i) => `limitation ${i}`);
    writeFileSync(f, JSON.stringify({ modelId: 'ato-risk-v1', limitations: lim, leaveOneTypeOut: { phishing: { auc: 0.9, note: 'coarse', byFold: { a: { auc: 0.8 } } } } }));
    const [card] = atoModelCards({ url: f }).cards;
    expect(card.limitations).toEqual(lim);
    expect(card.metrics.leaveOneTypeOut).toEqual({ phishing: { auc: 0.9, note: 'coarse', byFold: { a: { auc: 0.8 } } } });
    writeFileSync(f, JSON.stringify({ modelId: 'ato-risk-v1', leaveOneTypeOut: { x: { a: { b: { c: { d: { e: 1 } } } } } } }));
    expect(atoModelCards({ url: f }).unavailable).toHaveLength(1);
  });
  it('final fix minor 6: the served card keeps notes (the highFrom=96 mass-point caveat, in full) and bandRule (greyFrom floored from 2)', () => {
    const [card] = atoModelCards().cards;
    expect(card.notes).toEqual(committed.notes);
    expect(card.notes.join(' ')).toMatch(/highFrom=96 sits on a mass point/);
    expect(card.metrics.bandRule).toEqual(committed.bandRule);
    expect(card.metrics.bandRule).toMatchObject({ greyFloor: 10, greyPicked: 2 });
    const dir = mkdtempSync(path.join(tmpdir(), 'card-'));
    const f = path.join(dir, 'model_card.json');
    writeFileSync(f, JSON.stringify({ modelId: 'ato-risk-v1', notes: [`${'n'.repeat(450)} end`, 7] }));
    const [bare] = atoModelCards({ url: f }).cards;
    expect(bare.notes).toEqual([`${'n'.repeat(450)} end`, '7']);   // never cut
    expect(bare.metrics.bandRule).toBeNull();
  });
  it('the status reflects the TS-ATO-MODEL mode given by the caller (D-m5); an unknown mode is not invented', () => {
    expect(atoModelCards().cards[0].status).toBe('SHADOW (TS-ATO-MODEL)');
    expect(atoModelCards({ policyMode: 'flag' }).cards[0].status).toBe('FLAG (TS-ATO-MODEL)');
    expect(atoModelCards({ policyMode: 'bogus' }).cards[0].status).toBe('UNKNOWN (TS-ATO-MODEL)');
  });
});

describe('governance extension (D-m11: injected, trust-safety never imports services/ato)', () => {
  it('exposes coverage, controls, notes, the fairness scope and a model-card source', async () => {
    expect(atoGovernanceExtension.coverage).toBe(ATO_COVERAGE);
    expect(atoGovernanceExtension.controls).toBe(ATO_CONTROLS);
    expect(atoGovernanceExtension.notes).toBe(ATO_NOTES);
    expect(atoGovernanceExtension.fairnessScope).toMatchObject({ scope: 'ato', rates: ATO_FAIRNESS_RATES, load: loadAtoChecks });
    const reg = { get: (id) => (id === 'TS-ATO-MODEL' ? { mode: 'flag' } : null) };
    const off = { isKillSwitchOn: () => false };
    expect(atoGovernanceExtension.modelCards({ registry: reg, controls: off }).cards[0]).toMatchObject({ kind: 'ato_model', status: 'FLAG (TS-ATO-MODEL)' });
    // effective mode: kill switch on, controls missing or unreadable -> SHADOW (forced), whatever the registry says
    for (const controls of [{ isKillSwitchOn: () => true }, undefined, {}, { isKillSwitchOn: () => { throw new Error('x'); } }]) expect(atoGovernanceExtension.modelCards({ registry: reg, controls }).cards[0].status).toBe('SHADOW (forced) (TS-ATO-MODEL)');
    expect(atoGovernanceExtension.modelCards({ registry: { get: () => null }, controls: off }).cards[0].status).toBe('UNKNOWN (TS-ATO-MODEL)');
  });
});

describe('fairness CLI composition root', () => {
  it('registers the ATO scope, so --scope ato is accepted and --scope nope is not', async () => {
    const { main } = await import('../governance/fairness-cli.js');
    const { resetGovernanceExtensions } = await import('../../trust-safety/governance/extensions.js');
    resetGovernanceExtensions();
    const deps = { initDb: async () => {}, backendType: () => 'postgres', getDb: () => fakeQueryDb(), log: () => {} };
    await expect(main(['n', 'c', '--scope', 'nope'], deps)).rejects.toThrow(/marketplace\|ato/);
    expect(await main(['n', 'c', '--scope', 'ato', '--dry-run', '--end', '2026-12-12'], deps)).toBe(0);
    resetGovernanceExtensions();
  });
});
