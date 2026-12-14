// Plan ATO-4 rulings 13-14, 22: pure clustering on keyed edges. Takeovers sharing a payout account or a device cluster;
// a stuffing burst from anonymising IPs clusters; benign sharing without a seed rule does not; ids are ACX- and stable;
// nothing names the simulator's vocabulary; runId only for single-run, all-simulated campaigns.
// Amendment C-F-S2: the id derives from the EARLIEST-SEEN seed (first-seen time, then key), not the smallest key.
import { describe, it, expect } from 'vitest';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { edgesFromEvents, aggregateEdges, sharedInfraRows, detectCampaigns, campaignIdFor, seedAccounts } from '../campaigns/detect.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { CAMPAIGN_ID_RE } from '../constants.js';

const h = createInfraHasher('k'.repeat(32));
const T0 = Date.parse('2026-12-12T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const NOW = at(120);
const e = (sellerId, type, min, over = {}) => ({ eventId: `E-${sellerId}-${type}-${min}`, sellerId, type, ts: at(min), ip: '198.51.100.1', asn: 'AS9', networkType: 'residential', deviceKey: null, bankKey: null, runId: 'SIM-9', simulated: true, ...over });
const run = (events, now = NOW) => {
  const { edges, accountIdOf, runOf } = edgesFromEvents(events, { hasher: h, accountField: 'sellerId' });
  const rows = sharedInfraRows(aggregateEdges(edges), { sinceIso: new Date(Date.parse(now) - 7 * 86400000).toISOString(), maxShare: CAMPAIGN_CONFIG.graph.maxShare });
  return detectCampaigns(rows, { config: CAMPAIGN_CONFIG, nowIso: now, accountIdOf, runOf });
};
const mule = h.key('bank', 'btok_mule');
const dev = h.key('device', 'fp:atk');

describe('detectCampaigns', () => {
  it('a ring (one device, one mule account, three accounts) is one campaign with every member and both seeds', () => {
    const ev = ['V1', 'V2', 'V3'].flatMap((s, i) => [
      e(s, 'LOGIN_SUCCESS', i * 12, { ip: `198.51.100.${i + 10}`, deviceKey: dev }),
      e(s, 'BANK_CHANGED', i * 12 + 3, { bankKey: mule }), e(s, 'PAYOUT_REQUESTED', i * 12 + 6, { bankKey: mule })
    ]);
    const [c, ...rest] = run(ev);
    expect(rest).toEqual([]);
    expect(c.campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(c.members).toEqual(['V1', 'V2', 'V3']);
    expect(c.seedKinds).toEqual(['bank', 'device']);
    expect(c.infrastructure.map(i => i.key).sort()).toEqual([mule, dev].sort());
    expect(c.links).toEqual(expect.arrayContaining([{ member: 'V1', key: mule }, { member: 'V3', key: dev }]));
    expect(c).toMatchObject({ runId: 'SIM-9', simulated: true, firstSeenAt: at(0), lastSeenAt: at(30), unresolvedMembers: 0 });
    expect(run([...ev].reverse())[0].campaignId).toBe(c.campaignId);   // order-independent, stable
    // C-F-S2: the device seed was seen first (login at minute 0, the bank change at minute 3), though 'bank:' sorts first
    expect(dev > mule).toBe(true);
    expect(c.campaignId).toBe(campaignIdFor(dev));
  });
  it('C-F-S2: a cluster that later gains a lower-sorting seed keeps its id (the earliest-seen seed names it)', () => {
    const lateBank = h.key('bank', 'btok_late');
    const devOnly = [e('V1', 'LOGIN_SUCCESS', 0, { deviceKey: dev }), e('V2', 'LOGIN_SUCCESS', 5, { deviceKey: dev })];
    const [first] = run(devOnly);
    expect(first.campaignId).toBe(campaignIdFor(dev));
    const grown = [...devOnly, e('V2', 'BANK_CHANGED', 40, { bankKey: lateBank }), e('V3', 'BANK_CHANGED', 45, { bankKey: lateBank })];
    expect(lateBank < dev).toBe(true);
    const [after, ...rest] = run(grown);
    expect(rest).toEqual([]);
    expect(after.members).toEqual(['V1', 'V2', 'V3']);
    expect(after.campaignId).toBe(first.campaignId);
  });
  it('C-F-S2: first-seen comes from the edge\'s first time (graph rows carry `first`), not its latest refresh', () => {
    const k1 = h.key('account', 'A1');
    const k2 = h.key('account', 'A2');
    const rows = [
      // the device was first used at minute 0 but refreshed at minute 100; the bank appeared at minute 50
      { infra: dev, kind: 'device', net: null, users: [{ account: k1, edge: 'login', ts: at(100), first: at(0) }, { account: k2, edge: 'login', ts: at(100), first: at(1) }] },
      { infra: mule, kind: 'bank', net: null, users: [{ account: k1, edge: 'bank', ts: at(50), first: at(50) }, { account: k2, edge: 'bank', ts: at(51), first: at(51) }] }
    ];
    const [c] = detectCampaigns(rows, { config: CAMPAIGN_CONFIG, nowIso: NOW, accountIdOf: new Map([[k1, 'A1'], [k2, 'A2']]) });
    expect(c.campaignId).toBe(campaignIdFor(dev));
    expect(c).toMatchObject({ firstSeenAt: at(0), lastSeenAt: at(100) });
  });
  it('fix 1: a seed is dated by when its rule first held (the minAccounts-th first-seen account), not by its oldest edge', () => {
    // device campaign {V1, V2} named at t=100; V3 later adopts V2's payout account, which V2 has used since t=0
    const pay = h.key('bank', 'btok_v2_own');
    const base = [e('V2', 'PAYOUT_REQUESTED', 0, { bankKey: pay }), e('V1', 'LOGIN_SUCCESS', 95, { deviceKey: dev }), e('V2', 'LOGIN_SUCCESS', 100, { deviceKey: dev })];
    const [before] = run(base, at(300));
    expect(before.campaignId).toBe(campaignIdFor(dev));
    expect(before.seedKinds).toEqual(['device']);
    const [after, ...rest] = run([...base, e('V3', 'BANK_CHANGED', 200, { bankKey: pay })], at(300));
    expect(rest).toEqual([]);
    expect(after.seedKinds).toEqual(['bank', 'device']);
    expect(after.members).toEqual(['V1', 'V2', 'V3']);
    expect(after.campaignId).toBe(before.campaignId);   // the payout account's rule first held at t=200, after the device's (t=100)
    expect(after.firstSeenAt).toBe(at(0));              // first activity is still reported
  });
  it('stuffing: 4 accounts failing from one vpn IP within the hour cluster; residential failures and successes-only do not', () => {
    const vpn = (s, m) => e(s, 'LOGIN_FAILED', 60 + m, { ip: '203.0.113.50', networkType: 'vpn' });
    expect(run(['S1', 'S2', 'S3', 'S4'].map((s, i) => vpn(s, i)))[0].members).toEqual(['S1', 'S2', 'S3', 'S4']);
    expect(run(['S1', 'S2', 'S3', 'S4'].map((s, i) => e(s, 'LOGIN_FAILED', 60 + i, { ip: '198.51.100.99' })))).toEqual([]);
    expect(run(['B1', 'B2', 'B3'].map((s, i) => e(s, 'LOGIN_SUCCESS', 60 + i, { ip: '203.0.113.60', networkType: 'vpn' })))).toEqual([]);
  });
  it('windows: an ip burst older than an hour no longer seeds; a bank seed holds for 7 days', () => {
    expect(run(['S1', 'S2', 'S3'].map((s, i) => e(s, 'LOGIN_FAILED', i, { ip: '203.0.113.50', networkType: 'tor' })), at(200))).toEqual([]);
    expect(run([e('B1', 'BANK_CHANGED', 0, { bankKey: mule }), e('B2', 'PAYOUT_REQUESTED', 5000, { bankKey: mule })], at(6000))).toHaveLength(1);
  });
  it('blocked events, asn sharing and over-shared infrastructure never seed', () => {
    expect(run([e('B1', 'BANK_CHANGED', 0, { bankKey: mule, blocked: 'account_recovering' }), e('B2', 'BANK_CHANGED', 1, { bankKey: mule })])).toEqual([]);
    expect(run(Array.from({ length: 9 }, (_, i) => e(`A${i}`, 'LOGIN_FAILED', 60 + i, { ip: `203.0.113.${i + 1}`, networkType: 'hosting' })))).toEqual([]);   // one asn, no shared ip
    const crowd = Array.from({ length: 51 }, (_, i) => e(`C${i}`, 'LOGIN_SUCCESS', 60, { deviceKey: dev }));
    expect(run(crowd)).toEqual([]);   // shared by more than maxShare accounts: not a campaign signal
  });
  it('seedAccounts: a report-only kind never seeds; the seed window bounds the qualifying users', () => {
    const k = (n) => h.key('account', `A${n}`);
    const asnRow = { infra: h.key('asn', 'AS9'), kind: 'asn', net: 'hosting', users: Array.from({ length: 9 }, (_, i) => ({ account: k(i), edge: 'fail', ts: at(110) })) };
    expect(seedAccounts(asnRow, CAMPAIGN_CONFIG, Date.parse(NOW))).toBeNull();
    const devRow = { infra: dev, kind: 'device', net: null, users: [{ account: k(1), edge: 'login', ts: at(110) }, { account: k(2), edge: 'login', ts: at(110) }] };
    expect([...seedAccounts(devRow, CAMPAIGN_CONFIG, Date.parse(NOW))].sort()).toEqual([k(1), k(2)].sort());
    expect(seedAccounts(devRow, CAMPAIGN_CONFIG, Date.parse(NOW) + 2 * 86400000)).toBeNull();
  });
  it('mixed runs or a real account: no runId, not simulated; runIds lists every member run', () => {
    const [c] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule, runId: 'SIM-OTHER' })]);
    expect(c).toMatchObject({ runId: null, simulated: true });
    expect(c.runIds).toEqual(['SIM-9', 'SIM-OTHER']);
    const [d] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule, simulated: false, runId: null })]);
    expect(d).toMatchObject({ runId: null, simulated: false });
    expect(d.runIds).toEqual(['SIM-9']);
  });
  it('final fix minor 5: the store keeps the detector\'s runId semantics (single run, all simulated) instead of runIds[0]', async () => {
    const { CampaignStore } = await import('../campaigns/store.js');
    const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    const [single] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule })]);
    const [mixed] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule, simulated: false, runId: null })]);
    const [twoRuns] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule, runId: 'SIM-OTHER' })]);
    for (const c of [single, mixed, twoRuns]) {
      const stored = await store.upsert({ ...c, status: 'ACTIVE', detectedAt: NOW, updatedAt: NOW });
      expect(stored.runId, JSON.stringify(c.runIds)).toBe(c.runId);
    }
    expect(single.runId).toBe('SIM-9');
    expect((await store.upsert({ ...mixed, runId: 'SIM-9', status: 'ACTIVE', detectedAt: NOW, updatedAt: NOW })).runId).toBeNull();   // derived, not trusted
  });
  it('label wall: campaign rows carry no simulator vocabulary and no raw values', () => {
    const [c] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule })]);
    expect(JSON.stringify(c)).not.toMatch(/CMP-|GT-|phishing|sim_swap|session_hijack|mfa_fatigue|credential_stuffing|takeover|ring|btok_|198\.51|fp:/i);
  });
});
