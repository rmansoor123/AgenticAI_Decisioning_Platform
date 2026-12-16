// backend/services/payments/ato-linkage.js — plan P1 ruling 9. "ATO-linked" = the checkout IP appeared on an ATO auth event
// whose STORED score band is high in the 7 days before the checkout. Read-only, through the core EventStore (indexed by ip
// + ts, events.js:37-48); this is ATO detection output, never ATO ground truth. Fail-open: any read error returns null (the
// feature is then missing and the score records inputsUnavailable) and is counted by code only.
import { EventStore } from '../../agents/core/account-security/events.js';
import { errorCode } from './constants.js';

export const ATO_LINKAGE_DAYS = 7;
// Known limit (controller ruling, P1): only the newest 200 ATO events per IP in the 7-day window are scanned; an older
// high-band event on a busier IP reads as unlinked (fail-open signal; bounded read keeps scoring latency flat).
export const ATO_LINKAGE_SCAN = 200;

export class AtoLinkage {
  constructor({ getDb }) {
    this.events = new EventStore({ getDb });
    this.stats = { linkageChecked: 0, linkageLinked: 0, linkageFailures: 0, linkageLastFailureCode: null };
  }
  async check({ ip, ts }) {
    if (!ip || !ts) return null;
    this.stats.linkageChecked++;
    try {
      const sinceIso = new Date(Date.parse(ts) - ATO_LINKAGE_DAYS * 86400e3).toISOString();
      const rows = await this.events.list({ by: 'ip', key: ip, sinceIso, untilIso: ts, limit: ATO_LINKAGE_SCAN });
      const linked = rows.some(e => e?.score?.band === 'high');
      if (linked) this.stats.linkageLinked++;
      return { linked };
    } catch (err) {
      this.stats.linkageFailures++;
      this.stats.linkageLastFailureCode = errorCode(err);
      return null;
    }
  }
  status() { return { ...this.stats }; }
}
