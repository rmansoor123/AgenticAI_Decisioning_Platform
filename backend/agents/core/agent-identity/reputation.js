// backend/agents/core/agent-identity/reputation.js
/** Decayed operator reputation (plan K3 Task 2, rulings R8, R12): 100 minus the weight of each failure, halved every
 *  `halfLifeDays`. Only what the operator itself caused has a code here: a failed signature, a replay or a rate limit can be sent
 *  by anyone in its name. One code costs at most its daily cap per UTC day; a rate code is scaled by failures / checkouts, so a
 *  busy operator is not punished for volume. Too few checkouts is a state of its own, unrated. Pure; it recommends, never acts.
 *  It reads no definition file: the operator store of K1 imports the codes from here (ruling R14). */
import { isIsoTs } from '../account-security/fields.js';

const codeOf = (weight, dailyCap, type) => Object.freeze({ weight, dailyCap, type });
export const REPUTATION_STATES = Object.freeze(['rated', 'unrated']);
export const REPUTATION_CODES = Object.freeze({
  rep_dead_key_used: codeOf(6, 12, 'rate'),
  rep_mandate_violation: codeOf(4, 12, 'rate'),
  rep_dispute_lost: codeOf(8, 24, 'event'),
  rep_hijack_incident: codeOf(3, 6, 'event'),
  rep_farm_active: codeOf(40, 40, 'event')
});
const DAY_MS = 24 * 3600e3;
const NUMBERS = ['halfLifeDays', 'windowDays', 'minAttributable', 'rateFloor', 'recommendBelow'];
const fault = (code) => Object.assign(new Error(code), { code });
const round4 = (n) => Number(n.toFixed(4));

export function assertReputationConfig(c) {
  if (typeof c?.version !== 'string' || c.version === '' || !NUMBERS.every(k => Number.isFinite(c[k]) && c[k] > 0) || c.recommendBelow > 100) throw fault('reputation_config_invalid');
  return Object.freeze(c);   // flat
}

/** What the events of one code cost now: capped per day, decayed by each event's own age, scaled if the code is a rate. */
function pointsOf(code, events, { attributable, nowMs, config }) {
  const { weight, dailyCap, type } = REPUTATION_CODES[code];
  const spent = new Map();
  let points = 0;
  let recent = 0;
  for (const { ts } of events) {
    const day = ts.slice(0, 10);
    const ageDays = Math.max(0, nowMs - Date.parse(ts)) / DAY_MS;
    const cost = Math.min(weight, dailyCap - (spent.get(day) ?? 0));
    spent.set(day, (spent.get(day) ?? 0) + cost);
    points += cost * 2 ** (-ageDays / config.halfLifeDays);
    if (ageDays <= config.windowDays) recent++;
  }
  return round4(type === 'rate' ? points * Math.min(1, recent / Math.max(config.rateFloor, attributable)) : points);
}

/** `events`: { code, ts } of one operator; `attributable`: its checkouts of the last `windowDays` days. An unknown event code is a
 *  programming error and throws; other bad input gives a code. */
export function reputationScore({ events, attributable, nowIso, config }) {
  assertReputationConfig(config);
  const given = Array.isArray(events) ? events : [];
  const codes = [];
  for (const e of given) if (typeof e?.code === 'string' && !Object.hasOwn(REPUTATION_CODES, e.code)) throw fault('reputation_code_unknown');
  const valid = given.filter(e => typeof e?.code === 'string' && isIsoTs(e.ts)).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  if (!Array.isArray(events) || valid.length < given.length) codes.push('events_invalid');
  const countable = Number.isSafeInteger(attributable) && attributable >= 0;
  if (!countable) codes.push('attributable_invalid');
  if (!isIsoTs(nowIso)) codes.push('now_invalid');
  if (!countable || !isIsoTs(nowIso) || attributable < config.minAttributable) return { state: 'unrated', score: null, reasons: [], recommend: false, codes };

  const nowMs = Date.parse(nowIso);
  const reasons = Object.keys(REPUTATION_CODES).map(code => {
    const own = valid.filter(e => e.code === code);
    return { code, points: pointsOf(code, own, { attributable, nowMs, config }), count: own.length };
  }).filter(r => r.count > 0).sort((a, b) => b.points - a.points || (a.code < b.code ? -1 : 1));
  const score = round4(Math.min(100, Math.max(0, 100 - reasons.reduce((sum, r) => sum + r.points, 0))));
  return { state: 'rated', score, reasons, recommend: score < config.recommendBelow, codes };
}
