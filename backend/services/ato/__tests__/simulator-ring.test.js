// Plan ATO-4 rulings 16, 22: an opt-in multi-account takeover (one actor, one mule payout account) and benign
// shared-business-account and shared-device baits. Defaults are unchanged (every seeded plan, calibration report and test
// stays valid); nothing emitted names the campaign, the attack type or the role.
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { planRun, CAMPAIGN_TYPES, ALL_CAMPAIGN_TYPES, RING_CAMPAIGN, OPT_IN_CAMPAIGN_TYPES } from '../simulator/plan.js';
import { GroundTruthStore, ATTACK_TYPES, ALL_ATTACK_TYPES } from '../simulator/ground-truth-store.js';
import { createStepUpResponder } from '../simulator/step-up-responder.js';
import { parseOptions } from '../simulator/cli.js';
import { planFor } from '../../../evaluation/ato/datasets.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const DEFAULT_PLAN_SHA256 = 'c5f445923e47e16c97ba04659206b6526e2ff3bf64f2fd9992661808d04b927a';
const sellers = Array.from({ length: 30 }, (_, i) => ({ sellerId: `SLR-OPT${String(i).padStart(3, '0')}`, country: ['US', 'UK', 'DE', 'FR', 'JP'][i % 5] }));
const args = (over = {}) => ({ runId: 'SIM-7-OPTIN', seed: 7, sellers, anchorMs: Date.parse('2026-12-12T10:00:00.000Z'), minutes: 60, historyDays: 14, ...over });
const ring = planRun(args({ campaigns: ALL_CAMPAIGN_TYPES }));
const ringLabels = ring.labels.filter(l => l.attackType === RING_CAMPAIGN);
const byId = new Map(ring.events.map(e => [e.eventId, e]));

describe('defaults are unchanged', () => {
  it('the five default campaigns and the default plan are byte-identical to before ATO-4', () => {
    expect(CAMPAIGN_TYPES).toEqual(['credential_stuffing', 'phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue']);
    expect(ATTACK_TYPES).toEqual(CAMPAIGN_TYPES);
    expect(OPT_IN_CAMPAIGN_TYPES).toEqual(['takeover_ring']);
    expect(ALL_CAMPAIGN_TYPES).toEqual([...CAMPAIGN_TYPES, 'takeover_ring']);
    expect(ALL_ATTACK_TYPES).toEqual(ALL_CAMPAIGN_TYPES);
    expect(createHash('sha256').update(JSON.stringify(planRun(args()))).digest('hex')).toBe(DEFAULT_PLAN_SHA256);
    expect(planRun(args()).labels.some(l => l.attackType === RING_CAMPAIGN)).toBe(false);
  });
  it('the CLI default stays the five; takeover_ring is accepted when named', () => {
    const now = Date.parse('2026-12-12T10:00:00.000Z');
    expect(parseOptions({ seed: '7' }, now).campaigns).toEqual([...CAMPAIGN_TYPES]);
    expect(parseOptions({ seed: '7', campaigns: 'takeover_ring' }, now).campaigns).toEqual(['takeover_ring']);
    expect(() => parseOptions({ seed: '7', campaigns: 'nope' }, now)).toThrow(/unknown campaign/);
  });
  it('planFor keeps the five by default and takes a campaigns option', () => {
    expect(planFor(5).labels.some(l => l.attackType === RING_CAMPAIGN)).toBe(false);
    expect(planFor(5, { campaigns: ALL_CAMPAIGN_TYPES }).labels.filter(l => l.attackType === RING_CAMPAIGN).length).toBeGreaterThanOrEqual(2);
  });
});

describe('takeover_ring', () => {
  it('three victims, one shared campaign id, staggered 12 minutes apart, inside the live window', () => {
    expect(ringLabels).toHaveLength(3);
    expect(new Set(ringLabels.map(l => l.campaignId)).size).toBe(1);
    const starts = ringLabels.map(l => byId.get(l.eventIds.find(id => byId.get(id).type === 'LOGIN_SUCCESS')).ts).sort();
    for (let i = 1; i < starts.length; i++) expect(Date.parse(starts[i]) - Date.parse(starts[i - 1])).toBe(12 * 60000);
    for (const l of ringLabels) for (const id of l.eventIds) expect(byId.get(id).ts >= ring.windows.liveFrom).toBe(true);
    for (const l of ringLabels) expect(l.stagesReached).toEqual(['ACCESS', 'CASHOUT_SETUP', 'CASHOUT']);
  });
  it('every victim moves its payout account to ONE mule account; the attacker device is shared; IPs differ', () => {
    const banks = ringLabels.map(l => byId.get(l.eventIds.find(id => byId.get(id).type === 'BANK_CHANGED')).change.after.token);
    expect(new Set(banks).size).toBe(1);
    expect(ring.identities.some(i => i.bank.token === banks[0])).toBe(false);   // nobody owned it before
    const logins = ringLabels.map(l => byId.get(l.eventIds.find(id => byId.get(id).type === 'LOGIN_SUCCESS')));
    expect(new Set(logins.map(e => e.deviceFingerprint)).size).toBe(1);
    expect(new Set(logins.map(e => e.ip)).size).toBe(3);
    expect(logins.every(e => e.deviceFingerprint.match(/^fp:[0-9a-f]{24}$/))).toBe(true);
  });
  it('bait: two benign accounts share one payout account (the second adopts the first one\'s during history)', () => {
    const labelled = new Set(ring.labels.flatMap(l => l.eventIds));
    const initial = new Map(ring.identities.map(i => [i.bank.token, i.sellerId]));
    const adopt = ring.events.filter(e => e.type === 'BANK_CHANGED' && !labelled.has(e.eventId) && initial.has(e.change.after.token) && initial.get(e.change.after.token) !== e.sellerId);
    expect(adopt).toHaveLength(1);
    expect(adopt[0].ts < ring.windows.liveFrom).toBe(true);
    expect(adopt[0].sessionId).toBeTruthy();
    const ringSellers = new Set(ringLabels.map(l => l.sellerId));
    expect(ringSellers.has(adopt[0].sellerId)).toBe(false);
    expect(ringSellers.has(initial.get(adopt[0].change.after.token))).toBe(false);
  });
  it('bait (A-S1): a benign device is shared by two accounts outside the ring, so a device seed is not attacker-only', () => {
    const labelled = new Set(ring.labels.flatMap(l => l.eventIds));
    const attackDevices = new Set(ring.events.filter(e => labelled.has(e.eventId)).map(e => e.deviceFingerprint));
    const sellersOf = new Map();
    for (const e of ring.events) if (e.deviceFingerprint && !labelled.has(e.eventId)) sellersOf.set(e.deviceFingerprint, new Set([...(sellersOf.get(e.deviceFingerprint) ?? []), e.sellerId]));
    const shared = [...sellersOf].filter(([fp, s]) => s.size >= 2 && !attackDevices.has(fp));
    expect(shared.length).toBeGreaterThanOrEqual(1);
    const ringSellers = new Set(ringLabels.map(l => l.sellerId));
    for (const [, s] of shared) for (const id of s) expect(ringSellers.has(id)).toBe(false);
    // the same two accounts also share the payout account (one small business)
    const [, pair] = shared[0];
    const banks = ring.events.filter(e => e.type === 'BANK_CHANGED' && pair.has(e.sellerId) && !labelled.has(e.eventId));
    expect(banks.length).toBeGreaterThanOrEqual(1);
  });
  it('Task 9 review fix 2: the second account uses the shared device again INSIDE the live window (device-seed precision is exercised)', () => {
    for (const seed of [7, 9001, 401]) {
      const p = planRun(args({ seed, campaigns: ALL_CAMPAIGN_TYPES }));
      const labelled = new Set(p.labels.flatMap(l => l.eventIds));
      const initial = new Map(p.identities.map(i => [i.bank.token, i.sellerId]));
      const adopt = p.events.find(e => e.type === 'BANK_CHANGED' && !labelled.has(e.eventId) && initial.has(e.change.after.token) && initial.get(e.change.after.token) !== e.sellerId);
      const owner = initial.get(adopt.change.after.token);
      const ownerDevices = new Set(p.events.filter(e => e.sellerId === owner && e.deviceFingerprint).map(e => e.deviceFingerprint));
      const live = p.events.filter(e => e.sellerId === adopt.sellerId && e.type === 'LOGIN_SUCCESS' && ownerDevices.has(e.deviceFingerprint) && e.ts >= p.windows.liveFrom && e.ts <= p.windows.anchor);
      expect(live.length, `seed ${seed}`).toBe(1);
      expect(labelled.has(live[0].eventId)).toBe(false);
    }
  });
  it('with only one free account the ring is skipped (never a one-victim "ring")', () => {
    const p = planRun(args({ sellers: sellers.slice(0, 8), campaigns: ALL_CAMPAIGN_TYPES }));
    const n = p.labels.filter(l => l.attackType === RING_CAMPAIGN).length;
    expect(n === 0 || n >= 2).toBe(true);
    if (n === 0) expect(p.skipped.map(s => s.type)).toContain(RING_CAMPAIGN);
  });
  it('a live window under 33 minutes skips the ring (A-m2), so no ring event lands after the anchor', () => {
    for (const seed of [7, 9001]) {
      const p = planRun(args({ seed, minutes: 30, campaigns: ALL_CAMPAIGN_TYPES }));
      expect(p.skipped.find(s => s.type === RING_CAMPAIGN)?.reason).toBe('window_too_short');
      expect(p.labels.some(l => l.attackType === RING_CAMPAIGN)).toBe(false);
    }
    const ok = planRun(args({ minutes: 33, campaigns: ALL_CAMPAIGN_TYPES }));
    for (const l of ok.labels.filter(x => x.attackType === RING_CAMPAIGN)) for (const id of l.eventIds) expect(ok.events.find(e => e.eventId === id).ts <= ok.windows.anchor).toBe(true);
  });
  it('label wall: no emitted field names the ring, the attack type, the campaign or the label', () => {
    const tokens = ['takeover', 'ring', 'mule', 'CMP-', 'GT-', ...ring.campaigns.map(c => c.campaignId), ...ring.labels.map(l => l.labelId)];
    for (const e of ring.events) {
      const s = JSON.stringify(e).toLowerCase();
      for (const t of tokens) expect(s.includes(t.toLowerCase()), `${e.eventId} contains ${t}`).toBe(false);
    }
  });
  it('the ground-truth store accepts the ring type and still rejects unknown types', async () => {
    const gt = new GroundTruthStore({ getDb: () => fakeQueryDb() });
    await expect(gt.record({ ...ringLabels[0] })).resolves.toMatchObject({ attackType: RING_CAMPAIGN });
    await expect(gt.record({ ...ringLabels[0], labelId: 'GT-X', attackType: 'nope' })).rejects.toMatchObject({ code: 'invalid_label' });
  });
  it('the step-up responder answers a ring attacker like a phisher (fails about 90%)', () => {
    const r = createStepUpResponder({ labels: ringLabels, seed: 3 });
    const id = ringLabels[0].eventIds[0];
    const outcomes = Array.from({ length: 400 }, (_, i) => r.respond({ challengeId: `CH-${i}`, eventId: id, method: 'totp' }).outcome);
    const passRate = outcomes.filter(o => o === 'PASSED').length / outcomes.length;
    expect(passRate).toBeGreaterThan(0.04);
    expect(passRate).toBeLessThan(0.16);
  });
});
