// backend/services/payments/__tests__/campaign-store.test.js — plan P4 Task 1 (ruling 14): keys only, whitelisted, bounded.
import { describe, it, expect } from 'vitest';
import { CampaignStore, CAMPAIGN_LIMITS, validateCampaign } from '../campaigns/store.js';
import { campaignIdFor, CAMPAIGN_ID_RE } from '../../../agents/core/payment-risk/campaign-ids.js';
import { INFRA_KEY_RE, infraKindOf, INFRA_PREFIXES } from '../../../agents/core/payment-risk/hashing.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const k = (p, c) => `${p}_${c.repeat(24)}`;
const base = () => ({
  campaignId: campaignIdFor(k('pis', 'a')), status: 'ACTIVE', version: 'pay-campaign-v1', keyId: 'abcdabcd',
  members: [{ key: k('pia', 'b'), runId: 'PSIM-C' }, { key: k('pia', 'c'), runId: 'PSIM-C' }, { key: k('pia', 'd'), runId: 'PSIM-C' }],
  infrastructure: [{ kind: 'shipping', key: k('pis', 'a') }], seedKinds: ['shipping'], checkouts: [{ checkoutId: 'CHK-A1', runId: 'PSIM-C' }],
  firstSeenAt: '2026-12-10T10:00:00.000Z', lastSeenAt: '2026-12-10T11:00:00.000Z', detectedAt: '2026-12-10T11:05:00.000Z', updatedAt: '2026-12-10T11:05:00.000Z', simulated: true
});

describe('campaign ids and infrastructure keys', () => {
  it('ids are PCX- + 16 letters A-P, stable, digit-free and never name a pattern', () => {
    const id = campaignIdFor(k('pis', 'a'));
    expect(id).toMatch(CAMPAIGN_ID_RE);
    expect(campaignIdFor(k('pis', 'a'))).toBe(id);
    expect(campaignIdFor(k('pis', 'b'))).not.toBe(id);
    expect(id).not.toMatch(/\d/);
  });
  it('infra keys: one prefix per kind, 24 letters a-p', () => {
    expect(Object.keys(INFRA_PREFIXES)).toEqual(['account', 'card', 'device', 'ip', 'bin', 'shipping']);
    expect(INFRA_KEY_RE.test(k('pid', 'p'))).toBe(true);
    expect(INFRA_KEY_RE.test(k('dvk', 'p'))).toBe(false);          // a stored hash is never an infra key
    expect(INFRA_KEY_RE.test('pid_' + 'q'.repeat(24))).toBe(false);
    expect(infraKindOf(k('pis', 'a'))).toBe('shipping');
    expect(infraKindOf('BYR-ABCDEFGHIJ')).toBeNull();
  });
});

describe('CampaignStore', () => {
  it('upsert keeps whitelisted fields only and derives runIds / runId / memberCount', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    const row = await store.upsert({ ...base(), buyerId: 'BYR-ABCDEFGHIJ', pattern: 'reshipping_ring', extra: 1 });
    expect(Object.keys(row).sort()).toEqual(['campaignId', 'checkoutCount', 'checkouts', 'detectedAt', 'firstSeenAt', 'infrastructure', 'keyId', 'lastSeenAt', 'memberCount', 'members', 'runId', 'runIds', 'seedKinds', 'simulated', 'status', 'updatedAt', 'version']);
    expect(row).toMatchObject({ runIds: ['PSIM-C'], runId: 'PSIM-C', memberCount: 3, checkoutCount: 1 });
    expect(JSON.stringify(await store.get(row.campaignId))).not.toMatch(/BYR-|reshipping|ring/);
  });
  it('refuses raw identity, digits in keys, unknown kinds, bad statuses and oversized lists', () => {
    const bad = (over) => expect(() => validateCampaign({ ...base(), ...over })).toThrow(/campaign_invalid/);
    bad({ members: [{ key: 'BYR-ABCDEFGHIJ', runId: 'PSIM-C' }] });
    bad({ members: [{ key: 'dvk_' + 'a'.repeat(32), runId: 'PSIM-C' }] });
    bad({ infrastructure: [{ kind: 'ip', key: '10.0.0.1' }] });
    bad({ infrastructure: [{ kind: 'asn', key: k('pii', 'a') }] });
    bad({ campaignId: 'PCX-1234' });
    bad({ status: 'OPEN' });
    bad({ status: 'CLOSED' });                                     // CLOSED needs a closedReason
    bad({ members: Array.from({ length: CAMPAIGN_LIMITS.members + 1 }, (_, i) => ({ key: k('pia', 'abcdefghijklmnop'[i % 16]), runId: null })) });
    // the card-number-shaped id is assembled at runtime (the no-PAN scan reads this file)
    bad({ checkouts: [{ checkoutId: ['4111', '1111', '1111', '1111'].join(' '), runId: null }] });
    expect(() => validateCampaign({ ...base(), status: 'CLOSED', closedReason: 'superseded', supersededBy: campaignIdFor(k('pis', 'z')) })).not.toThrow();
  });
  it('listSince bounds the window in the WHERE clause, listSpanningRun reads exhaustively by containment', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    await store.upsert(base());
    const r = await store.listSince({ sinceIso: '2026-12-10T00:00:00.000Z', status: 'ACTIVE' });
    expect(r.campaigns).toHaveLength(1);
    expect(db.calls.some(c => c.table === 'pay_campaigns' && /lastSeenAt/.test(c.where))).toBe(true);
    expect(await store.listSpanningRun('PSIM-C')).toHaveLength(1);
    expect(db.calls.some(c => /@> \?::jsonb/.test(c.where ?? ''))).toBe(true);
    expect(await store.listSpanningRun('PSIM-X')).toHaveLength(0);
  });
  it('detachRun removes only the run\'s members and checkouts', () => {
    const c = { ...base(), members: [{ key: k('pia', 'b'), runId: 'PSIM-C' }, { key: k('pia', 'c'), runId: 'PSIM-K' }, { key: k('pia', 'd'), runId: 'PSIM-K' }] };
    const d = new CampaignStore({ getDb: () => null }).detachRun(c, 'PSIM-C');
    expect(d.members).toHaveLength(2);
    expect(d.checkouts).toEqual([]);
    expect(d.runIds).toEqual(['PSIM-K']);
  });
});
