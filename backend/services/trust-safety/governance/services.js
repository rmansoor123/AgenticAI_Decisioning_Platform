// backend/services/trust-safety/governance/services.js
/** Phase e services built from the safety runtime, once per runtime object (the API and the seller router share them,
 *  so the AppealService's per-appeal lock is one per process). */
import { ReviewerStore } from '../../../agents/core/safety/governance/reviewer-store.js';
import { FairnessStore } from '../../../agents/core/safety/governance/fairness-store.js';
import { AppealService } from '../appeals/appeal-service.js';

const cache = new WeakMap();

export function governanceFor(rt) {
  if (!rt) return null;
  let g = cache.get(rt);
  if (!g) {
    g = {
      fairnessStore: new FairnessStore({ getDb: rt.getDb }),
      reviewers: new ReviewerStore({ getDb: rt.getDb, audit: rt.audit ?? null }),
      appeals: new AppealService({ getDb: rt.getDb, labelStore: rt.labelStore, getVerdict: (id) => rt.verdictStore.get(id), audit: rt.audit ?? null, eventBus: rt.eventBus ?? null })
    };
    cache.set(rt, g);
  }
  return g;
}
