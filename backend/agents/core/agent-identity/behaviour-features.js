// backend/agents/core/agent-identity/behaviour-features.js
/** Behaviour features of an operator's agents (plan K3 Task 2, ruling R3): ratios and distinct counts, never raw volume.
 *  behaviour-features.json is the one definition, also read by the model trainer. Live, the counts come from a counter store fed
 *  with counterPlan and counterInputOf; for stored rows countsOfRows recomputes the same counts, so both ways use the same
 *  formulas (behaviourFeatures) and the same thresholds (familyEvidence). Pure: no clock, config passed in. A bad config
 *  throws; bad input gives a missing value and a code. */
import { readFileSync } from 'fs';

const DEFS = JSON.parse(readFileSync(new URL('./behaviour-features.json', import.meta.url), 'utf8'));
const fault = (code) => Object.assign(new Error(code), { code });
export const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };

export const BEHAVIOUR_VERSION = DEFS.version;
export const BEHAVIOUR_FEATURE_IDS = Object.freeze(DEFS.features.map(f => f.id));
export const FAMILIES = Object.freeze(['testing', 'scalping', 'promo_abuse', 'reselling']);
/** Counts of a whole group of linked principals. A single checkout does not know them, so live they are missing. */
const GROUP_COUNTS = Object.freeze(Object.keys(DEFS.groupCounts));
/** Counts a family condition may use although the model does not: `raw` carries them after the features. */
const SUPPORT_COUNTS = Object.freeze(['operator_principals', ...GROUP_COUNTS]);
const WINDOWS = [...new Set(Object.values(DEFS.counters).map(c => c.window))];
const DAY_MINUTES = 24 * 60;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPositive = (n) => Number.isFinite(n) && n > 0;
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const isConditions = (c) => isObject(c) && Object.keys(c).length > 0
  && Object.entries(c).every(([id, min]) => (BEHAVIOUR_FEATURE_IDS.includes(id) || SUPPORT_COUNTS.includes(id)) && isPositive(min));
/** Patterns; each has a condition that a single checkout can be asked about. */
const isFamily = (f) => Array.isArray(f) && f.length > 0 && f.every(p => isConditions(p) && !Object.keys(p).every(id => GROUP_COUNTS.includes(id)));

const accepted = new WeakSet();
/** The config itself, frozen; throws behaviour_config_invalid. Other fields are the wiring's own. */
export function assertBehaviourConfig(c) {
  if (accepted.has(c)) return c;
  if (!isObject(c) || c.version !== BEHAVIOUR_VERSION || !Number.isSafeInteger(c.smallAmountCents) || c.smallAmountCents <= 0
    || !isObject(c.windowMinutes) || !WINDOWS.every(w => Number.isSafeInteger(c.windowMinutes[w]) && c.windowMinutes[w] > 0)
    || c.windowMinutes.day !== DAY_MINUTES   // the burst divides the day's count by 24
    || !isObject(c.families) || Object.keys(c.families).sort().join() !== [...FAMILIES].sort().join() || !Object.values(c.families).every(isFamily)) throw fault('behaviour_config_invalid');
  accepted.add(deepFreeze(c));
  return c;
}

/** What to count, as a counter store's seeds: distinct `member`s per `key`, both names of counterInputOf's keys. */
export function counterPlan(config) {
  const { windowMinutes } = assertBehaviourConfig(config);
  return Object.fromEntries(Object.entries(DEFS.counters).map(([id, { window, ...c }]) => [id, { ...c, windowMinutes: windowMinutes[window] }]));
}

/** One checkout as counter input. A value the row does not have gives null: nothing is counted under it. */
export function counterInputOf(row, config) {
  const { smallAmountCents } = assertBehaviourConfig(config);
  const { operatorId, principalKey: principal = null, instrumentKey: instrument = null, checkoutId: checkout = null } = row ?? {};
  const own = (key) => (operatorId && key ? `${operatorId}|${key}` : null);
  return {
    keys: {
      agent: row?.agentId ?? null, operator: operatorId ?? null, principal, instrument, checkout,
      operatorInstrument: own(instrument), operatorDevice: own(row?.deviceKey), operatorDestination: own(row?.destinationKey),
      operatorRange: own(row?.issuerRangeKey), operatorCounterparty: own(row?.counterpartyKey), operatorPromo: own(row?.promoKey),
      resaleCheckout: row?.resale === true ? checkout : null, newPrincipal: row?.principalNew === true ? principal : null
    },
    small: Number.isFinite(row?.amountCents) && row.amountCents < smallAmountCents
  };
}

function valueOf(f, n) {
  if (f.type === 'fact') return n[f.fact];
  if (f.type === 'count') return n[f.count];
  const [top, bottom, observed] = [n[f.numerator], n[f.denominator], n[f.observed]];
  if (top === null || bottom === null || observed === null || observed < DEFS.minObservations) return null;
  if (f.type === 'burst') return top / (bottom / 24 + 1);
  if (bottom === 0) return null;
  return f.type === 'share' ? Math.min(1, top / bottom) : top / bottom;
}

/** `counts` by counter id, `facts` { answered, declined, mandateHeadroom }. `raw` holds the features in file order, then the
 *  counts only the families use. */
export function behaviourFeatures(input) {
  const { counts, facts } = input ?? {};
  const codes = new Set();
  const n = {};
  const read = (from, id, ok, code) => {
    const v = from?.[id] ?? null;
    if (v !== null && !ok(v)) codes.add(code);
    n[id] = v !== null && ok(v) ? v : null;
  };
  if (!isObject(counts)) codes.add('counts_invalid');
  for (const id of [...Object.keys(DEFS.counters), ...GROUP_COUNTS]) read(counts, id, isCount, 'counts_invalid');
  for (const id of ['answered', 'declined']) read(facts, id, isCount, 'facts_invalid');
  read(facts, 'mandateHeadroom', v => Number.isFinite(v) && v >= 0 && v <= 1, 'facts_invalid');
  const raw = {};
  const signals = {};
  for (const f of DEFS.features) {
    const v = valueOf(f, n);
    raw[f.id] = v;
    const share = v === null ? 0 : Math.min(1, v / f.full);
    signals[f.id] = v !== null && f.invert ? 1 - share : share;
  }
  for (const id of SUPPORT_COUNTS) raw[id] = n[id];
  return { raw, signals, codes: [...codes].sort() };
}

export const toVector = (raw) => BEHAVIOUR_FEATURE_IDS.map(id => (Number.isFinite(raw?.[id]) ? raw[id] : DEFS.missing));

/** The smallest value / threshold of some conditions. */
const lowestOf = (raw) => (conditions) => Math.min(...conditions.map(([id, min]) => (Number.isFinite(raw?.[id]) ? raw[id] / min : 0)));

/** How far each abuse family is met at one checkout. A family has one or more patterns; a pattern is met when all its conditions
 *  are, and its value is the smallest of their value / threshold, clipped to 1; the family has the best pattern's. A missing value
 *  counts as 0. Only a missing group count is left out of `value`, and keeps the pattern from being met: a single checkout can
 *  have the value 1 and still not be `met`, because only the farm job sees the group. A family with such a condition is
 *  `groupUnknown`, whatever its other patterns say (ruling S28): its value is no evidence, the farm job decides it. */
export function familyEvidence(raw, config) {
  const { families } = assertBehaviourConfig(config);
  const lowest = lowestOf(raw);
  const unknownGroup = ([id]) => GROUP_COUNTS.includes(id) && !Number.isFinite(raw?.[id]);
  return Object.fromEntries(FAMILIES.map((name) => {
    const patterns = families[name].map(Object.entries);
    const value = Math.max(...patterns.map(p => lowest(p.filter(c => !unknownGroup(c)))));
    return [name, { value: Math.min(1, value), met: metPatternOf(raw, name, config) >= 0, ...(patterns.flat().some(unknownGroup) && { groupUnknown: true }) }];
  }));
}
/** The index of the family's first pattern that these values meet, or -1. */
export const metPatternOf = (raw, family, config) => assertBehaviourConfig(config).families[family].findIndex(p => lowestOf(raw)(Object.entries(p)) >= 1);

/** For every row (sorted by ts) the distinct members under the row's own key in the window that ends at the row; rows of the
 *  same instant see each other. No entry where the row has no key. */
function countPerRow(rows, inputs, counters) {
  const out = rows.map(() => ({}));
  const times = rows.map(r => Date.parse(r.ts));
  for (const [id, c] of Object.entries(counters)) {
    const windowMs = c.windowMinutes * 60000;
    const byKey = new Map();   // key -> { last: member -> its latest time, queue: [time, member], head }
    for (let start = 0, end; start < rows.length; start = end) {
      for (end = start; end < rows.length && times[end] === times[start]; end++) {
        const { keys, small } = inputs[end];
        const key = keys[c.key];
        const member = keys[c.member];
        if (!key || !member || (c.smallAmountOnly && !small)) continue;
        if (!byKey.has(key)) byKey.set(key, { last: new Map(), queue: [], head: 0 });
        const s = byKey.get(key);
        s.last.set(member, times[end]);
        s.queue.push([times[end], member]);
      }
      for (let i = start; i < end; i++) {
        const key = inputs[i].keys[c.key];
        if (!key) continue;
        const s = byKey.get(key);
        while (s && s.head < s.queue.length && s.queue[s.head][0] < times[i] - windowMs) {
          const [t, member] = s.queue[s.head++];
          if (s.last.get(member) === t) s.last.delete(member);
        }
        out[i][id] = s?.last.size ?? 0;
      }
    }
  }
  return out;
}

/** The counts of counterPlan at every row, as a counter store would have answered them. `rows` sorted by ts. */
export const countsOfRows = (rows, config) => countPerRow(rows, rows.map(r => counterInputOf(r, config)), counterPlan(config));

/** { answered, declined } at every row: the operator's checkouts of 24 h with a known outcome. `rows` sorted by ts. */
export function factsOfRows(rows, config) {
  const windowMinutes = assertBehaviourConfig(config).windowMinutes.day;
  const inputs = rows.map(r => ({ keys: { operator: r.operatorId, answered: typeof r.declined === 'boolean' ? r.checkoutId : null, declined: r.declined === true ? r.checkoutId : null } }));
  return countPerRow(rows, inputs, { answered: { key: 'operator', member: 'answered', windowMinutes }, declined: { key: 'operator', member: 'declined', windowMinutes } });
}
