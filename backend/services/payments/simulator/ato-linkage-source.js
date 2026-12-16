// backend/services/payments/simulator/ato-linkage-source.js — plan P1 ruling 9: the infrastructure ATO detection flagged
// (IPs of auth events whose stored score band is high in the last 7 days), read-only through the core EventStore. The
// ato_linked_spend pattern and its benign shared-egress lookalike use these IPs. Never ATO ground truth.
import { EventStore } from '../../../agents/core/account-security/events.js';
import { isMissingTableNamed } from '../../ato/tables.js';
import { NETWORK_TYPES } from '../../../agents/core/payment-risk/vocabulary.js';
import { COUNTRY_RE, IPV4_RE } from '../../../agents/core/payment-risk/event-schema.js';

export async function resolveAtoLinkedIps({ getDb, nowMs, days = 7, max = 12, scan = 20000 }) {
  try {
    const { events } = await new EventStore({ getDb }).listWindow({ sinceIso: new Date(nowMs - days * 86400e3).toISOString(), untilIso: new Date(nowMs).toISOString(), limit: scan });
    const byIp = new Map();
    for (const e of events) {
      if (e?.score?.band !== 'high' || !IPV4_RE.test(String(e.ip)) || byIp.has(e.ip)) continue;
      byIp.set(e.ip, { ip: e.ip, networkType: NETWORK_TYPES.includes(e.networkType) ? e.networkType : null, country: COUNTRY_RE.test(String(e.geo?.country ?? '')) ? e.geo.country : null });
    }
    return [...byIp.values()].sort((a, b) => a.ip.localeCompare(b.ip)).slice(0, max);
  } catch (err) {
    if (isMissingTableNamed(err, ['auth_events'])) return [];
    throw err;
  }
}
