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
