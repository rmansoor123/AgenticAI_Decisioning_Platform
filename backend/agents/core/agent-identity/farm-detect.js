// backend/agents/core/agent-identity/farm-detect.js
/** Agent farms: one operator behind many principals (plan K3 Task 2, rulings R4, R5, S8). A farm needs both structure (at least
 *  `minPrincipals` principals linked by a shared instrument, device or destination) and behaviour (an abuse family met by the
 *  rows of those same principals): a farm names only families that at least `minPrincipals` of its members carry (ruling
 *  S13). Sharing alone is only counted. Rows of two operators or of two runs are never joined. Pure:
 *  `nowIso` and the config are passed in; the result does not depend on the order of the rows. */
import { isIsoTs } from '../account-security/fields.js';
import { FAMILIES, assertBehaviourConfig, behaviourFeatures, countsOfRows, deepFreeze, factsOfRows, familyEvidence, metPatternOf } from './behaviour-features.js';
import { HASH_BODY_RE_SOURCE, HASH_KINDS } from './hashing.js';
import { letterIdFor } from './ids.js';

export const FARM_ID_PREFIX = 'KFM-';
const LINK_FIELDS = Object.freeze({ instrument: 'instrumentKey', device: 'deviceKey', destination: 'destinationKey' });
/** The fields of a stored row that hold a keyed hash, and the hash kind (hashing.js) each must be. */
export const KEY_FIELD_KINDS = Object.freeze({
  principalKey: 'principal', instrumentKey: 'instrument', deviceKey: 'device', destinationKey: 'destination',
  issuerRangeKey: 'issuer_range', promoKey: 'promo', counterpartyKey: 'counterparty'
});
const KEY_RES = Object.entries(KEY_FIELD_KINDS).map(([field, kind]) => [field, new RegExp(`^${HASH_KINDS[kind]}${HASH_BODY_RE_SOURCE}$`)]);
/** The value a family is about (a field of the row), the condition on it that every pattern must have, how far back a checkout that meets
 *  the family speaks for others with that value (a window of the behaviour config), and whether such a row is of the family's kind. `whole`: one row of the
 *  kind makes the others of the same principal there evidence too: the first instrument somebody tried is as telling as the second. */
const SUBJECTS = Object.freeze({
  testing: { field: 'deviceKey', about: 'instruments_per_device', window: 'day', kind: (row, raw, { minInstrumentsTried }) => row.declined === true || raw.instruments_per_principal >= minInstrumentsTried, whole: true },
  scalping: { field: 'counterpartyKey', about: 'counterparty_focus', window: 'sale', kind: (row) => row.resale === true },
  promo_abuse: { field: 'promoKey', about: 'promo_principals', window: 'day', kind: () => true },
  reselling: { field: 'destinationKey', about: 'principals_per_destination', window: 'day', kind: (row) => row.resale === true }
});

const fault = (code) => Object.assign(new Error(code), { code });
const isText = (v) => typeof v === 'string' && v !== '';
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (values) => [...new Set(values)].sort();
const round4 = (n) => Number(n.toFixed(4));
const addTo = (map, key, value) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(value); };
const isRow = (r) => r !== null && typeof r === 'object' && isText(r.operatorId) && isText(r.agentId) && isText(r.checkoutId) && isIsoTs(r.ts)
  && isText(r.principalKey) && (r.runId === undefined || r.runId === null || isText(r.runId))
  && KEY_RES.every(([field, re]) => r[field] === undefined || r[field] === null || (typeof r[field] === 'string' && re.test(r[field])));

const accepted = new WeakSet();
/** The one config detectFarms takes: the farm rule with the behaviour config as `behaviour`. Throws at load. */
export function farmConfigOf(farm, behaviour) {
  assertBehaviourConfig(behaviour);
  const kinds = farm?.linkKinds;
  if (!isText(farm?.version) || !Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length || !kinds.every(k => Object.hasOwn(LINK_FIELDS, k))
    || !Number.isSafeInteger(farm.minPrincipals) || farm.minPrincipals < 3 || !Number.isSafeInteger(farm.maxMembers) || farm.maxMembers < farm.minPrincipals
    || !Number.isSafeInteger(farm.minInstrumentsTried) || farm.minInstrumentsTried < 1
    || !FAMILIES.every(f => behaviour.families[f].every(pattern => Object.hasOwn(pattern, SUBJECTS[f].about)))) throw fault('farm_config_invalid');
  const config = deepFreeze({ ...farm, behaviour });
  accepted.add(config);
  return config;
}

function* linksOf(row, linkKinds) {
  for (const kind of linkKinds) if (row[LINK_FIELDS[kind]]) yield { kind, key: row[LINK_FIELDS[kind]] };
}
function groupBy(rows, keyFn) {
  const groups = new Map();
  for (const r of rows) { const k = keyFn(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  return groups;
}

/** Union-find over principals that used the same linking value; every row belongs to its principal's component. */
function componentsOf(rows, linkKinds) {
  const parent = new Map(rows.map(r => [r.principalKey, r.principalKey]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const firstUser = new Map();
  for (const r of rows) {
    for (const { key } of linksOf(r, linkKinds)) {
      if (!firstUser.has(key)) firstUser.set(key, r.principalKey);
      else parent.set(find(r.principalKey), find(firstUser.get(key)));
    }
  }
  return [...groupBy(rows, r => find(r.principalKey)).values()].map(own => ({ rows: own, principals: principalsIn(own) }));
}

/** The destinations that two or more principals of these rows used, up to and at every row; rows of one instant see each other. The rows
 *  are those of the sharing window already. */
function sharedDestinationsPerRow(rows) {
  const users = new Map();
  let shared = 0;
  const out = [];
  for (let start = 0, end; start < rows.length; start = end) {
    for (end = start; end < rows.length && rows[end].ts === rows[start].ts; end++) {
      const { destinationKey, principalKey } = rows[end];
      if (!destinationKey) continue;
      const before = users.get(destinationKey)?.size ?? 0;
      addTo(users, destinationKey, principalKey);
      if (before === 1 && users.get(destinationKey).size === 2) shared++;
    }
    for (let i = start; i < end; i++) out.push(shared);
  }
  return out;
}

/** At every row: the features, computed from these rows alone, and the families met at that moment. All conditions of a pattern hold
 *  at one checkout, as they are judged live: the highest values of different moments prove nothing together. */
function evidenceOf(rows, config) {
  const counts = countsOfRows(rows, config.behaviour);
  const facts = factsOfRows(rows, config.behaviour);
  const shared = sharedDestinationsPerRow(rows);
  return rows.map((_, i) => {
    const { raw } = behaviourFeatures({ counts: { ...counts[i], shared_destinations: shared[i] }, facts: facts[i] });
    return { raw, families: familyEvidence(raw, config.behaviour) };
  });
}
const byTime = (a, b) => compare(a.ts, b.ts) || compare(a.checkoutId, b.checkoutId) || compare(a.principalKey, b.principalKey);
/** The abuse families of a group of rows, each at the checkout where it is met best. */
export function familiesOf(rows, config) {
  const evidence = evidenceOf([...rows].sort(byTime), config);
  return Object.fromEntries(FAMILIES.map(f => [f, { value: Math.max(0, ...evidence.map(e => e.families[f].value)), met: evidence.some(e => e.families[f].met) }]));
}

const principalsIn = (rows) => new Set(rows.map(r => r.principalKey));
/** The met families that enough principals carry, and the rows that carry them: rows of the family's kind with the value (the device,
 *  counterparty, code or destination) of a checkout that met the family, in the window that ended there. Who bought at the same
 *  place days before is no part of it. `patterns`: per family the pattern that was met and the values of its conditions, both at the last
 *  checkout that met the family. `features`: the highest values at the checkouts that met a family. */
function carriedBy(rows, evidence, config) {
  const carried = [];
  for (const family of FAMILIES) {
    const { field, window, kind, whole = false } = SUBJECTS[family];
    const windowMs = config.behaviour.windowMinutes[window] * 60000;
    const at = rows.map((_, i) => i).filter(i => evidence[i].families[family].met);
    const metAt = groupBy(at, i => rows[i][field]);   // in the order of time
    const passed = new Map();   // value -> how many of its checkouts in metAt are before the row
    const near = rows.map((_, i) => i).filter((i) => {
      const r = rows[i];
      const met = metAt.get(r[field]);
      if (!met) return false;
      let n = passed.get(r[field]) ?? 0;
      while (n < met.length && rows[met[n]].ts < r.ts) n++;
      passed.set(r[field], n);
      return n < met.length && Date.parse(rows[met[n]].ts) - Date.parse(r.ts) <= windowMs;
    });
    const ofKind = near.filter(i => kind(rows[i], evidence[i].raw, config));
    const carriers = new Set(ofKind.map(i => rows[i].principalKey));
    const own = (whole ? near.filter(i => carriers.has(rows[i].principalKey)) : ofKind).map(i => rows[i]);
    if (carriers.size >= config.minPrincipals) carried.push({ family, at, rows: own });
  }
  const supporting = new Set(carried.flatMap(c => c.rows));
  const features = {};
  for (const i of carried.flatMap(c => c.at)) for (const [id, v] of Object.entries(evidence[i].raw)) if (v !== null && !(features[id] >= v)) features[id] = v;
  const patterns = Object.fromEntries(carried.map(({ family, at }) => {
    const { raw } = evidence[at.at(-1)];
    const pattern = metPatternOf(raw, family, config.behaviour);
    return [family, { pattern, values: Object.fromEntries(Object.keys(config.behaviour.families[family][pattern]).map(id => [id, round4(raw[id])])) }];
  }));
  return { met: carried.map(c => c.family).sort(), supporting: rows.filter(r => supporting.has(r)), patterns, features };
}

/** Linking values used by at least two of the members; if the members are linked only through others, the values that link them. */
function sharedLinks(component, members, linkKinds) {
  const users = new Map();
  const kindOf = new Map();
  for (const r of component.rows) for (const { kind, key } of linksOf(r, linkKinds)) { addTo(users, key, r.principalKey); kindOf.set(key, kind); }
  const membersOn = (key) => [...users.get(key)].filter(p => members.has(p)).length;
  const direct = [...users.keys()].filter(key => membersOn(key) >= 2);
  const keys = direct.length ? direct : [...users.keys()].filter(key => users.get(key).size >= 2 && membersOn(key) >= 1);
  return keys.sort().map(key => ({ kind: kindOf.get(key), key }));
}

function farmOf({ operatorId, runId, component, members, met, patterns, features, rows, operatorsOn, config }) {
  const infrastructure = sharedLinks(component, members, config.linkKinds);
  return {
    campaignId: letterIdFor(FARM_ID_PREFIX, `farm:${JSON.stringify([operatorId, runId, infrastructure[0].key])}`),
    operatorId, agentIds: sorted(rows.map(r => r.agentId)), members: [...members].sort().slice(0, config.maxMembers), infrastructure, families: met,
    evidence: {
      memberCount: members.size,
      families: patterns,
      features: Object.fromEntries(Object.keys(features).sort().map(id => [id, round4(features[id])]))
    },
    crossOperatorLinks: infrastructure.filter(({ key }) => operatorsOn.get(key).size > 1).length,
    checkoutCount: new Set(rows.map(r => r.checkoutId)).size, firstSeenAt: rows[0].ts, lastSeenAt: rows.at(-1).ts,
    version: config.version, runId, runIds: runId === null ? [] : [runId], simulated: rows.every(r => r.simulated === true)
  };
}

/** `rows`: kya_behaviour rows with `declined` (true, false, null). Used are those of the sharing window that ends at `nowIso`.
 *  `structureOnly` counts components that share infrastructure but carry no evidence. */
export function detectFarms({ rows, config, nowIso }) {
  if (!accepted.has(config)) throw fault('farm_config_invalid');
  const farms = [];
  let structureOnly = 0;
  if (!isIsoTs(nowIso)) return { farms, structureOnly, codes: ['now_invalid'] };
  const given = Array.isArray(rows) ? rows : [];
  const valid = given.filter(isRow);
  const codes = valid.length < given.length || !Array.isArray(rows) ? ['rows_invalid'] : [];
  const since = new Date(Date.parse(nowIso) - config.behaviour.windowMinutes.sharing * 60000).toISOString();
  const used = valid.filter(r => r.ts >= since && r.ts <= nowIso).sort(byTime);

  for (const inRun of groupBy(used, r => r.runId ?? null).values()) {
    const operatorsOn = new Map();
    for (const r of inRun) for (const { key } of linksOf(r, config.linkKinds)) addTo(operatorsOn, key, r.operatorId);
    for (const [operatorId, own] of groupBy(inRun, r => r.operatorId)) {
      for (const component of componentsOf(own, config.linkKinds)) {
        if (component.principals.size < config.minPrincipals) continue;
        // Recomputed on the component's own rows: a family met elsewhere in the operator must not convict a household that
        // happens to use the same agent.
        const evidence = evidenceOf(component.rows, config);
        const { met, supporting, patterns, features } = carriedBy(component.rows, evidence, config);
        if (!met.length) { structureOnly++; continue; }
        const members = principalsIn(supporting);   // those who carry the evidence, not everyone linked to them
        farms.push(farmOf({ operatorId, runId: inRun[0].runId ?? null, component, members, met, patterns, features, rows: supporting, operatorsOn, config }));
      }
    }
  }
  return { farms: farms.sort((a, b) => compare(a.campaignId, b.campaignId)), structureOnly, codes };
}
