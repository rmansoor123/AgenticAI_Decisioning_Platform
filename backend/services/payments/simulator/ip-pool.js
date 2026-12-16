// backend/services/payments/simulator/ip-pool.js — simulated IPs from reserved shared address space (100.64.0.0/10), in
// sub-ranges disjoint from ATO's (ATO: 100.64/16, 100.96/16, 198.18/16, 198.19/16, 203.0.113/24), so a payments IP equals
// an ATO IP only when the plan deliberately uses ATO infrastructure (ato_linked_spend and its benign shared-egress
// lookalike). One allocator per plan; benign and attack addresses come from the same spans.
import { hashInt } from '../../ato/simulator/rng.js';
import { COUNTRIES } from './catalog.js';

const BLOCKS = Object.freeze({ residential: [100, 72], mobile: [100, 104], vpn: [100, 120], hosting: [100, 121], tor: [100, 122] });
export const IP_SPANS = Object.freeze({ residential: 20000, mobile: 10000, vpn: 2000, hosting: 3000, tor: 254 });

export function ipFor(type, n) {
  const block = BLOCKS[type];
  if (!block) throw new Error(`unknown network type: ${type}`);
  const k = Math.abs(Math.trunc(n));
  return `${block[0]}.${block[1]}.${Math.floor(k / 254) % 256}.${(k % 254) + 1}`;
}
export function networkTypeOf(ip) {
  for (const [type, [a, b]] of Object.entries(BLOCKS)) if (String(ip).startsWith(`${a}.${b}.`)) return type;
  return null;
}
/** The deterministic country of an egress address (VPN, hosting, Tor exits; hotels and roaming use the actor's country). */
export const egressCountry = (ip) => COUNTRIES[hashInt(`egress:${ip}`) % COUNTRIES.length];

export class IpAllocator {
  constructor() { this.byKey = new Map(); this.used = new Set(); }
  ip(type, key) {
    const span = IP_SPANS[type];
    if (!span) throw new Error(`unknown network type: ${type}`);
    const k = `${type}|${key}`;
    if (this.byKey.has(k)) return this.byKey.get(k);
    let n = hashInt(`ip:${k}`) % span;
    for (let tries = 0; this.used.has(ipFor(type, n)); tries++) {
      if (tries >= span) throw new Error(`ip span exhausted: ${type}`);
      n = (n + 1) % span;
    }
    const ip = ipFor(type, n);
    this.used.add(ip);
    this.byKey.set(k, ip);
    return ip;
  }
}
