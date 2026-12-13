// Task 8 fix round 1 (controller ruling): no identifier, range or vocabulary in emitted events may separate attacker
// from benign. Ground truth lives only in plan.labels; every emitted field must be producible by benign traffic too.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { planRun, CAMPAIGN_TYPES } from '../simulator/plan.js';
import { ATTACK_USER_AGENTS, ATTACKER_CITIES } from '../simulator/personas.js';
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
    for (const seed of [7, 11, 23]) {
      const { attack, benign } = split(seed === 7 ? plan : planRun(args({ seed })));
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
  it('every event IP lies in its type\'s shared span, and attacker /24s are not exclusive', () => {
    for (const e of plan.events.filter(x => x.ip)) expect(ipIndexOf(e.ip)).toBeLessThan(IP_SPANS[networkTypeOf(e.ip)]);
    const ben = new Set(benign.filter(e => e.ip).map(e => prefix24(e.ip)));
    expect(attack.filter(e => e.ip).some(e => ben.has(prefix24(e.ip)))).toBe(true);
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
      const p = planRun(args({ seed, historyDays: 0, minutes: 30 }));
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
    const p = planRun(args({ sellers: ids.map(sellerId => ({ sellerId, country: 'US' })), campaigns: [], historyDays: 1 }));
    expect(p.sellers).toEqual([...ids].sort());
    expect(p.sellers).toEqual(['SLR-A1', 'SLR-B2', 'SLR-_x', 'SLR-a2', 'SLR-b1']);
  });
});
