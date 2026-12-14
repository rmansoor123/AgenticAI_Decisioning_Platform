// Task 8 fix round 1 (controller ruling): no identifier, range or vocabulary in emitted events may separate attacker
// from benign. Ground truth lives only in plan.labels; every emitted field must be producible by benign traffic too.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { planRun, CAMPAIGN_TYPES, ALL_CAMPAIGN_TYPES } from '../simulator/plan.js';
import { ATTACK_USER_AGENTS, ATTACKER_CITIES, USER_AGENTS, ensureMethodCoverage } from '../simulator/personas.js';
import { IpAllocator, IP_SPANS, ipIndexOf, networkTypeOf } from '../simulator/ip-pool.js';

const SIM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../simulator');
const COUNTRIES = ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX'];
const SELLERS = Array.from({ length: 30 }, (_, i) => ({ sellerId: `SLR-SIM${String(i).padStart(3, '0')}`, country: COUNTRIES[i % 10] }));
const ANCHOR = Date.parse('2026-12-12T10:00:00.000Z');
const args = (over = {}) => ({ runId: 'SIM-7-20261212T1000', seed: 7, sellers: SELLERS, anchorMs: ANCHOR, minutes: 60, historyDays: 14, ...over });

function split(plan) {
  const labelled = new Set(plan.labels.flatMap(l => l.eventIds));
  return { attack: plan.events.filter(e => labelled.has(e.eventId)), benign: plan.events.filter(e => !labelled.has(e.eventId)) };
}
const plan = planRun(args());
const { attack, benign } = split(plan);
const seqOf = (sid) => Number(String(sid).split('-').at(-1));
const prefix24 = (ip) => ip.split('.').slice(0, 3).join('.');
const values = (evs, f) => new Set(evs.map(f).filter(v => v != null));

describe('I1: session ids carry no generation order', () => {
  it('session numbers follow login time, so attacker sessions interleave with benign ones', () => {
    const logins = plan.events.filter(e => e.type === 'LOGIN_SUCCESS');
    for (let i = 1; i < logins.length; i++) expect(seqOf(logins[i].sessionId)).toBeGreaterThan(seqOf(logins[i - 1].sessionId));
    for (const e of plan.events.filter(x => x.sessionId)) expect(e.sessionId).toMatch(/^SES-SIM-7-20261212T1000-\d{5}$/);
    for (const p of [plan, planRun(args({ seed: 11 })), planRun(args({ seed: 23 }))]) {
      const atk = new Set(p.labels.flatMap(l => l.sessionIds).map(seqOf));
      const ben = p.events.filter(e => e.type === 'LOGIN_SUCCESS').map(e => seqOf(e.sessionId)).filter(s => !atk.has(s));
      expect(atk.size).toBeGreaterThan(0);
      expect(Math.min(...atk)).toBeLessThan(Math.max(...ben));      // not all-higher
      expect(Math.max(...atk)).toBeGreaterThan(Math.min(...ben));   // not all-lower
    }
  });
  it('label sessionIds point at sessions that exist in the events', () => {
    const sids = new Set(plan.events.map(e => e.sessionId).filter(Boolean));
    for (const l of plan.labels) for (const s of l.sessionIds) expect(sids.has(s)).toBe(true);
  });
});

describe('I2: no ground-truth token in any emitted field', () => {
  it('serialized events never contain campaign ids, label ids, attack type names or attacker markers', () => {
    const tokens = [...plan.campaigns.map(c => c.campaignId), ...plan.labels.map(l => l.labelId), ...CAMPAIGN_TYPES, 'atk', 'CMP-', 'GT-'];
    expect(plan.campaigns.length).toBe(5);
    for (const e of plan.events) {
      const s = JSON.stringify(e).toLowerCase();
      for (const t of tokens) expect(s.includes(t.toLowerCase()), `${e.eventId} contains ${t}`).toBe(false);
    }
  });
  it('one opaque fingerprint format for every device', () => {
    for (const e of plan.events.filter(x => x.deviceFingerprint != null)) expect(e.deviceFingerprint).toMatch(/^fp:[0-9a-f]{24}$/);
  });
  it('every value attackers emit is also emitted by benign traffic (vocabulary and ranges), for several seeds', () => {
    for (const seed of [7, 11, 23, 'ring']) {
      const { attack, benign } = split(seed === 7 ? plan : seed === 'ring' ? planRun(args({ campaigns: ALL_CAMPAIGN_TYPES })) : planRun(args({ seed })));
      for (const f of [e => e.type, e => e.channel, e => e.outcome, e => e.mfaMethod, e => e.change?.field, e => e.userAgent, e => e.geo && `${e.geo.country}:${e.geo.city}`, e => networkTypeOf(e.ip)]) {
        const b = values(benign, f);
        for (const v of values(attack, f)) expect(b.has(v), `attacker-only value ${v}`).toBe(true);
      }
      const amounts = (evs) => evs.filter(e => e.type === 'PAYOUT_REQUESTED').map(e => e.amount);
      const [bLo, bHi] = [Math.min(...amounts(benign)), Math.max(...amounts(benign))];
      for (const a of amounts(attack)) { expect(a).toBeGreaterThanOrEqual(bLo); expect(a).toBeLessThanOrEqual(bHi); }
      const phones = (evs) => evs.filter(e => e.type === 'PHONE_CHANGED').map(e => e.change.after);
      for (const p of [...phones(attack), ...phones(benign)]) expect(p).toMatch(/^\+1-555-\d{4}$/);
      const emails = (evs) => evs.filter(e => e.type === 'EMAIL_CHANGED').map(e => e.change.after);
      for (const m of [...emails(attack), ...emails(benign)]) expect(m).toMatch(/^[a-z0-9-]+\.[0-9a-f]{6}@example\.test$/);
    }
  });
});

describe('IP allocation is role-free', () => {
  it('one shared allocator over the same ranges: deterministic per key, distinct keys never collide', () => {
    const a = new IpAllocator();
    const b = new IpAllocator();
    expect(a.ip('vpn', 'k1')).toBe(b.ip('vpn', 'k1'));
    expect(a.ip('vpn', 'k1')).toBe(a.ip('vpn', 'k1'));
    const ips = Array.from({ length: 300 }, (_, i) => a.ip('tor', `t${i % 200}`));
    expect(new Set(ips).size).toBe(200);
    for (const ip of ips) expect(networkTypeOf(ip)).toBe('tor');
  });
  it('every event IP lies in its type\'s shared span, and non-Tor attacker ranges are not exclusive (T1)', () => {
    for (const e of plan.events.filter(x => x.ip)) expect(ipIndexOf(e.ip)).toBeLessThan(IP_SPANS[networkTypeOf(e.ip)]);
    // Tor is one /24 by construction (it would make an overlap check tautological), so it is excluded here.
    const nonTor = (evs) => evs.filter(e => e.ip && networkTypeOf(e.ip) !== 'tor');
    const ben = new Set(nonTor(benign).map(e => prefix24(e.ip)));
    expect(nonTor(attack).some(e => ben.has(prefix24(e.ip)))).toBe(true);
    // Per type: attacker indices are neither all above nor all below the benign indices of that type.
    for (const type of new Set(nonTor(attack).map(e => networkTypeOf(e.ip)))) {
      const idx = (evs) => evs.filter(e => networkTypeOf(e.ip) === type).map(e => ipIndexOf(e.ip));
      const a = idx(nonTor(attack));
      const b = idx(nonTor(benign));
      expect(b.length, type).toBeGreaterThan(0);
      expect(Math.min(...a) <= Math.max(...b) && Math.max(...a) >= Math.min(...b), type).toBe(true);
    }
  });
  it('the simulator only allocates IPs through the shared allocator', () => {
    for (const f of ['plan.js', 'benign.js', 'campaigns.js']) expect(readFileSync(path.join(SIM, f), 'utf8')).not.toMatch(/\bipFor\s*\(/);
  });
});

describe('attacker cities and user agents also appear in benign traffic', () => {
  it('every attacker UA string and city is used by benign events in a default-size run', () => {
    const uas = values(benign, e => e.userAgent);
    for (const ua of ATTACK_USER_AGENTS) expect(uas.has(ua), ua).toBe(true);
    const cities = values(benign, e => e.geo && `${e.geo.country}:${e.geo.city}`);
    for (const [c, n] of ATTACKER_CITIES) expect(cities.has(`${c}:${n}`), `${c}:${n}`).toBe(true);
  });
});

describe('benign kill-chain bait (false-positive bait)', () => {
  it('legitimate email, phone and bank changes (bank later followed by a payout) from known devices, for several seeds', () => {
    for (const seed of [7, 8, 9]) {
      const p = seed === 7 ? plan : planRun(args({ seed }));
      const { benign: ben } = split(p);
      const seen = new Map();   // sellerId -> fingerprints used before
      const known = [];
      for (const e of ben) {
        if (['EMAIL_CHANGED', 'PHONE_CHANGED', 'BANK_CHANGED'].includes(e.type) && e.channel !== 'support') known.push(seen.get(e.sellerId)?.has(e.deviceFingerprint) === true);
        if (e.type === 'LOGIN_SUCCESS') seen.set(e.sellerId, new Set([...(seen.get(e.sellerId) || []), e.deviceFingerprint]));
      }
      for (const t of ['EMAIL_CHANGED', 'PHONE_CHANGED', 'BANK_CHANGED', 'MFA_RESET']) expect(ben.some(e => e.type === t), `seed ${seed} ${t}`).toBe(true);
      expect(known.length).toBeGreaterThan(0);
      expect(known.every(Boolean)).toBe(true);
      const bankThenPayout = ben.some(b => b.type === 'BANK_CHANGED' && ben.some(x => x.type === 'PAYOUT_REQUESTED' && x.sellerId === b.sellerId && x.ts > b.ts));
      expect(bankThenPayout, `seed ${seed}`).toBe(true);
    }
  });
});

describe('hijack victim login stays inside the live window', () => {
  it('victim MFA prompts never precede liveFrom (seeds 1-12)', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const p = planRun(args({ seed, historyDays: 6, minutes: 30 }));
      const l = p.labels.find(x => x.attackType === 'session_hijack');
      const login = p.events.find(e => e.type === 'LOGIN_SUCCESS' && e.sessionId === l.sessionIds[0]);
      const t = Date.parse(login.ts);
      const prompts = p.events.filter(e => e.sellerId === l.sellerId && e.type.startsWith('MFA_CHALLENGE') && e.deviceFingerprint === login.deviceFingerprint && Date.parse(e.ts) >= t - 5 * 60e3 && e.ts <= login.ts);
      for (const e of [login, ...prompts]) expect(e.ts >= p.windows.liveFrom, `seed ${seed}`).toBe(true);
      expect(t - 20e3 >= Date.parse(p.windows.liveFrom), `seed ${seed}`).toBe(true);
    }
  });
});

describe('seller ordering is locale-independent', () => {
  it('sorts seller ids by code point', () => {
    const ids = ['SLR-b1', 'SLR-A1', 'SLR-a2', 'SLR-B2', 'SLR-_x'];
    const p = planRun(args({ sellers: ids.map(sellerId => ({ sellerId, country: 'US' })), campaigns: [], historyDays: 6 }));
    expect(p.sellers).toEqual([...ids].sort());
    expect(p.sellers).toEqual(['SLR-A1', 'SLR-B2', 'SLR-_x', 'SLR-a2', 'SLR-b1']);
  });
});

// Fix round 2 (re-review N1, M1-M3): joint values, not only marginals, must occur in benign traffic.
const city = (e) => (e.geo ? `${e.geo.country}:${e.geo.city}` : 'none');
const net = (e) => networkTypeOf(e.ip) ?? 'none';
const JOINTS = {
  'userAgent|channel': (e) => `${e.userAgent}|${e.channel}`,
  'userAgent|network': (e) => `${e.userAgent}|${net(e)}`,
  'city|network|channel': (e) => `${city(e)}|${net(e)}|${e.channel}`
};
// Realistic attacker tendencies allowed to stay attacker-only (one line of justification each). Keep tiny.
const SIGNAL_WHITELIST = new Set([]);

describe('joint values (N1)', () => {
  for (const seed of [7, 11, 23, 'ring']) {
    it(`every attacker (UA, channel), (UA, network) and (city, network, channel) occurs in benign traffic (seed ${seed})`, () => {
      const { attack: a, benign: b } = split(seed === 7 ? plan : seed === 'ring' ? planRun(args({ campaigns: ALL_CAMPAIGN_TYPES })) : planRun(args({ seed })));
      for (const [name, f] of Object.entries(JOINTS)) {
        const seen = new Set(b.map(f));
        const only = [...new Set(a.map(f))].filter(v => !seen.has(v) && !SIGNAL_WHITELIST.has(`${name}:${v}`));
        expect(only, name).toEqual([]);
      }
    });
    it(`no rule "attack UA AND (channel != api OR network != hosting)" catches > 40% of attacker device events (seed ${seed})`, () => {
      const { attack: a } = split(seed === 7 ? plan : seed === 'ring' ? planRun(args({ campaigns: ALL_CAMPAIGN_TYPES })) : planRun(args({ seed })));
      const devices = a.filter(e => e.deviceFingerprint);
      const tool = new Set(ATTACK_USER_AGENTS);
      const caught = devices.filter(e => tool.has(e.userAgent) && (e.channel !== 'api' || net(e) !== 'hosting'));
      expect(devices.length).toBeGreaterThan(20);
      expect(caught.length / devices.length).toBeLessThanOrEqual(0.4);
    });
  }
  it('browser-based attackers use the common browser pool, never an attacker-only UA', () => {
    const browser = new Set(USER_AGENTS);
    for (const l of plan.labels.filter(x => ['phishing', 'session_hijack', 'mfa_fatigue'].includes(x.attackType))) {
      for (const id of l.eventIds) {
        const e = plan.events.find(x => x.eventId === id);
        if (e.userAgent) expect(browser.has(e.userAgent), `${l.attackType} ${e.userAgent}`).toBe(true);
      }
    }
  });
});

describe('benign MFA method switches (M1)', () => {
  it('some benign MFA resets switch the account to a different method', () => {
    const initial = new Map(plan.identities.map(i => [i.sellerId, i.mfa.method]));
    const switches = benign.filter(e => e.type === 'MFA_RESET' && e.change.after.method !== initial.get(e.sellerId));
    expect(switches.length).toBeGreaterThan(0);
    // later benign MFA prompts of a switched seller use the new method
    const s = switches[0];
    const later = benign.filter(e => e.sellerId === s.sellerId && e.type === 'MFA_CHALLENGE_ISSUED' && e.ts > s.ts);
    for (const e of later.slice(0, 1)) expect(e.mfaMethod).toBe(s.change.after.method);
  });
});

describe('bait guaranteed in small runs (M2)', () => {
  it('8 sellers, seeds 1-6: benign MFA_RESET, EMAIL/PHONE/BANK_CHANGED and a later payout after the bank change', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const p = planRun(args({ seed, sellers: SELLERS.slice(0, 8) }));
      const { benign: b } = split(p);
      for (const t of ['MFA_RESET', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'BANK_CHANGED']) expect(b.some(e => e.type === t), `seed ${seed} ${t}`).toBe(true);
      expect(b.some(x => x.type === 'BANK_CHANGED' && b.some(y => y.type === 'PAYOUT_REQUESTED' && y.sellerId === x.sellerId && y.ts > x.ts)), `seed ${seed}`).toBe(true);
    }
  });
});

// Fix round 3 (re-review N2): every MFA prompt uses the method the account has at that moment (ruling 11), for both roles,
// after benign switches/re-enrolments and after an attack's own MFA reset.
describe('MFA prompts follow the method in force (N2)', () => {
  const runs = [
    ...Array.from({ length: 20 }, (_, i) => args({ seed: 100 + i })),
    ...Array.from({ length: 20 }, (_, i) => args({ seed: 200 + i, sellers: SELLERS.slice(0, 8), historyDays: 6, minutes: 30 }))
  ];
  it('replaying identities + MFA_RESET events, every prompt and MFA login matches the current method (40 runs)', () => {
    let prompts = 0;
    let switched = 0;
    for (const a of runs) {
      const p = planRun(a);
      const current = new Map(p.identities.map(i => [i.sellerId, i.mfa.method ?? 'none']));
      for (const e of p.events) {
        if (e.type === 'MFA_RESET') {
          if (e.change.after.method !== current.get(e.sellerId)) switched += 1;
          current.set(e.sellerId, e.change.after.method);
        } else if (e.type.startsWith('MFA_CHALLENGE') || (e.type === 'LOGIN_SUCCESS' && e.mfaMethod != null)) {
          prompts += 1;
          expect(e.mfaMethod, `seed ${a.seed} ${e.eventId} ${e.type}`).toBe(current.get(e.sellerId));
        }
        if (e.type === 'MFA_CHALLENGE_FAILED' && e.outcome === 'denied') expect(e.mfaMethod, `${e.eventId} denied`).toBe('push');
      }
      // the attack sequences still hold: fatigue = repeated denied pushes then one pass; SIM swap targets an sms account when one is free
      const fatigue = p.labels.find(l => l.attackType === 'mfa_fatigue');
      expect(fatigue, `seed ${a.seed}`).toBeTruthy();
      const evs = fatigue.eventIds.map(id => p.events.find(e => e.eventId === id));
      expect(evs.filter(e => e.type === 'MFA_CHALLENGE_ISSUED' && e.mfaMethod === 'push').length).toBeGreaterThanOrEqual(3);
      expect(evs.filter(e => e.type === 'MFA_CHALLENGE_FAILED' && e.outcome === 'denied').length).toBeGreaterThanOrEqual(2);
      expect(evs.filter(e => e.type === 'MFA_CHALLENGE_PASSED')).toHaveLength(1);
      expect(p.skipped).toEqual([]);
    }
    expect(prompts).toBeGreaterThan(1000);
    expect(switched).toBeGreaterThan(20);   // switches really happen (benign chores/random, fatigue push -> totp)
  });
  it('with >= 8 accounts two use push, so a benign switch cannot leave fatigue without a target', () => {
    const ps = Array.from({ length: 8 }, (_, i) => ({ sellerId: `S${i}`, mfa: i === 0 ? 'push' : 'totp' }));
    const out = ensureMethodCoverage(ps);
    expect(out.filter(p => p.mfa === 'push').length).toBeGreaterThanOrEqual(2);
    expect(new Set(out.map(p => p.mfa))).toEqual(new Set(['none', 'totp', 'sms', 'push']));
    expect(ensureMethodCoverage(ps.slice(0, 5)).filter(p => p.mfa === 'push')).toHaveLength(1);   // below 8: unchanged rule
  });
});
