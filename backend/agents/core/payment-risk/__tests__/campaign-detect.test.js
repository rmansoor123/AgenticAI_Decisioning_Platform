import { describe, it, expect } from 'vitest';
import { edgesOf, aggregateEdges, sharedInfraRows, detectCampaigns, GRAPH_KINDS } from '../campaign-detect.js';
import { CAMPAIGN_ID_RE, campaignIdFor } from '../campaign-ids.js';

const key = (p, c) => `${p}_${c.repeat(24)}`;
const graph = { maxShare: 50, minMembers: 3, maxMembers: 200, activeHours: 24, seeds: { shipping: { windowDays: 30, minAccounts: 3 }, device: { windowDays: 7, minAccounts: 3 }, card: { windowDays: 30, minAccounts: 3 } }, reportOnly: ['ip'] };
const NOW = '2026-12-10T12:00:00.000Z';
const at = (h) => new Date(Date.parse(NOW) - h * 3600e3).toISOString();
// defaults: every account has its own card, device and shipping address; all share one IP (report-only kind)
const row = (acct, { ship, dev, card, ip = 'q', h = 1, run = 'PSIM-R', id } = {}) => ({ ts: at(h), checkoutId: id ?? `CHK-${acct}${h}`, runId: run, simulated: true, keys: { account: key('pia', acct), card: key('pic', card ?? acct), device: key('pid', dev ?? acct), ip: key('pii', ip), shipping: key('pis', ship ?? acct), bin: key('pib', 'b') } });

function run(rows) {
  const agg = aggregateEdges(edgesOf(rows));
  const shared = sharedInfraRows(agg, { sinceIso: at(30 * 24), maxShare: graph.maxShare });
  const runOfAccount = new Map(rows.map(r => [r.keys.account, { runId: r.runId, simulated: r.simulated }]));
  const checkoutsOfAccount = new Map();
  for (const r of rows) { const l = checkoutsOfAccount.get(r.keys.account) ?? []; l.push({ checkoutId: r.checkoutId, runId: r.runId }); checkoutsOfAccount.set(r.keys.account, l); }
  return detectCampaigns(shared, { graph, nowIso: NOW, keyId: 'abcdabcd', version: 'pay-campaign-v1', accountsInWindow: new Set(runOfAccount.keys()), runOfAccount, checkoutsOfAccount });
}

describe('campaign detection (plan P4 ruling 13)', () => {
  it('three accounts shipping to one drop form one ACTIVE campaign named by that seed; bin is never an edge kind', () => {
    expect(GRAPH_KINDS).toEqual(['card', 'device', 'ip', 'shipping']);
    const cs = run([row('a', { ship: 'd', h: 3 }), row('b', { ship: 'd', h: 2 }), row('c', { ship: 'd', h: 1 }), row('e'), row('f')]);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'ACTIVE', seedKinds: ['shipping'] });
    expect(cs[0]).not.toHaveProperty('memberCount');   // derived by the store, not by detection
    expect(cs[0].campaignId).toBe(campaignIdFor(key('pis', 'd')));
    expect(cs[0].campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(cs[0].members.map(m => m.key).sort()).toEqual([key('pia', 'a'), key('pia', 'b'), key('pia', 'c')]);
    expect(cs[0].infrastructure).toEqual([{ kind: 'shipping', key: key('pis', 'd') }]);
  });
  it('two accounts sharing a card (a household) is no seed; an IP shared by many is reported only', () => {
    expect(run([row('a', { card: 'h' }), row('b', { card: 'h' })])).toEqual([]);
    expect(run([row('a', { ip: 'n' }), row('b', { ip: 'n' }), row('c', { ip: 'n' }), row('d', { ip: 'n' })])).toEqual([]);
  });
  it('seeds union; the id follows the seed whose rule held first, so a later seed with older edges never renames it', () => {
    // device x: g used it 100 h ago (older than every shipping edge) but the device rule only held at h's use 1 h ago;
    // the shipping rule held at c's use 3 h ago, so shipping keeps naming the campaign
    const base = [row('a', { ship: 'd', h: 5 }), row('b', { ship: 'd', h: 4 }), row('c', { ship: 'd', h: 3 })];
    const id1 = run(base)[0].campaignId;
    const more = [...base, row('a', { dev: 'x', h: 2 }), row('g', { dev: 'x', h: 100 }), row('h', { dev: 'x', h: 1 })];
    const cs = run(more);
    expect(cs).toHaveLength(1);
    expect(cs[0].campaignId).toBe(id1);
    expect(cs[0].seedKinds).toEqual(['device', 'shipping']);
  });
  it('a device seed needs its accounts inside 7 days; a campaign last seen > 24 h ago is CLOSED stale', () => {
    expect(run([row('a', { dev: 'x', h: 9 * 24 }), row('b', { dev: 'x', h: 1 }), row('c', { dev: 'x', h: 2 })])).toEqual([]);
    const old = run([row('a', { ship: 'd', h: 50 }), row('b', { ship: 'd', h: 49 }), row('c', { ship: 'd', h: 48 })]);
    expect(old[0]).toMatchObject({ status: 'CLOSED', closedReason: 'stale' });
  });
  it('rows carry keys only: no buyer id, raw value or pattern vocabulary', () => {
    const cs = run([row('a', { ship: 'd' }), row('b', { ship: 'd' }), row('c', { ship: 'd' })]);
    expect(JSON.stringify(cs)).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_|ring|card_testing|reshipping/);
  });
});
