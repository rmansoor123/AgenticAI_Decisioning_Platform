// backend/agents/core/safety/governance/fairness.js
/**
 * Fairness audits (spec §8; plan e rulings 16-17). Pure and domain-agnostic: callers pass seller-attributed checks with
 * group keys. For group g with n_g checks: rate_a(g) = |action = a| / n_g for a in flag/escalate/block, actioned(g) =
 * |action != allow| / n_g, on two bases (wouldBe = what enforcement would do; effective = what happened). Reference
 * group per dimension = the eligible group with the largest n (ties: smallest key; 'unknown' never). Eligible = n >= 20
 * checks AND >= 5 distinct subjects (sellers by default; a check may carry `subjectId`, which is counted instead); otherwise 'insufficient_data' with no counts, rates or ratios. DR = rate(g)/rate(ref);
 * alert when DR < 0.8 or DR > 1.25 and the group or the reference has >= 3 events; rate(ref) = 0 -> ratio null and a
 * reference_zero alert when the group has >= 3 events. Alerts are inputs to human policy review only.
 * ATO-4: callers may pass `rates` (config.rates) and array actions (a set of action codes per check); `policyByRate` on a check
 * names the policy behind each rate, and `policyByBasis` ({ wouldBe, effective }: rate -> policy) overrides it per basis
 * (the policy actually recorded on that basis). Without them the output is unchanged.
 * Payments P4: `config.dimensions` selects the dimension list (default DIMENSIONS); `check.subjectId ?? check.sellerId` is the subject.
 */
export const FAIRNESS_CONFIG = Object.freeze({ minChecks: 20, minSellers: 5, low: 0.8, high: 1.25, minEvents: 3 });
export const DIMENSIONS = Object.freeze(['language', 'country', 'account_age']);
export const ACTION_RATES = Object.freeze(['flag', 'escalate', 'block', 'actioned']);
export const BASES = Object.freeze(['wouldBe', 'effective']);
export const UNKNOWN = 'unknown';
export const AGE_BANDS = Object.freeze([['lt_30d', 0, 30], ['d30_89', 30, 90], ['d90_364', 90, 365], ['y1_2', 365, 730], ['y2_plus', 730, Infinity]]);
/** Country -> default language: a PROXY used only when the seller record carries no language/locale (seed sellers do not). */
export const COUNTRY_DEFAULT_LANGUAGE = Object.freeze({ US: 'en', UK: 'en', GB: 'en', CA: 'en', AU: 'en', IN: 'en', DE: 'de', FR: 'fr', JP: 'ja', BR: 'pt', MX: 'es' });

const round2 = (x) => Math.round(x * 1e2) / 1e2;   // published precision is 2 dp: 4 dp pinned exact n
// Exact threshold comparison: thresholds become fractions over 1e6, counts are BigInt, so there is no float error or overflow.
const SCALE = 1_000_000n;
const frac = (x) => BigInt(Math.round(x * 1e6));
/** ratio = (ge/n)/(re/refN) compared with t = num/SCALE: ratio < t  <=>  ge*refN*SCALE < num*re*n  (re > 0). */
function ratioBelow(ge, n, re, refN, t) { return BigInt(ge) * BigInt(refN) * SCALE < frac(t) * BigInt(re) * BigInt(n); }
function ratioAbove(ge, n, re, refN, t) { return BigInt(ge) * BigInt(refN) * SCALE > frac(t) * BigInt(re) * BigInt(n); }

export function languageOf(seller) {
  const explicit = seller?.language || seller?.locale;
  if (typeof explicit === 'string' && /^[A-Za-z]{2,3}([-_].*)?$/.test(explicit)) return explicit.split(/[-_]/)[0].toLowerCase();
  return COUNTRY_DEFAULT_LANGUAGE[String(seller?.country || '').toUpperCase()] || UNKNOWN;
}

/** Where languageOf got its value: 'locale' (explicit), 'country_proxy' (derived from country), or UNKNOWN. Callers may put it on checks as `languageSource`. */
export function languageSourceOf(seller) {
  const explicit = seller?.language || seller?.locale;
  if (typeof explicit === 'string' && /^[A-Za-z]{2,3}([-_].*)?$/.test(explicit)) return 'locale';
  return COUNTRY_DEFAULT_LANGUAGE[String(seller?.country || '').toUpperCase()] ? 'country_proxy' : UNKNOWN;
}

export function ageBand(createdAt, atIso) {
  const c = Date.parse(createdAt);
  const a = Date.parse(atIso);
  if (!Number.isFinite(c) || !Number.isFinite(a) || a < c) return UNKNOWN;
  const days = (a - c) / 86_400_000;
  return AGE_BANDS.find(([, lo, hi]) => days >= lo && days < hi)[0];
}

export function groupKeysFor(seller, atIso) {
  const country = typeof seller?.country === 'string' && /^[A-Za-z]{2}$/.test(seller.country) ? seller.country.toUpperCase() : UNKNOWN;
  return { language: languageOf(seller), country, account_age: ageBand(seller?.createdAt, atIso) };
}

const actionOf = (check, basis) => (basis === 'wouldBe' ? check.wouldBe : check.effective);
const matches = (action, rate) => (Array.isArray(action)
  ? (rate === 'actioned' ? action.length > 0 : action.includes(rate))
  : (rate === 'actioned' ? Boolean(action) && action !== 'allow' : action === rate));

function countActions(list, basis, rates) {
  const c = Object.fromEntries(rates.map(r => [r, 0]));
  for (const check of list) for (const r of rates) if (matches(actionOf(check, basis), r)) c[r]++;
  return c;
}

function topPolicies(list, basis, rate) {
  const counts = new Map();
  for (const check of list) {
    const pid = (check.policyByBasis?.[basis] ?? check.policyByRate)?.[rate] ?? check.policyId;
    if (matches(actionOf(check, basis), rate) && pid) counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 3).map(([policyId]) => ({ policyId }));
}

function languageDimSource(checks) {
  const src = new Set(checks.filter(c => c.groups?.language && c.groups.language !== UNKNOWN).map(c => c.languageSource ?? 'country_proxy'));
  if (src.size === 0) return UNKNOWN;
  return src.size > 1 ? 'mixed' : [...src][0];
}

/** Coarse size buckets: exact counts never leave the computation (they could be differenced across dimensions). */
export const sizeBucket = (n) => (n < 50 ? '20-49' : n < 100 ? '50-99' : n < 500 ? '100-499' : '500+');
export const sellerBucket = (n) => (n < 20 ? '5-19' : n < 100 ? '20-99' : '100+');

export function computeFairness(checks, config = {}) {
  const { dimensions: dimConfig, ...configRest } = config;   // the dimension list is not echoed in the result config
  const cfg = { ...FAIRNESS_CONFIG, ...configRest };
  const dims = Array.isArray(dimConfig) && dimConfig.length ? dimConfig : DIMENSIONS;
  const subjectOf = (c) => c.subjectId ?? c.sellerId;
  const rates = Array.isArray(config.rates) && config.rates.length ? config.rates : ACTION_RATES;
  const out = { config: cfg, dimensions: {}, alerts: [] };
  for (const dim of dims) {
    const byKey = new Map();
    for (const check of checks) {
      const key = check.groups?.[dim] || UNKNOWN;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(check);
    }
    const rows = [...byKey.entries()].map(([key, list]) => {
      const sellers = new Set(list.map(subjectOf)).size;
      if (list.length < cfg.minChecks || sellers < cfg.minSellers) return { row: { key, status: 'insufficient_data' }, list };
      const counts = Object.fromEntries(BASES.map(b => [b, countActions(list, b, rates)]));
      const rateOf = Object.fromEntries(BASES.map(b => [b, Object.fromEntries(rates.map(r => [r, round2(counts[b][r] / list.length)]))]));
      const row = { key, status: 'ok', size: sizeBucket(list.length), sellerSize: sellerBucket(sellers), rates: rateOf };
      // A check without languageSource is treated as proxy-derived (conservative: seed sellers carry no locale).
      if (dim === 'language' && list.some(c => (c.languageSource ?? 'country_proxy') === 'country_proxy')) row.proxy = true;
      return { row, list, n: list.length, counts };
    });
    const ref = rows.filter(r => r.row.status === 'ok' && r.row.key !== UNKNOWN).sort((a, b) => b.n - a.n || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0))[0] ?? null;
    for (const r of rows) {
      if (r.row.status !== 'ok') continue;
      r.row.ratios = {};
      for (const basis of BASES) {
        r.row.ratios[basis] = {};
        for (const rate of rates) {
          if (!ref) { r.row.ratios[basis][rate] = null; continue; }
          const ge = r.counts[basis][rate];
          const re = ref.counts[basis][rate];
          const g = ge / r.n;
          const r0 = re / ref.n;
          if (r === ref) { r.row.ratios[basis][rate] = r0 > 0 ? 1 : null; continue; }
          const base = { dimension: dim, group: r.row.key, reference: ref.row.key, basis, rate, groupRate: round2(g), referenceRate: round2(r0), size: r.row.size, referenceSize: ref.row.size };
          if (r0 > 0) {
            const ratio = round2(g / r0);
            r.row.ratios[basis][rate] = ratio;
            if ((ratioBelow(ge, r.n, re, ref.n, cfg.low) || ratioAbove(ge, r.n, re, ref.n, cfg.high)) && Math.max(ge, re) >= cfg.minEvents) out.alerts.push({ ...base, kind: 'disparity', ratio, contributingPolicies: topPolicies(r.list, basis, rate) });
          } else {
            r.row.ratios[basis][rate] = null;
            if (ge >= cfg.minEvents) out.alerts.push({ ...base, kind: 'reference_zero', ratio: null, contributingPolicies: topPolicies(r.list, basis, rate) });
          }
        }
      }
    }
    // Public output: buckets and rates only; insufficientGroups is a bare count of groups.
    out.dimensions[dim] = { reference: ref?.row.key ?? null, referenceSize: ref?.row.size ?? null, insufficientGroups: rows.filter(r => r.row.status !== 'ok').length,
      ...(dim === 'language' ? { source: languageDimSource(checks) } : {}), groups: rows.map(r => r.row).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) };
  }
  return out;
}
