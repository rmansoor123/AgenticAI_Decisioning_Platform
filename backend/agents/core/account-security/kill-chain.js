// backend/agents/core/account-security/kill-chain.js
/**
 * Domain-neutral kill-chain engine (ATO spec §6; plan ATO-2 ruling 5). One state per account: a sliding window of stage
 * hits (ACCESS -> PERSISTENCE -> CASHOUT_SETUP -> CASHOUT). Pure: advanceChain returns the next state and whether it
 * changed; the store persists it. Idempotent and order-safe: a step at or before the last processed (ts, eventId) is a
 * no-op, so a re-delivered event never counts twice. Label-blind: a step comes from the event and its own score only.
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
    if (!KILL_CHAIN_STAGES.includes(t?.from) || !KILL_CHAIN_STAGES.includes(t?.to) || !(num(t.withinHours) && t.withinHours > 0) || !(num(t.points) && t.points >= 0) || !CODE_RE.test(String(t.code))) bad('transition');
  }
  if (!c.precursor || !(num(c.precursor.points) && c.precursor.points >= 0) || !CODE_RE.test(String(c.precursor.code))) bad('precursor');
  if (typeof c.highRequiresAccess !== 'boolean') bad('highRequiresAccess');
  return c;
}

/** `band`: the event's own score band; `raw`: its raw feature values (score-event.js). */
export function stepFromEvent(event, { band, raw = {} }) {
  const mismatch = raw?.session_mismatch;
  const viaSession = mismatch === 'device' || mismatch === 'ip';
  const stages = [];
  if ((event.type === 'LOGIN_SUCCESS' && RISKY.has(band)) || viaSession) stages.push('ACCESS');
  const stage = STAGE_OF_TYPE[event.type];
  if (stage) stages.push(stage);
  return { eventId: event.eventId, ts: event.ts, stages, precursor: Number(raw?.external_restriction_7d) > 0 };
}

export function emptyChain({ chainId, accountField, accountId }) {
  return { chainId, [accountField]: accountId, hits: [], precursorTs: null, lastEventTs: null, lastEventId: null, stage: 'NONE', score: 0, reasons: [], startedAt: null };
}

const isAfter = (state, step) => state.lastEventTs === null || step.ts > state.lastEventTs || (step.ts === state.lastEventTs && step.eventId > state.lastEventId);
const rampDown = (x, full, zero) => (x <= full ? 1 : x >= zero ? 0 : (zero - x) / (zero - full));

export function scoreChain(hits, { atIso, precursorActive }, config, { highFrom }) {
  const firstTs = (stage) => hits.filter(h => h.stage === stage).map(h => h.ts).sort()[0] ?? null;
  const reached = KILL_CHAIN_STAGES.filter(s => firstTs(s) !== null);
  const reasons = reached.map(s => `stage_${s.toLowerCase()}`);
  let points = reached.reduce((t, s) => t + config.stagePoints[s], 0);
  const startedAt = hits.length ? hits.map(h => h.ts).sort()[0] : null;
  if (reached.length >= 2) {
    const f = rampDown((Date.parse(atIso) - Date.parse(startedAt)) / HOUR, config.compression.fullWithinHours, config.compression.zeroAfterHours);
    if (f > 0) { points += config.compression.points * f; reasons.push('compressed'); }
  }
  for (const t of config.transitions) {
    const froms = hits.filter(h => h.stage === t.from).map(h => Date.parse(h.ts));
    const tos = hits.filter(h => h.stage === t.to).map(h => Date.parse(h.ts));
    if (froms.some(a => tos.some(b => b >= a && b - a <= t.withinHours * HOUR))) { points += t.points; reasons.push(t.code); }
  }
  if (precursorActive) { points += config.precursor.points; reasons.push(config.precursor.code); }
  let score = Math.min(100, Math.floor(points + 0.5));
  if (config.highRequiresAccess && !reached.includes('ACCESS') && score >= highFrom) { score = highFrom - 1; reasons.push('capped_without_access'); }
  return { stage: reached.at(-1) ?? 'NONE', score, reasons, startedAt };
}

export function advanceChain(state, step, config, { highFrom }) {
  if (!isAfter(state, step)) return { state, changed: false };
  const windowStart = new Date(Date.parse(step.ts) - config.windowDays * DAY).toISOString();
  const kept = state.hits.filter(h => h.ts >= windowStart);
  const precursorTs = step.precursor ? step.ts : (state.precursorTs && state.precursorTs >= windowStart ? state.precursorTs : null);
  if (!step.stages.length && !kept.length && !precursorTs && !state.hits.length && !state.precursorTs) return { state, changed: false };
  const hits = [...kept, ...step.stages.map(stage => ({ stage, ts: step.ts, eventId: step.eventId }))].slice(-MAX_HITS);
  const scored = scoreChain(hits, { atIso: step.ts, precursorActive: Boolean(precursorTs) }, config, { highFrom });
  return { state: { ...state, hits, precursorTs, lastEventTs: step.ts, lastEventId: step.eventId, ...scored }, changed: true };
}
