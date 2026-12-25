// backend/services/payments/intelligence/overview.js — Overview counts for P4 (R8: counts only; no id, no key, no amount).
export function summarizeIntelligence({ scores = [], active = [], closed24h = [], truncated = false }) {
  const byBand = { low: 0, grey: 0, high: 0 };
  let scored = 0;
  let unavailable = 0;
  for (const s of scores) {
    if (!s?.model) continue;
    if (s.model.status === 'ok' && Object.hasOwn(byBand, s.model.band)) { scored++; byBand[s.model.band]++; } else unavailable++;
  }
  return { model: { scored, unavailable, byBand }, campaigns: { active: active.length, closed24h: closed24h.length, accountsInActive: active.reduce((n, c) => n + (Number.isFinite(c?.memberCount) ? c.memberCount : 0), 0) }, truncated: truncated === true };
}
