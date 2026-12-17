// backend/agents/core/payment-risk/features.js
/** Feature maths over features.json (the single definition; P4 ports the same file to Python). Pure: the inputs come
 *  from context.js, so the same event + inputs always give the same raw values and signals. */
import { readFileSync } from 'fs';

const DEFS = JSON.parse(readFileSync(new URL('./features.json', import.meta.url), 'utf8'));
export const FEATURES_VERSION = DEFS.version;
export const FEATURE_DEFS = Object.freeze(DEFS.features.map(f => Object.freeze(f)));
export const FEATURE_IDS = Object.freeze(FEATURE_DEFS.map(f => f.id));
export const WINDOWS = Object.freeze({ ...DEFS.windows });
export const HISTORY_LOOKBACK = Object.freeze({ ...DEFS.historyLookback });
export const HISTORY_CAP = DEFS.historyCap;
export const PARAMS = Object.freeze({ ...DEFS.params });
export const ROUNDING = DEFS.rounding;
const DAY_MS = 86400e3;

/** The values of the two category features (single definitions, F5; plan P2 amendment A11). */
export const SHIP_BILL_KINDS = Object.freeze(['none', 'same_country', 'cross_border']);
export const BIN_IP_COUNTRY_KINDS = Object.freeze(['match', 'mismatch']);
/** Shipping vs billing (the single definition, F5): 'none' when the hashes are equal, 'same_country' when they differ
 *  within one country, 'cross_border' otherwise; null when either hash is missing. */
export function shipBillKind(billing, shipping) {
  const [NONE, SAME_COUNTRY, CROSS_BORDER] = SHIP_BILL_KINDS;
  if (!billing?.hash || !shipping?.hash) return null;
  if (billing.hash === shipping.hash) return NONE;
  return billing.country === shipping.country ? SAME_COUNTRY : CROSS_BORDER;
}
/** Whole days between an account's createdAt and a ts (floored, at least 0); null when either is unparseable (F5). */
export function accountAgeDays(createdAt, ts) {
  const c = Date.parse(createdAt);
  const t = Date.parse(ts);
  return Number.isFinite(c) && Number.isFinite(t) ? Math.max(0, Math.floor((t - c) / DAY_MS)) : null;
}

export function ramp(x, from, to) {
  if (x <= from) return 0;
  if (x >= to) return 1;
  return (x - from) / (to - from);
}
export const invRamp = (x, from, to) => 1 - ramp(x, from, to);

export function applyTransform(t, raw) {
  if (raw === null || raw === undefined) return null;
  switch (t.kind) {
    case 'identity': return Number(raw);
    case 'ramp': return ramp(Number(raw), t.from, t.to);
    case 'inv_ramp': return invRamp(Number(raw), t.from, t.to);
    case 'lookup': return Object.hasOwn(t.map, raw) ? t.map[raw] : (t.default ?? null);
    default: throw new Error(`unknown transform kind: ${t.kind}`);
  }
}

const isSmall = (amount) => Number.isFinite(amount) && amount <= PARAMS.smallAmount;
const within = (rows, e, w) => {
  const since = new Date(Date.parse(e.ts) - WINDOWS[w] * 1000).toISOString();
  return (rows || []).filter(r => typeof r.ts === 'string' && r.ts >= since && r.ts < e.ts);
};
/** The issuer result of an earlier checkout, only when it is itself earlier than the scored checkout (ruling 8). */
const issuerBefore = (r, e) => (r.issuer && typeof r.issuer.ts === 'string' && r.issuer.ts < e.ts ? r.issuer : null);
const fraudDecline = (i) => Boolean(i) && i.decision === 'declined' && PARAMS.fraudDeclineCodes.includes(i.responseCode);
const failedThreeDs = (i) => Boolean(i) && PARAMS.failedThreeDs.includes(i.threeDS);
const distinct = (values) => new Set(values.filter(v => v !== null && v !== undefined && v !== '')).size;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function computeRaw(id, e, inp) {
  const fp = e.card?.fingerprint || null;
  switch (id) {
    case 'card_velocity_h1': return fp ? within(inp.byCard, e, 'h1').length : null;
    case 'card_devices_d7': return fp ? distinct([...within(inp.byCard, e, 'd7').map(r => r.deviceKey), e.deviceKey]) : null;
    case 'device_cards_h24': return e.deviceKey ? distinct([...within(inp.byDevice, e, 'h24').map(r => r.cardFingerprint), fp]) : null;
    case 'ip_cards_h1': return e.ipKey ? distinct([...within(inp.byIp, e, 'h1').map(r => r.cardFingerprint), fp]) : null;
    case 'bin_small_m15': return e.card?.bin ? within(inp.byBin, e, 'm15').filter(r => isSmall(r.amount)).length + (isSmall(e.amount) ? 1 : 0) : null;
    case 'small_device_h1': return e.deviceKey ? within(inp.byDevice, e, 'h1').filter(r => isSmall(r.amount)).length + (isSmall(e.amount) ? 1 : 0) : null;
    case 'declines_device_h24': return e.deviceKey ? within(inp.byDevice, e, 'h24').filter(r => fraudDecline(issuerBefore(r, e))).length : null;
    case 'declines_card_h24': return fp ? within(inp.byCard, e, 'h24').filter(r => fraudDecline(issuerBefore(r, e))).length : null;
    case 'three_ds_failed_card_d7': return fp ? within(inp.byCard, e, 'd7').filter(r => failedThreeDs(issuerBefore(r, e))).length : null;
    case 'ship_bill_mismatch': return shipBillKind(e.billing, e.shipping);
    case 'ship_accounts_d30': return e.shipping?.hash ? distinct([...within(inp.byShipping, e, 'd30').map(r => r.accountId), e.accountId]) : null;
    case 'account_age_days': return accountAgeDays(e.account?.createdAt, e.ts);
    case 'account_history_d90': return within(inp.byAccount, e, 'd90').filter(r => issuerBefore(r, e)?.decision === 'approved').length;
    case 'card_type': return e.cardInfo?.type ?? null;
    case 'bin_ip_country': return e.cardInfo?.country && e.network?.ipCountry ? BIN_IP_COUNTRY_KINDS[e.cardInfo.country === e.network.ipCountry ? 0 : 1] : null;
    case 'amount_vs_baseline': {
      const amounts = within(inp.byAccount, e, 'd90').filter(r => issuerBefore(r, e)?.decision === 'approved' && Number.isFinite(r.amount)).map(r => r.amount);
      if (amounts.length < PARAMS.baselineMinPriors) return null;
      const m = median(amounts);
      return m > 0 ? e.amount / m : null;
    }
    case 'resale_class': return e.items?.resaleClass ?? null;
    case 'network_risk': return e.network?.networkType ?? null;
    case 'ato_linked_ip': return inp.linkage && typeof inp.linkage.linked === 'boolean' ? (inp.linkage.linked ? 1 : 0) : null;
    default: return null;
  }
}

export function computeFeatures(event, inputs) {
  const raw = {};
  const signal = {};
  for (const def of FEATURE_DEFS) {
    let r = computeRaw(def.id, event, inputs || {});
    if (typeof r === 'number' && !Number.isFinite(r)) r = null;
    raw[def.id] = r;
    signal[def.id] = applyTransform(def.transform, r);
  }
  return { raw, signal };
}
