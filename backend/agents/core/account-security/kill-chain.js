// backend/agents/core/account-security/kill-chain.js
/**
 * Domain-neutral kill-chain engine (ATO spec §6; plan ATO-2 ruling 5, as amended by the ATO-2 Task 2 fix ruling).
 * One state per account: a sliding window of stage hits (ACCESS -> PERSISTENCE -> CASHOUT_SETUP -> CASHOUT).
 *
 * ACCESS rule (ATO-2 Task 2 fix round 2): an event grants ACCESS when it is a LOGIN_SUCCESS whose own band is grey or
 * high, or carries session_mismatch 'device' (any band), or session_mismatch 'ip' and its own band is grey or high. An
 * ip-only mismatch (Wi-Fi to cellular, carrier NAT) is routine for a legitimate mobile account, so on its own it never
 * starts a chain. `band` is the label the event's scorer assigned with its live bands (bandFor), so the grey bound is
 * the one that event was scored with, never a number fixed here.
 *
 * Ordered-chain rule: the chain starts at its ACCESS, which
 * is the earliest ACCESS hit in the window. PERSISTENCE, CASHOUT_SETUP and CASHOUT count toward the score only when
 * they happen at or after that ACCESS ts. "At" covers the same event: a sensitive change in a mismatched session is
 * its own ACCESS (when the mismatch grants ACCESS, above). A sensitive change before any ACCESS is kept as pre-access context (reason `pre_access_context`):
 * it earns no stage points, does not trigger the bank -> payout bonus and cannot make the chain high. It is kept
 * because a late ACCESS with an earlier ts can still re-order it. Compression is the span from ACCESS to the latest
 * counted hit, so the score depends only on the set of hits, never on when they were delivered.
 *
 * Pure and deterministic: all time comes from event ts. advanceChain returns the next state and whether it changed;
 * the store persists it only when it changed. Idempotent and order-safe: hits are merged by eventId, so a
 * re-delivered event is a no-op and a late (out-of-order) event inside the window still counts. The window ends at
 * the latest ts seen. The precursor flag is itself a 7-day lookback, and its ts is kept for up to windowDays more
 * while the chain has hits, so its total reach is up to 2 x windowDays. Label-blind: a step comes from the event and
 * its own score only. Event ts must be canonical toISOString() strings, because comparisons are textual.
 */
export const KILL_CHAIN_STAGES = Object.freeze(['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT']);
export const STAGE_RANK = Object.freeze({ NONE: -1, ACCESS: 0, PERSISTENCE: 1, CASHOUT_SETUP: 2, CASHOUT: 3 });
export const STAGE_OF_TYPE = Object.freeze({ EMAIL_CHANGED: 'PERSISTENCE', PHONE_CHANGED: 'PERSISTENCE', MFA_RESET: 'PERSISTENCE', BANK_CHANGED: 'CASHOUT_SETUP', PAYOUT_REQUESTED: 'CASHOUT' });
const HOUR = 3600e3;
const DAY = 86400e3;
const MAX_HITS = 200;
const RISKY = new Set(['grey', 'high']);
const CODE_RE = /^[a-z0-9_]{1,40}$/;
const num = (v) => typeof v === 'number' && Number.isFinite(v);

export function validateKillChainConfig(c) {
  const bad = (why) => { throw Object.assign(new Error(`invalid kill-chain config: ${why}`), { code: 'kill_chain_config' }); };
  if (!c || typeof c.version !== 'string' || !c.version) bad('version');
  if (!Number.isInteger(c.windowDays) || c.windowDays < 1 || c.windowDays > 30) bad('windowDays');
  for (const s of KILL_CHAIN_STAGES) if (!(num(c.stagePoints?.[s]) && c.stagePoints[s] >= 0)) bad(`stagePoints.${s}`);
  const k = c.compression;
  if (!k || !(num(k.points) && k.points >= 0) || !(num(k.fullWithinHours) && k.fullWithinHours >= 0) || !(num(k.zeroAfterHours) && k.zeroAfterHours > k.fullWithinHours)) bad('compression');
  if (!Array.isArray(c.transitions)) bad('transitions');
  for (const t of c.transitions) {
    if (!KILL_CHAIN_STAGES.includes(t?.from) || !KILL_CHAIN_STAGES.includes(t?.to) || STAGE_RANK[t.from] >= STAGE_RANK[t.to] || !(num(t.withinHours) && t.withinHours > 0) || !(num(t.points) && t.points >= 0) || !CODE_RE.test(String(t.code))) bad('transition');
  }
  if (!c.precursor || !(num(c.precursor.points) && c.precursor.points >= 0) || !CODE_RE.test(String(c.precursor.code))) bad('precursor');
  if (typeof c.highRequiresAccess !== 'boolean') bad('highRequiresAccess');
  return c;
}

/** `band`: the event's own score band (bandFor with the bands it was scored with); `raw`: its raw feature values (score-event.js). */
export function stepFromEvent(event, { band, raw = {} }) {
  const mismatch = raw?.session_mismatch;
  const viaSession = mismatch === 'device' || (mismatch === 'ip' && RISKY.has(band));
  const stages = [];
  if ((event.type === 'LOGIN_SUCCESS' && RISKY.has(band)) || viaSession) stages.push('ACCESS');
  const stage = STAGE_OF_TYPE[event.type];
  if (stage) stages.push(stage);
  return { eventId: event.eventId, ts: event.ts, stages, precursor: Number(raw?.external_restriction_7d) > 0 };
}

export function emptyChain({ chainId, accountField, accountId }) {
  return { chainId, [accountField]: accountId, hits: [], precursorTs: null, lastEventTs: null, lastEventId: null, stage: 'NONE', score: 0, reasons: [], startedAt: null };
}

const rampDown = (x, full, zero) => (x <= full ? 1 : x >= zero ? 0 : (zero - x) / (zero - full));
const byHit = (a, b) => a.ts.localeCompare(b.ts) || String(a.eventId).localeCompare(String(b.eventId)) || STAGE_RANK[a.stage] - STAGE_RANK[b.stage];
const minTs = (hits) => hits.reduce((m, h) => (m === null || h.ts < m ? h.ts : m), null);

/** Score `hits` as of `atIso` (hits after atIso are ignored). Only hits at or after the first ACCESS count. */
export function scoreChain(hits, { atIso, precursorActive }, config, { highFrom }) {
  const live = hits.filter(h => h.ts <= atIso);
  const accessTs = minTs(live.filter(h => h.stage === 'ACCESS'));
  const counted = accessTs === null ? [] : live.filter(h => h.ts >= accessTs);
  const reached = KILL_CHAIN_STAGES.filter(s => counted.some(h => h.stage === s));
  const reasons = reached.map(s => `stage_${s.toLowerCase()}`);
  let points = reached.reduce((t, s) => t + config.stagePoints[s], 0);
  if (reached.length >= 2) {
    const lastTs = counted.reduce((m, h) => (h.ts > m ? h.ts : m), accessTs);
    const f = rampDown((Date.parse(lastTs) - Date.parse(accessTs)) / HOUR, config.compression.fullWithinHours, config.compression.zeroAfterHours);
    if (f > 0) { points += config.compression.points * f; reasons.push('compressed'); }
  }
  for (const t of config.transitions) {
    const froms = counted.filter(h => h.stage === t.from).map(h => Date.parse(h.ts));
    const tos = counted.filter(h => h.stage === t.to).map(h => Date.parse(h.ts));
    if (froms.some(a => tos.some(b => b >= a && b - a <= t.withinHours * HOUR))) { points += t.points; reasons.push(t.code); }
  }
  if (live.length > counted.length) reasons.push('pre_access_context');
  if (precursorActive) { points += config.precursor.points; reasons.push(config.precursor.code); }
  let score = Math.min(100, Math.floor(points + 0.5));
  if (config.highRequiresAccess && !reached.includes('ACCESS') && score >= highFrom) { score = highFrom - 1; reasons.push('capped_without_access'); }
  return { stage: reached.at(-1) ?? 'NONE', score, reasons, startedAt: accessTs ?? minTs(live) };
}

/** Keep MAX_HITS: the first hit of each stage and the first of each stage at/after the first ACCESS, then the newest. */
function capHits(sorted) {
  if (sorted.length <= MAX_HITS) return sorted;
  const accessTs = minTs(sorted.filter(h => h.stage === 'ACCESS'));
  const keep = new Set();
  for (const s of KILL_CHAIN_STAGES) {
    const first = sorted.find(h => h.stage === s);
    if (first) keep.add(first);
    const firstAfter = accessTs === null ? null : sorted.find(h => h.stage === s && h.ts >= accessTs);
    if (firstAfter) keep.add(firstAfter);
  }
  for (let i = sorted.length - 1; i >= 0 && keep.size < MAX_HITS; i--) keep.add(sorted[i]);
  return sorted.filter(h => keep.has(h));
}

const SCORED_KEYS = ['hits', 'precursorTs', 'stage', 'score', 'reasons', 'startedAt'];
const sameScored = (a, b) => SCORED_KEYS.every(k => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));

export function advanceChain(state, step, config, { highFrom }) {
  const anchor = state.lastEventTs && state.lastEventTs > step.ts ? state.lastEventTs : step.ts;
  const windowStart = new Date(Date.parse(anchor) - config.windowDays * DAY).toISOString();
  const seen = state.hits.some(h => h.eventId === step.eventId);
  if (step.ts < windowStart || seen) return { state, changed: false };
  const added = step.stages.map(stage => ({ stage, ts: step.ts, eventId: step.eventId }));
  const hits = capHits([...state.hits.filter(h => h.ts >= windowStart), ...added].sort(byHit));
  const prevPrecursor = state.precursorTs && state.precursorTs >= windowStart ? state.precursorTs : null;
  const stepPrecursor = step.precursor ? step.ts : null;
  // a precursor alone (no stage hits) is not tracked: it is re-observed on the next event's own raw features
  const precursorTs = hits.length ? ([prevPrecursor, stepPrecursor].filter(Boolean).sort().at(-1) ?? null) : null;
  const scored = scoreChain(hits, { atIso: anchor, precursorActive: Boolean(precursorTs) }, config, { highFrom });
  const next = { ...state, hits, precursorTs, ...scored };
  if (sameScored(state, next)) return { state, changed: false };
  const moves = !state.lastEventTs || step.ts > state.lastEventTs || (step.ts === state.lastEventTs && step.eventId > state.lastEventId);
  return { state: { ...next, lastEventTs: moves ? step.ts : state.lastEventTs, lastEventId: moves ? step.eventId : state.lastEventId }, changed: true };
}
