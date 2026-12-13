// backend/services/ato/overview.js — the ATO Overview's open aggregates (no ids, no IPs, no contact data).
import { percentiles } from '../../agents/core/account-security/stats.js';

export function summarizeEvents(events, { truncated = false } = {}) {
  const byType = {};
  const bands = { low: 0, grey: 0, high: 0 };
  const histogram = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i === 9 ? 100 : i * 10 + 9, count: 0 }));
  const weightsVersions = {};
  const runs = new Set();
  const ms = [];
  let scored = 0;
  for (const e of events) {
    byType[e.type] = (byType[e.type] || 0) + 1;
    if (e.runId) runs.add(e.runId);
    const s = e.score;
    if (!s) continue;
    scored++;
    bands[s.band] = (bands[s.band] || 0) + 1;
    if (Number.isFinite(s.value)) histogram[Math.min(9, Math.max(0, Math.floor(s.value / 10)))].count++;
    weightsVersions[s.weightsVersion] = (weightsVersions[s.weightsVersion] || 0) + 1;
    if (Number.isFinite(s.computedMs)) ms.push(s.computedMs);
  }
  return { events: events.length, scored, byType, bands, histogram, weightsVersions, runs: runs.size, latencyMs: percentiles(ms), truncated };
}
