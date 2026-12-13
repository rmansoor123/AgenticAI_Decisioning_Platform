import { describe, it, expect } from 'vitest';
import { planRun, CAMPAIGN_TYPES } from '../simulator/plan.js';
import { ensureMethodCoverage } from '../simulator/personas.js';
import { ipFor, networkTypeOf, reputationFor } from '../simulator/ip-pool.js';
import { normalizeAuthEvent } from '../../../agents/core/account-security/event-schema.js';
import { cityGeo, haversineKm } from '../../../agents/core/account-security/geo.js';

const COUNTRIES = ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX'];
const SELLERS = Array.from({ length: 30 }, (_, i) => ({ sellerId: `SLR-SIM${String(i).padStart(3, '0')}`, country: COUNTRIES[i % 10] }));
const ANCHOR = Date.parse('2026-12-12T10:00:00.000Z');
const args = (over = {}) => ({ runId: 'SIM-7-20261212T1000', seed: 7, sellers: SELLERS, anchorMs: ANCHOR, minutes: 60, historyDays: 14, ...over });
const plan = planRun(args());
const byId = new Map(plan.events.map(e => [e.eventId, e]));
const labelOf = (type) => plan.labels.filter(l => l.attackType === type);

describe('planRun determinism (R10)', () => {
  it('same seed and inputs -> identical plan; another seed -> different events', () => {
    expect(planRun(args())).toEqual(plan);
    expect(planRun(args({ sellers: [...SELLERS].reverse() }))).toEqual(plan);   // input order does not matter
    expect(planRun(args({ seed: 8 })).events).not.toEqual(plan.events);
  });
  it('F10: ensureMethodCoverage is part of the deterministic definition', () => {
    // identities carry the post-coverage MFA method, so identical plans imply identical coverage; check it directly too.
    const ps = SELLERS.map((s, i) => ({ sellerId: s.sellerId, mfa: i % 2 ? 'sms' : 'totp' }));
    expect(ensureMethodCoverage(ps)).toEqual(ensureMethodCoverage(ps));
    expect(planRun(args()).identities.map(i => i.mfa)).toEqual(plan.identities.map(i => i.mfa));
    expect(new Set(plan.identities.map(i => i.mfa.method ?? 'none'))).toEqual(new Set(['none', 'totp', 'sms', 'push']));
  });
});

describe('event shape', () => {
  it('every event passes the ingestion schema and is tagged (R2)', () => {
    for (const e of plan.events) {
      const n = normalizeAuthEvent(e, { accountField: 'sellerId' });
      expect(n.ok, `${e.eventId} ${n.reason}`).toBe(true);
      expect(e).toMatchObject({ simulated: true, runId: 'SIM-7-20261212T1000', schemaVersion: 1 });
    }
  });
  it('events are time-ordered with unique ids inside the windows, well under the default cap', () => {
    const ids = plan.events.map(e => e.eventId);
    expect(new Set(ids).size).toBe(ids.length);
    for (let i = 1; i < plan.events.length; i++) expect(plan.events[i].ts >= plan.events[i - 1].ts).toBe(true);
    expect(plan.events[0].ts >= new Date(Date.parse(plan.windows.historyFrom) - 10 * 60e3).toISOString()).toBe(true);
    expect(plan.events.at(-1).ts < plan.windows.anchor).toBe(true);
    expect(plan.events.length).toBeGreaterThan(1000);
    expect(plan.events.length).toBeLessThan(20000);
  });
});

describe('per-seller ordering (runner publishes in plan order)', () => {
  it('each seller\'s events are in ts order in the plan', () => {
    const last = new Map();
    for (const e of plan.events) {
      expect(e.ts >= (last.get(e.sellerId) ?? '')).toBe(true);
      last.set(e.sellerId, e.ts);
    }
  });
});

describe('seed robustness (F6)', () => {
  it('labelled attack events never precede liveFrom, for many seeds', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const p = planRun(args({ seed, historyDays: 6, minutes: 30 }));
      const ev = new Map(p.events.map(e => [e.eventId, e]));
      expect(p.skipped).toEqual([]);
      for (const l of p.labels) for (const id of l.eventIds) expect(ev.get(id).ts >= p.windows.liveFrom, `seed ${seed} ${l.attackType}`).toBe(true);
      // benign events may precede historyFrom only by the reset/typo lead-in, never by more than 10 min.
      expect(p.events[0].ts >= new Date(Date.parse(p.windows.historyFrom) - 10 * 60e3).toISOString()).toBe(true);
    }
  });
  it('phishing MFA prompts cannot start before liveFrom (brute force over 400 seeds)', () => {
    let withMfa = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const p = planRun(args({ seed, sellers: SELLERS.slice(0, 8), historyDays: 6, minutes: 30, campaigns: ['phishing'] }));
      const ev = new Map(p.events.map(e => [e.eventId, e]));
      const evs = p.labels[0].eventIds.map(id => ev.get(id));
      if (evs.some(e => e.type === 'MFA_CHALLENGE_ISSUED')) withMfa += 1;
      expect(evs[0].ts >= p.windows.liveFrom, `seed ${seed}`).toBe(true);
    }
    expect(withMfa).toBeGreaterThan(100);   // the case under test really occurs
  });
});

describe('attack campaigns and ground truth (spec §5)', () => {
  it('all five attack types produce labels whose events exist and belong to the labelled seller', () => {
    expect(new Set(plan.labels.map(l => l.attackType))).toEqual(new Set(CAMPAIGN_TYPES));
    expect(plan.skipped).toEqual([]);
    for (const l of plan.labels) {
      expect(l.labelId).toBe(`GT-${l.campaignId}-${l.sellerId}`);
      for (const id of l.eventIds) expect(byId.get(id)?.sellerId).toBe(l.sellerId);
      for (const id of l.eventIds) expect(byId.get(id).ts >= plan.windows.liveFrom).toBe(true);   // attacks happen in the live window
    }
  });
  it('kill-chain stages per attack type', () => {
    for (const t of ['phishing', 'sim_swap', 'mfa_fatigue']) expect(labelOf(t)[0].stagesReached).toEqual(['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT']);
    expect(labelOf('session_hijack')[0].stagesReached).toEqual(['ACCESS', 'CASHOUT_SETUP', 'CASHOUT']);
    const stuffing = labelOf('credential_stuffing');
    expect(stuffing.length).toBeGreaterThanOrEqual(3);
    expect(stuffing.some(l => l.stagesReached.includes('ACCESS'))).toBe(true);
    for (const l of stuffing) {
      const evs = l.eventIds.map(id => byId.get(id));
      expect(evs.filter(e => e.type === 'LOGIN_FAILED').length).toBeGreaterThanOrEqual(3);
      for (const e of evs) expect(['hosting', 'vpn', 'tor']).toContain(networkTypeOf(e.ip));
    }
  });
  it('MFA fatigue: repeated push prompts denied before one approval on a push account', () => {
    const l = labelOf('mfa_fatigue')[0];
    const evs = l.eventIds.map(id => byId.get(id));
    expect(plan.identities.find(i => i.sellerId === l.sellerId).mfa).toMatchObject({ enabled: true, method: 'push' });
    expect(evs.filter(e => e.type === 'MFA_CHALLENGE_ISSUED' && e.mfaMethod === 'push').length).toBeGreaterThanOrEqual(3);
    expect(evs.filter(e => e.type === 'MFA_CHALLENGE_FAILED' && e.outcome === 'denied').length).toBeGreaterThanOrEqual(2);
    expect(evs.filter(e => e.type === 'MFA_CHALLENGE_PASSED')).toHaveLength(1);
  });
  it('SIM swap: phone change and SMS MFA reset through support before the login', () => {
    const types = labelOf('sim_swap')[0].eventIds.map(id => byId.get(id).type);
    expect(types.slice(0, 2)).toEqual(['PHONE_CHANGED', 'MFA_RESET']);
    expect(types).toContain('LOGIN_SUCCESS');
  });
  it('session hijack: attacker events reuse the victim session from another device and IP', () => {
    const l = labelOf('session_hijack')[0];
    const victimLogin = plan.events.find(e => e.type === 'LOGIN_SUCCESS' && e.sessionId === l.sessionIds[0]);
    for (const id of l.eventIds) {
      const e = byId.get(id);
      expect(e.sessionId).toBe(l.sessionIds[0]);
      expect(e.deviceFingerprint).not.toBe(victimLogin.deviceFingerprint);
      expect(e.ip).not.toBe(victimLogin.ip);
    }
  });
});

describe('benign traffic and identities', () => {
  const attacked = new Set(plan.labels.map(l => l.sellerId));
  const labelled = new Set(plan.labels.flatMap(l => l.eventIds));
  it('benign travel stays plausible (<= 700 km/h between consecutive logins)', () => {
    for (const s of SELLERS.filter(x => !attacked.has(x.sellerId))) {
      // Human logins only: a seller's scripted API integration logs in from its server's datacenter, which is not travel.
      const logins = plan.events.filter(e => e.sellerId === s.sellerId && e.type === 'LOGIN_SUCCESS' && e.channel !== 'api');
      for (let i = 1; i < logins.length; i++) {
        const km = haversineKm(cityGeo(logins[i - 1].geo.country, logins[i - 1].geo.city), cityGeo(logins[i].geo.country, logins[i].geo.city));
        const h = Math.max((Date.parse(logins[i].ts) - Date.parse(logins[i - 1].ts)) / 3600e3, 1 / 60);
        expect(km / h).toBeLessThanOrEqual(700);
      }
    }
  });
  it('benign MFA challenges only come from accounts with MFA enabled (R10)', () => {
    const mfaOn = new Set(plan.identities.filter(i => i.mfa.enabled).map(i => i.sellerId));
    for (const e of plan.events.filter(x => x.type.startsWith('MFA_CHALLENGE') && !labelled.has(x.eventId))) expect(mfaOn.has(e.sellerId)).toBe(true);
  });
  it('identities are synthetic and tagged; every email is @example.test', () => {
    expect(plan.identities).toHaveLength(30);
    for (const i of plan.identities) {
      expect(i.email).toMatch(/@example\.test$/);
      expect(i).toMatchObject({ state: 'ACTIVE', runId: 'SIM-7-20261212T1000', simulated: true });
      expect(i.bank.last4).toMatch(/^\d{4}$/);
    }
    for (const e of plan.events.filter(x => x.type === 'EMAIL_CHANGED')) expect(e.change.after).toMatch(/@example\.test$/);
  });
  it('IP reputation covers every event IP with the right network type', () => {
    const ips = new Set(plan.events.map(e => e.ip).filter(Boolean));
    expect(new Set(plan.ipReputation.map(r => r.ip))).toEqual(ips);
    for (const r of plan.ipReputation) expect(r.networkType).toBe(networkTypeOf(r.ip));
  });
});

describe('building blocks', () => {
  it('ip pool ranges and deterministic reputation', () => {
    expect(ipFor('tor', 5)).toBe('203.0.113.6');
    expect(ipFor('hosting', 300)).toBe('198.19.1.47');
    expect(networkTypeOf('100.64.3.4')).toBe('residential');
    expect(networkTypeOf('8.8.8.8')).toBeNull();
    expect(reputationFor('198.19.1.47')).toEqual(reputationFor('198.19.1.47'));
    const r = reputationFor('203.0.113.6');
    expect(r).toMatchObject({ networkType: 'tor', asn: 'AS64504', source: 'simulated' });
    expect(r.abuseScore).toBeGreaterThanOrEqual(80);
  });
  it('ensureMethodCoverage guarantees every MFA method when there are >= 4 accounts', () => {
    const ps = Array.from({ length: 5 }, (_, i) => ({ sellerId: `S${i}`, mfa: 'totp' }));
    expect(new Set(ensureMethodCoverage(ps).map(p => p.mfa))).toEqual(new Set(['none', 'totp', 'sms', 'push']));
    expect(ps.every(p => p.mfa === 'totp')).toBe(true);   // input not mutated
  });
  it('validates its arguments', () => {
    expect(() => planRun(args({ minutes: 10 }))).toThrow(/minutes/);
    // M3: bait and diversity need at least 6 days of history (conference days anchor-5/-4, chores from anchor-3).
    expect(() => planRun(args({ historyDays: 5 }))).toThrow(/historyDays must be an integer 6-30/);
    expect(() => planRun(args({ historyDays: 0 }))).toThrow(/historyDays/);
    expect(planRun(args({ historyDays: 6 })).labels.length).toBeGreaterThan(0);
    expect(() => planRun(args({ campaigns: ['phishing', 'botnet'] }))).toThrow(/unknown campaign/);
    expect(() => planRun(args({ sellers: SELLERS.slice(0, 5) }))).toThrow(/at least 8 sellers/);
    expect(() => planRun(args({ runId: 'bad run' }))).toThrow(/runId/);
    expect(planRun(args({ sellers: SELLERS.slice(0, 3), campaigns: [] })).labels).toEqual([]);
  });
});
