// backend/services/ato/simulator/ip-pool.js
/** Simulated IPs from reserved ranges per network type (plan ATO-1 ruling 14) and their deterministic reputation:
 *  the same IP always gets the same row, so runs can share ip_reputation rows. ASNs from the documentation range. */
import { hashInt } from './rng.js';

const BLOCKS = Object.freeze({ residential: [100, 64], mobile: [100, 96], vpn: [198, 18], hosting: [198, 19] });
const TOR_PREFIX = '203.0.113.';
const ASN = Object.freeze({ residential: 'AS64500', mobile: 'AS64501', vpn: 'AS64502', hosting: 'AS64503', tor: 'AS64504' });
const ABUSE = Object.freeze({ residential: [0, 15], mobile: [0, 20], vpn: [30, 60], hosting: [40, 80], tor: [80, 100] });

export function ipFor(networkType, n) {
  const k = Math.abs(Math.trunc(n));
  if (networkType === 'tor') return `${TOR_PREFIX}${(k % 254) + 1}`;
  const block = BLOCKS[networkType];
  if (!block) throw new Error(`unknown network type: ${networkType}`);
  return `${block[0]}.${block[1]}.${Math.floor(k / 254) % 256}.${(k % 254) + 1}`;
}

export function networkTypeOf(ip) {
  if (typeof ip !== 'string') return null;
  if (ip.startsWith(TOR_PREFIX)) return 'tor';
  for (const [type, [a, b]] of Object.entries(BLOCKS)) if (ip.startsWith(`${a}.${b}.`)) return type;
  return null;
}

export function reputationFor(ip) {
  const type = networkTypeOf(ip);
  if (!type) return null;
  const [lo, hi] = ABUSE[type];
  return { ip, asn: ASN[type], networkType: type, abuseScore: lo + (hashInt(`abuse:${ip}`) % (hi - lo + 1)), source: 'simulated' };
}

/** Shared index span per network type. Attacker and benign addresses are drawn from the same span by the same
 *  allocator, so the address itself never encodes role (fix round 1, IP allocation ruling); only the network TYPE —
 *  a real signal exposed through ip_reputation — differs by choice of type. */
export const IP_SPANS = Object.freeze({ residential: 20000, mobile: 10000, vpn: 3000, hosting: 5000, tor: 254 });

/** Inverse of ipFor: the allocation index of a simulated IP (null outside the reserved ranges). */
export function ipIndexOf(ip) {
  const type = networkTypeOf(ip);
  if (!type) return null;
  const o = ip.split('.').map(Number);
  return type === 'tor' ? o[3] - 1 : o[2] * 254 + (o[3] - 1);
}

/** One allocator per plan, used for every address (benign homes, offices, hotels, VPN exits, integrations, attacker
 *  infrastructure alike). Same key -> same IP; distinct keys never share an IP (linear probe inside the span).
 *  Deterministic given the order of first requests, which planRun fixes. */
export class IpAllocator {
  constructor() {
    this.byKey = new Map();
    this.used = new Set();
  }

  ip(networkType, key) {
    const span = IP_SPANS[networkType];
    if (!span) throw new Error(`unknown network type: ${networkType}`);
    const k = `${networkType}|${key}`;
    if (this.byKey.has(k)) return this.byKey.get(k);
    let n = hashInt(`ip:${k}`) % span;
    for (let tries = 0; this.used.has(ipFor(networkType, n)); tries++) {
      if (tries >= span) throw new Error(`ip span exhausted: ${networkType}`);
      n = (n + 1) % span;
    }
    const ip = ipFor(networkType, n);
    this.used.add(ip);
    this.byKey.set(k, ip);
    return ip;
  }
}
