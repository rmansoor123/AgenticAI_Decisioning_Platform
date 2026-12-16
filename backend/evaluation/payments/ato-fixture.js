// backend/evaluation/payments/ato-fixture.js — an ATO-SHAPED fixture for offline replays (ruling 9): a few auth_events rows
// in ATO's simulated IP ranges whose stored band is high, 1-5 days before the anchor. They exist only in the replay's private
// in-memory db; the plan's ato_linked_spend pattern and its benign shared-egress lookalike use the same IPs. Not ATO data
// and not ATO ground truth.
import { hashInt } from '../../services/ato/simulator/rng.js';

const TYPES = Object.freeze(['hosting', 'hosting', 'vpn', 'vpn', 'residential', 'hosting']);
const BLOCK = Object.freeze({ hosting: '198.19', vpn: '198.18', residential: '100.64' });
const COUNTRIES = Object.freeze(['US', 'GB', 'DE', 'FR', 'NL', 'CA']);

export function atoFixture(seed, anchorMs) {
  const linked = TYPES.map((networkType, i) => {
    const n = hashInt(`atofix:${seed}:${i}`);
    return { ip: `${BLOCK[networkType]}.${Math.floor(n / 256) % 256}.${(n % 254) + 1}`, networkType, country: COUNTRIES[n % COUNTRIES.length] };
  });
  const rows = linked.map((l, i) => ({
    eventId: `AEV-FIX-${seed}-${i}`, type: 'LOGIN_SUCCESS', ip: l.ip, ts: new Date(anchorMs - (1 + (i % 5)) * 86400e3).toISOString(),
    networkType: l.networkType, geo: { country: l.country }, score: { value: 85, band: 'high' }, runId: `ATOFIX-${seed}`, simulated: true
  }));
  return { linked, rows };
}
