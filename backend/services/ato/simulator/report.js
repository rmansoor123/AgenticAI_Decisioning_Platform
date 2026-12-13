// backend/services/ato/simulator/report.js — controller-side summary of a run's scores (simulator code: may use labels).
// Output carries counts, bands, scores and stage names only: no seller, session or event ids.
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { BAND_RANK as RANK } from '../../../agents/core/account-security/bands.js';
const empty = () => ({ low: 0, grey: 0, high: 0, unscored: 0 });

/** `ingested`: auth_events rows of the run ({ eventId, score: { value, band, computedMs } | null }). */
export function reportRun(plan, ingested) {
  const byId = new Map(ingested.map(e => [e.eventId, e]));
  const attackOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) attackOf.set(id, l.attackType);
  const benign = empty();
  const byAttack = {};
  const ms = [];
  let seen = 0;
  for (const e of plan.events) {
    const got = byId.get(e.eventId);
    if (!got) continue;
    seen++;
    const bucket = attackOf.has(e.eventId) ? (byAttack[attackOf.get(e.eventId)] ||= empty()) : benign;
    if (got.score && Object.hasOwn(RANK, got.score.band)) { bucket[got.score.band]++; ms.push(got.score.computedMs); } else bucket.unscored++;
  }
  const labels = plan.labels.map(l => {
    const scores = l.eventIds.map(id => byId.get(id)?.score).filter(s => s && Object.hasOwn(RANK, s.band));
    const top = scores.reduce((best, s) => (!best || s.value > best.value ? s : best), null);
    const maxBand = scores.reduce((b, s) => (b === null || RANK[s.band] > RANK[b] ? s.band : b), null);
    return { attackType: l.attackType, maxScore: top ? top.value : null, maxBand, stagesReached: [...l.stagesReached] };
  });
  return { planned: plan.events.length, ingested: seen, benign, byAttack, labels, latencyMs: percentiles(ms) };
}
