import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { loadPaymentsChecks, PAYMENTS_FAIRNESS_RATES, PAYMENTS_FAIRNESS_DIMENSIONS } from '../governance/fairness-source.js';
import { PAYMENTS_COVERAGE, PAYMENTS_CONTROLS } from '../governance/coverage-payments.js';
import { paymentsGovernanceExtension } from '../governance/extension.js';
import { paymentsModelCards } from '../model/card.js';
import { STAGING_DIR } from '../model/model-meta.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { FRAMEWORKS } from '../../../agents/core/safety/governance/frameworks.js';
import { PAYMENTS_PACK } from '../policies/payments-pack.js';
import { computeFairness } from '../../../agents/core/safety/governance/fairness.js';

const W = { windowStart: '2026-12-03T00:00:00.000Z', windowEnd: '2026-12-10T00:00:00.000Z' };
async function seeded() {
  const db = fakeQueryDb();
  for (let i = 0; i < 40; i++) {
    const id = `CHK-FAIR${String(i).padStart(3, '0')}`;
    await db.insert('pay_checkouts', 'checkout_id', id, { checkoutId: id, eventId: `PCE-${id}`, ts: `2026-12-0${4 + (i % 5)}T10:00:00.000Z`, buyerId: `BYR-FAIR${'ABCDEFGHIJ'[i % 10]}AAAA`, accountCountry: i % 2 ? 'US' : 'DE', accountCreatedAt: '2025-01-01T00:00:00.000Z', cardType: i % 3 ? 'credit' : 'prepaid', runId: 'PSIM-F', simulated: true });
    if (i % 4 === 0) await db.insert('pay_actions', 'action_id', `PAC-${i}`, { actionId: `PAC-${i}`, checkoutId: id, policyId: 'TS-PAY-3DS', outcome: 'would_have', ts: `2026-12-0${4 + (i % 5)}T10:00:00.000Z` });
    if (i % 10 === 0) await db.insert('pay_actions', 'action_id', `PAD-${i}`, { actionId: `PAD-${i}`, checkoutId: id, policyId: 'TS-PAY-DECLINE', outcome: 'executed', ts: `2026-12-0${4 + (i % 5)}T10:00:00.000Z` });
  }
  // outside the window: must not be read
  await db.insert('pay_checkouts', 'checkout_id', 'CHK-OUT', { checkoutId: 'CHK-OUT', eventId: 'PCE-OUT', ts: '2026-12-11T10:00:00.000Z', buyerId: 'BYR-OUT', accountCountry: 'FR', cardType: 'debit' });
  return db;
}

describe('payments fairness source (ruling 20)', () => {
  it('one check per committed checkout; rates from actions; groups country / card type / account age; nothing published but buckets', async () => {
    const db2 = await seeded();
    const r = await loadPaymentsChecks(() => db2, W);
    expect(r.checks).toHaveLength(40);
    const c = r.checks.find(x => x.wouldBe.includes('three_ds'));
    expect(Object.keys(c.groups).sort()).toEqual(['account_age', 'card_type', 'country']);
    expect(c.groups.account_age).toBe('y1_2');
    expect(r.checks.filter(x => x.effective.includes('decline'))).toHaveLength(4);
    expect(r.checks.filter(x => x.wouldBe.includes('three_ds') && x.effective.includes('three_ds'))).toHaveLength(0);   // would_have is not executed
    expect(PAYMENTS_FAIRNESS_RATES).toEqual(['three_ds', 'decline', 'actioned']);
    const out = computeFairness(r.checks, { rates: PAYMENTS_FAIRNESS_RATES, dimensions: PAYMENTS_FAIRNESS_DIMENSIONS });
    expect(Object.keys(out.dimensions)).toEqual(['country', 'card_type', 'account_age']);
    expect(out.dimensions.country.groups.some(g => g.status === 'ok')).toBe(true);   // 10 distinct accounts, 20 checks per country
    expect(JSON.stringify(out)).not.toMatch(/BYR-|CHK-/);
    expect(db2.calls.filter(x => x.op === 'query').length).toBeGreaterThan(0);
    expect(db2.calls.filter(x => x.op === 'query').every(x => /data->>'ts' >= \? AND data->>'ts' < \?/.test(x.where))).toBe(true);
  });
});

describe('coverage and cards (ruling 21)', () => {
  it('every TS-PAY policy (TS-PAY-MODEL included) and every payments control is mapped: no unmapped_subject', () => {
    const policies = PAYMENTS_PACK.policies.map(p => ({ ...p, version: 1 }));
    expect(policies.length).toBe(5);
    const m = buildCoverageMatrix({ mappings: PAYMENTS_COVERAGE, policies, controls: PAYMENTS_CONTROLS, notes: [] });
    expect(m.errors).toEqual([]);
    for (const p of PAYMENTS_PACK.policies) expect(PAYMENTS_COVERAGE.some(x => x.subject.id === p.policyId)).toBe(true);
    // PCI DSS and network items are unverified and only principal requirement numbers appear in the mapping
    for (const x of PAYMENTS_COVERAGE.flatMap(c => c.items)) {
      const item = FRAMEWORKS.find(f => f.key === x[0]).items.find(i => i.id === x[1]);
      if (x[0] === 'pci_dss' || x[0] === 'card_network_rules') expect(item.verification).toBe('unverified');
    }
  });
  it('the extension offers the payments fairness scope and a model card source', () => {
    expect(paymentsGovernanceExtension.fairnessScope).toMatchObject({ scope: 'payments', rates: PAYMENTS_FAIRNESS_RATES, dimensions: PAYMENTS_FAIRNESS_DIMENSIONS });
    const reg = { get: () => ({ mode: 'shadow' }) };
    const r = paymentsGovernanceExtension.modelCards({ registry: reg, controls: { isKillSwitchOn: () => true } });
    expect(r.cards.length + r.unavailable.length).toBe(1);
    if (r.cards.length) expect(r.cards[0].status).toMatch(/forced/);
  });
  it('the staging card is served with whitelisted keys, forced shadow, and the label noise only through the cards source (A11, A22)', () => {
    const { cards, unavailable } = paymentsModelCards({ dir: STAGING_DIR, policyMode: 'shadow', forcedShadow: true });
    expect(unavailable).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(cards[0].status).toMatch(/forced/);
    expect(cards[0]).toMatchObject({ kind: 'payments_model', policyId: 'TS-PAY-MODEL' });
    expect(cards[0].labelNoise).toBeTypeOf('object');
    expect(cards[0].bandRule).toBeDefined();
    const allowed = new Set(['modelId', 'version', 'type', 'served', 'featuresVersion', 'trainCount', 'valCount', 'testCount', 'calibrationCount', 'trainSeeds', 'valSeeds', 'testSeeds', 'bandSeeds', 'sha256', 'trainedAt', 'mlflowRunId', 'bandRule', 'metrics', 'perPattern', 'leaveOnePatternOut', 'labels', 'labelNoise', 'bands', 'limitations', 'disclosures', 'kind', 'policyId', 'status']);
    expect(Object.keys(cards[0]).filter(k => !allowed.has(k))).toEqual([]);
  });
  it('the card is not copied into any governance record: the fairness and coverage sources never import the card module', async () => {
    const { readFileSync } = await import('fs');
    for (const f of ['fairness-source.js', 'coverage-payments.js']) {
      const src = readFileSync(new URL(`../governance/${f}`, import.meta.url), 'utf8');
      expect(src.length).toBeGreaterThan(100);
      expect(src).not.toMatch(/model\/card|labelNoise|bandRule/);
    }
  });
});
