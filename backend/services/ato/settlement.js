// backend/services/ato/settlement.js
/** Payout settlement against the real data model (plan ATO-3 ruling 6, amended by the final fix I2). ATO never touches
 *  the live payouts table: a simulated payout is a PAYOUT_REQUESTED auth event (amount). At `atIso` a payout is blocked
 *  (requested while RECOVERING: never paid), held (a HELD hold on it), settled (releaseTs + settlementDelayMs <= at, where
 *  releaseTs is the latest release/expiry of a hold on it, else its request ts) or pending. `attributeAt` is when the money
 *  leaves (or will leave) to the bank on file: settledAt for a settled payout, max(releaseTs + delay, at) for a held or
 *  pending one (it cannot settle before now), null for a blocked one (never paid). Pure; the config is versioned. */
import { readFileSync } from 'fs';
import { deepFreeze } from './constants.js';

const CONFIG_URL = new URL('./config/ato-recovery-v1.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid recovery config: ${why}`), { code: 'recovery_config_invalid' });
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

export function validateRecoveryConfig(c) {
  if (!c || typeof c.version !== 'string' || !c.version) throw bad('version');
  if (!int(c.settlementDelayMs, 0, 30 * 86400000)) throw bad('settlementDelayMs');
  if (!int(c.watchDays, 1, 90)) throw bad('watchDays');
  if (!int(c.maxReverifyAttempts, 1, 10)) throw bad('maxReverifyAttempts');
  if (!int(c.defaultWindowDays, 1, 30) || !int(c.maxWindowDays, c.defaultWindowDays, 90)) throw bad('window days');
  if (!int(c.maxRollbackEntries, 1, 200) || !int(c.maxLabelsPerCase, 1, 2000) || !int(c.maxPayoutsPerCase, 1, 2000)) throw bad('bounds');
  return c;
}

export function loadRecoveryConfig(url = CONFIG_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('recovery config is not readable JSON', { cause: err }), { code: 'recovery_config_parse' }); }
  return deepFreeze(validateRecoveryConfig(parsed));
}
export const RECOVERY_CONFIG = loadRecoveryConfig();

export function classifyPayouts({ payouts, holdsByEvent, atIso, settlementDelayMs }) {
  const at = Date.parse(atIso);
  return payouts.map((p) => {
    const base = { eventId: p.eventId, amount: Number.isFinite(p.amount) ? p.amount : 0, ts: p.ts };
    if (p.blocked) return { ...base, status: 'blocked', settledAt: null, attributeAt: null };
    const hs = holdsByEvent.get(p.eventId) || [];
    const releaseTs = hs.map(h => h.releasedAt).filter(Boolean).sort().at(-1) ?? p.ts;
    const settlesAt = Date.parse(releaseTs) + settlementDelayMs;
    const later = new Date(Math.max(settlesAt, at)).toISOString();
    if (hs.some(h => h.status === 'HELD')) return { ...base, status: 'held', settledAt: null, attributeAt: later };
    return settlesAt <= at ? { ...base, status: 'settled', settledAt: new Date(settlesAt).toISOString(), attributeAt: new Date(settlesAt).toISOString() } : { ...base, status: 'pending', settledAt: null, attributeAt: later };
  });
}

/** The payouts that went (or would go) to the bank account set by `entry` (final fix I2): those whose money leaves in
 *  [entry.ts, next bank change); the latest change is open-ended (a held payout pays out after the window). Attribution is
 *  by `attributeAt` (settlement time); snapshots taken before the fix carry none and fall back to the request ts. A
 *  blocked payout (attributeAt null, status blocked) is never paid and belongs to no bank. `windowEnd` is kept for callers. */
export function payoutsUnderBank(entry, bankEntries, classified, _windowEnd = null) {
  const next = bankEntries.map(b => b.ts).filter(t => t > entry.ts).sort()[0] ?? '9999-12-31T23:59:59.999Z';
  return classified.filter((p) => {
    if (p.status === 'blocked') return false;
    const t = p.attributeAt ?? p.settledAt ?? p.ts;
    return t >= entry.ts && t < next;
  });
}
