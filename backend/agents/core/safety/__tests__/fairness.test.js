import { describe, it, expect } from 'vitest';
import { sizeBucket, sellerBucket, languageSourceOf, computeFairness, groupKeysFor, languageOf, ageBand, FAIRNESS_CONFIG, UNKNOWN } from '../governance/fairness.js';

const AT = '2026-12-10T12:00:00.000Z';
/** n checks from `sellers` distinct sellers in one country; `blocks` of them would-be block by policy P-BLOCK. */
function cohort(country, { n, sellers, blocks = 0, flags = 0, effectiveBlocks = 0, created = '2025-01-01T00:00:00.000Z' }) {
  return Array.from({ length: n }, (_, i) => {
    const wouldBe = i < blocks ? 'block' : i < blocks + flags ? 'flag' : 'allow';
    const seller = { country, createdAt: created };
    return { sellerId: `${country}-S${i % sellers}`, at: AT, wouldBe, effective: i < effectiveBlocks ? 'block' : 'allow', policyId: wouldBe === 'allow' ? null : (wouldBe === 'block' ? 'P-BLOCK' : 'P-FLAG'), groups: groupKeysFor(seller, AT) };
  });
}

describe('group keys (plan e ruling 16)', () => {
  it('language: explicit language/locale first, else the country default (a labelled proxy), else unknown', () => {
    expect(languageOf({ language: 'es', country: 'US' })).toBe('es');
    expect(languageOf({ locale: 'fr-CA', country: 'CA' })).toBe('fr');
    expect(languageOf({ country: 'DE' })).toBe('de');
    expect(languageOf({ country: 'ZZ' })).toBe(UNKNOWN);
  });
  it('account age band at check time', () => {
    expect(ageBand('2026-12-01T00:00:00Z', AT)).toBe('lt_30d');
    expect(ageBand('2026-10-01T00:00:00Z', AT)).toBe('d30_89');
    expect(ageBand('2026-03-01T00:00:00Z', AT)).toBe('d90_364');
    expect(ageBand('2025-06-01T00:00:00Z', AT)).toBe('y1_2');
    expect(ageBand('2022-01-01T00:00:00Z', AT)).toBe('y2_plus');
    expect(ageBand(undefined, AT)).toBe(UNKNOWN);
    expect(ageBand('2027-01-01T00:00:00Z', AT)).toBe(UNKNOWN);   // created after the check: data error, not a band
    expect(groupKeysFor({ country: 'us', createdAt: '2026-12-01T00:00:00Z' }, AT)).toEqual({ language: 'en', country: 'US', account_age: 'lt_30d' });
  });
});

describe('computeFairness (ruling 17)', () => {
  const checks = [
    ...cohort('US', { n: 40, sellers: 10, blocks: 4 }),            // reference: largest eligible group, block rate 0.10
    ...cohort('DE', { n: 25, sellers: 5, blocks: 8 }),             // block rate 0.32 -> DR 3.2 > 1.25 -> disparity alert
    ...cohort('FR', { n: 10, sellers: 10, blocks: 9 }),            // n < 20 -> insufficient data
    ...cohort('JP', { n: 30, sellers: 3, blocks: 30 }),            // < 5 sellers -> insufficient data
    ...cohort('BR', { n: 20, sellers: 5, blocks: 2 }),             // block rate 0.10 -> DR 1.0, no alert
    ...cohort('MX', { n: 20, sellers: 5, blocks: 1 })              // DR 0.5 but only 1 vs 4 events: alert because the reference has >= 3 events
  ];
  const res = computeFairness(checks);

  it('picks the largest eligible group as the reference and reports rates for eligible groups only', () => {
    const c = res.dimensions.country;
    expect(c.reference).toBe('US');
    const byKey = Object.fromEntries(c.groups.map(g => [g.key, g]));
    expect(byKey.US).toMatchObject({ status: 'ok', size: '20-49', sellerSize: '5-19', rates: { wouldBe: { block: 0.1, actioned: 0.1 } } });
    expect(byKey.DE.ratios.wouldBe.block).toBe(3.2);
    expect(byKey.US.ratios.wouldBe.block).toBe(1);
    for (const k of ['FR', 'JP']) expect(byKey[k]).toEqual({ key: k, status: 'insufficient_data' });
    expect(res.totals).toBeUndefined();
    expect(c.insufficientGroups).toBe(2);
    expect(c.referenceSize).toBe('20-49');
    expect(Object.keys(c).sort()).toEqual(['groups', 'insufficientGroups', 'reference', 'referenceSize']);   // no totals; `source` only on language
    expect(FAIRNESS_CONFIG).toEqual({ minChecks: 20, minSellers: 5, low: 0.8, high: 1.25, minEvents: 3 });
  });

  it('alerts outside [0.8, 1.25] with the event floor; names contributing policies; never alerts on insufficient groups', () => {
    const blockAlerts = res.alerts.filter(a => a.dimension === 'country' && a.basis === 'wouldBe' && a.rate === 'block');
    expect(blockAlerts.map(a => [a.group, a.kind, a.ratio]).sort()).toEqual([['DE', 'disparity', 3.2], ['MX', 'disparity', 0.5]]);
    expect(blockAlerts.find(a => a.group === 'DE')).toMatchObject({ reference: 'US', groupRate: 0.32, referenceRate: 0.1, size: '20-49', referenceSize: '20-49', contributingPolicies: [{ policyId: 'P-BLOCK' }] });
    expect(res.alerts.some(a => ['FR', 'JP'].includes(a.group))).toBe(false);
  });

  it('reference rate zero: ratio null, reference_zero alert only with >= 3 group events; effective basis computed separately', () => {
    const r = computeFairness([...cohort('US', { n: 40, sellers: 10 }), ...cohort('DE', { n: 25, sellers: 5, blocks: 3, effectiveBlocks: 3 }), ...cohort('BR', { n: 20, sellers: 5, blocks: 2 })]);
    const byKey = Object.fromEntries(r.dimensions.country.groups.map(g => [g.key, g]));
    expect(byKey.DE.ratios.wouldBe.block).toBe(null);
    expect(byKey.US.ratios.wouldBe.block).toBe(null);
    const kinds = r.alerts.filter(a => a.dimension === 'country' && a.rate === 'block').map(a => [a.group, a.basis, a.kind]).sort();
    expect(kinds).toEqual([['DE', 'effective', 'reference_zero'], ['DE', 'wouldBe', 'reference_zero']]);
  });

  it('every dimension is computed; unknown is never the reference', () => {
    const r = computeFairness([...cohort('Z', { n: 60, sellers: 12 }), ...cohort('US', { n: 20, sellers: 5 })]);   // 'Z' is no country code -> unknown
    expect(r.dimensions.country.reference).toBe('US');
    expect(r.dimensions.language.reference).toBe('en');
    expect(Object.keys(r.dimensions)).toEqual(['language', 'country', 'account_age']);
  });
});

describe('edges (E4)', () => {
  const day = 86_400_000;
  const created = (days) => new Date(Date.parse(AT) - days * day).toISOString();
  it('age band boundaries: lower bound inclusive, upper exclusive', () => {
    const cases = [[0, 'lt_30d'], [29.999, 'lt_30d'], [30, 'd30_89'], [89.999, 'd30_89'], [90, 'd90_364'], [364.999, 'd90_364'], [365, 'y1_2'], [729.999, 'y1_2'], [730, 'y2_plus'], [5000, 'y2_plus']];
    for (const [d, band] of cases) expect(ageBand(created(d), AT), `${d}d`).toBe(band);
    expect(ageBand('not-a-date', AT)).toBe(UNKNOWN);
  });
  it('minimum cell edges: 20 checks and 5 sellers pass; 19 checks or 4 sellers fail', () => {
    const find = (cs, k) => computeFairness(cs).dimensions.country.groups.find(g => g.key === k);
    expect(find(cohort('US', { n: 20, sellers: 5 }), 'US').status).toBe('ok');
    expect(find(cohort('US', { n: 19, sellers: 5 }), 'US').status).toBe('insufficient_data');
    expect(find(cohort('US', { n: 20, sellers: 4 }), 'US').status).toBe('insufficient_data');
  });
  it('ratio exactly 0.8 or 1.25 is not an alert; just outside is', () => {
    // reference US 100 checks 20 blocks (0.2). GB 50 checks: 8 blocks -> 0.16 -> 0.8 ; 12.5 impossible so use 25 checks 6.25 no -> use 40 checks 10 blocks -> 0.25 -> 1.25
    const base = cohort('US', { n: 100, sellers: 10, blocks: 20 });
    const at = (extra) => computeFairness([...base, ...extra]).alerts.filter(a => a.group !== 'US' && a.rate === 'block' && a.basis === 'wouldBe');
    expect(at(cohort('GB', { n: 50, sellers: 5, blocks: 8 }))).toEqual([]);      // 0.16/0.2 = 0.8
    expect(at(cohort('GB', { n: 40, sellers: 5, blocks: 10 }))).toEqual([]);     // 0.25/0.2 = 1.25
    expect(at(cohort('GB', { n: 50, sellers: 5, blocks: 7 })).map(a => a.ratio)).toEqual([0.7]);   // 0.14/0.2
    expect(at(cohort('GB', { n: 40, sellers: 5, blocks: 11 })).map(a => a.ratio)).toEqual([1.38]); // 0.275/0.2 = 1.375, published at 2 dp
  });
  it('empty input and no eligible group: no reference, null ratios, no throw', () => {
    const e = computeFairness([]);
    expect(e.dimensions.country).toEqual({ reference: null, referenceSize: null, insufficientGroups: 0, groups: [] });
    expect(e.alerts).toEqual([]);
    const r = computeFairness(cohort('Z', { n: 30, sellers: 6, blocks: 5 }));   // only unknown
    expect(r.dimensions.country.reference).toBe(null);
    expect(r.dimensions.country.groups[0].ratios.wouldBe.block).toBe(null);
    expect(r.alerts).toEqual([]);
  });
  it('is deterministic and leaks no seller ids', () => {
    const cs = [...cohort('US', { n: 40, sellers: 10, blocks: 4 }), ...cohort('DE', { n: 25, sellers: 5, blocks: 8 })];
    const a = computeFairness(cs);
    expect(computeFairness(cs)).toEqual(a);
    expect(JSON.stringify(a)).not.toMatch(/-S\d/);
  });
});

describe('exact threshold decision (fix round 1)', () => {
  // Build checks directly: reference 'AA' n=refN with refE blocks, group 'BB' n with e blocks; 10 sellers each.
  const mk = (key, n, e) => Array.from({ length: n }, (_, i) => ({ sellerId: `${key}${i % 10}`, at: AT, wouldBe: i < e ? 'block' : 'allow', effective: 'allow', policyId: i < e ? 'P' : null, groups: { language: key, country: key, account_age: key } }));
  const alerts = (refN, refE, n, e) => computeFairness([...mk('AA', refN, refE), ...mk('BB', n, e)]).alerts.filter(a => a.dimension === 'country' && a.group === 'BB' && a.basis === 'wouldBe' && a.rate === 'block');
  it('31999/100000 vs 40000/100000 alerts although the rounded ratio is 0.8', () => {
    expect(alerts(100000, 40000, 100000, 31999)).toHaveLength(1);
  });
  it('exactly 0.8 and exactly 1.25 do not alert', () => {
    expect(alerts(100, 20, 100, 16)).toEqual([]);
    expect(alerts(100, 20, 100, 25)).toEqual([]);
  });
  it('just above 1.25 alerts', () => {
    expect(alerts(100000, 40000, 100000, 50001)).toHaveLength(1);
  });
});

describe('language proxy label (ruling 16)', () => {
  const withSrc = (cs, languageSource) => cs.map(c => ({ ...c, languageSource }));
  it('languageSourceOf distinguishes locale, country proxy, unknown', () => {
    expect(languageSourceOf({ locale: 'fr-CA', country: 'CA' })).toBe('locale');
    expect(languageSourceOf({ country: 'DE' })).toBe('country_proxy');
    expect(languageSourceOf({ country: 'ZZ' })).toBe(UNKNOWN);
  });
  it('dimension source and per-group proxy flag', () => {
    const us = cohort('US', { n: 20, sellers: 5 }), de = cohort('DE', { n: 20, sellers: 5 });
    const proxy = computeFairness([...withSrc(us, 'country_proxy'), ...withSrc(de, 'country_proxy')]).dimensions.language;
    expect(proxy.source).toBe('country_proxy');
    expect(proxy.groups.every(g => g.proxy === true)).toBe(true);
    const loc = computeFairness([...withSrc(us, 'locale'), ...withSrc(de, 'locale')]).dimensions.language;
    expect(loc.source).toBe('locale');
    expect(loc.groups.some(g => 'proxy' in g)).toBe(false);
    const mixed = computeFairness([...withSrc(us, 'locale'), ...withSrc(de, 'country_proxy')]).dimensions.language;
    expect(mixed.source).toBe('mixed');
    expect(Object.fromEntries(mixed.groups.map(g => [g.key, g.proxy === true]))).toEqual({ en: false, de: true });
    expect(computeFairness(us).dimensions.language.source).toBe('country_proxy');   // legacy checks: conservative
  });
  it('insufficient language groups stay bare', () => {
    const g = computeFairness(withSrc(cohort('FR', { n: 5, sellers: 5 }), 'country_proxy')).dimensions.language.groups;
    expect(g).toEqual([{ key: 'fr', status: 'insufficient_data' }]);
  });
});

describe('no exact counts in output (fix round 2)', () => {
  const forbidden = ['n', 'sellers', 'counts', 'eligibleTotals', 'totals', 'groupEvents', 'referenceEvents', 'referenceN', 'count', 'checks'];
  const keysOf = (v, acc = new Set()) => { if (Array.isArray(v)) v.forEach(x => keysOf(x, acc)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { acc.add(k); keysOf(x, acc); } return acc; };
  it('no count-bearing field names anywhere (config thresholds aside)', () => {
    const res = computeFairness([...cohort('US', { n: 40, sellers: 10, blocks: 4 }), ...cohort('DE', { n: 25, sellers: 5, blocks: 8 }), ...cohort('FR', { n: 7, sellers: 3, blocks: 3 })]);
    const { config, ...rest } = res;
    const keys = keysOf(rest);
    for (const f of forbidden) expect(keys.has(f), f).toBe(false);
  });
  it('numbers in the output are only rates/ratios (<= 5), so no value equals or sums to FR 7 checks / 3 sellers', () => {
    const res = computeFairness([...cohort('US', { n: 40, sellers: 10, blocks: 4 }), ...cohort('DE', { n: 25, sellers: 5, blocks: 8 }), ...cohort('FR', { n: 7, sellers: 3, blocks: 3 })]);
    const { config, ...rest } = res;
    const nums = []; JSON.stringify(rest, (k, v) => { if (typeof v === 'number') nums.push([k, v]); return v; });
    // the only whole-number fields are insufficientGroups (a group count) and ratio 1/0 values; no field carries 7, 40, 25
    for (const [k, v] of nums) if (!['insufficientGroups'].includes(k)) expect([7, 25, 40, 32, 65, 72]).not.toContain(v);
  });
  it('size buckets', () => {
    expect([sizeBucket(20), sizeBucket(49), sizeBucket(50), sizeBucket(99), sizeBucket(100), sizeBucket(499), sizeBucket(500)]).toEqual(['20-49', '20-49', '50-99', '50-99', '100-499', '100-499', '500+']);
    expect([sellerBucket(5), sellerBucket(19), sellerBucket(20), sellerBucket(99), sellerBucket(100)]).toEqual(['5-19', '5-19', '20-99', '20-99', '100+']);
  });
});

describe('2 dp publication (fix round 3)', () => {
  const res = computeFairness([...cohort('US', { n: 40, sellers: 10, blocks: 4, flags: 3 }), ...cohort('DE', { n: 25, sellers: 5, blocks: 8 }), ...cohort('FR', { n: 7, sellers: 3, blocks: 3 })]);
  it('every published number has at most 2 decimals', () => {
    const { config, ...rest } = res;
    JSON.stringify(rest, (k, v) => { if (typeof v === 'number') expect(Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, `${k}=${v}`).toBe(true); return v; });
  });
  it('published rates do not pin the exact n: several n in the bucket fit every rate of the group', () => {
    const us = res.dimensions.country.groups.find(g => g.key === 'US');
    const all = Object.values(us.rates).flatMap(r => Object.entries(r));
    // candidate (n, k) pairs: some integer count per rate reproducing the published 2-dp rate
    const fits = (n) => all.every(([, rate]) => Array.from({ length: n + 1 }, (_, k) => k).some(k => Math.round(k / n * 100) / 100 === rate));
    const candidates = Array.from({ length: 30 }, (_, i) => 20 + i).filter(fits);
    expect(candidates).toContain(40);
    expect(candidates.length).toBeGreaterThan(1);
  });
});

describe('configured rates and array actions (ATO-4)', () => {
  const mk = (country, i, wouldBe, effective = []) => ({ sellerId: `${country}-${i % 6}`, at: AT, wouldBe, effective, policyByRate: { hold: 'P-HOLD', lock: 'P-LOCK' }, policyId: 'P-HOLD', groups: groupKeysFor({ country, createdAt: '2025-01-01T00:00:00.000Z' }, AT) });
  const checks = [
    ...Array.from({ length: 40 }, (_, i) => mk('US', i, i < 4 ? ['hold'] : [])),
    ...Array.from({ length: 30 }, (_, i) => mk('DE', i, i < 9 ? ['hold', 'lock'] : i < 12 ? ['hold'] : [], i < 3 ? ['hold'] : []))
  ];
  const r = computeFairness(checks, { rates: ['hold', 'lock', 'actioned'] });
  const de = r.dimensions.country.groups.find(g => g.key === 'DE');

  it('rates come from config.rates; a check may carry a set of action codes; actioned = any code', () => {
    expect(Object.keys(de.rates.wouldBe)).toEqual(['hold', 'lock', 'actioned']);
    expect(de.rates.wouldBe).toEqual({ hold: 0.4, lock: 0.3, actioned: 0.4 });
    expect(de.rates.effective).toEqual({ hold: 0.1, lock: 0, actioned: 0.1 });
    expect(r.config.rates).toEqual(['hold', 'lock', 'actioned']);
  });
  it('policyByRate names the policy behind each rate; reference_zero when the reference rate is 0', () => {
    expect(r.alerts.find(a => a.group === 'DE' && a.basis === 'wouldBe' && a.rate === 'lock')).toMatchObject({ kind: 'reference_zero', contributingPolicies: [{ policyId: 'P-LOCK' }] });
    expect(r.alerts.find(a => a.group === 'DE' && a.basis === 'wouldBe' && a.rate === 'hold').contributingPolicies).toEqual([{ policyId: 'P-HOLD' }]);
  });
  it('without rates the default output is unchanged (config has no rates key)', () => {
    const d = computeFairness(cohort('US', { n: 25, sellers: 5, blocks: 5 }));
    expect(d.config).toEqual(FAIRNESS_CONFIG);
    expect(Object.keys(d.dimensions.country.groups[0].rates.wouldBe)).toEqual(['flag', 'escalate', 'block', 'actioned']);
  });
});

describe('dimensions and subjects (plan P4 ruling 20; additive, defaults pinned)', () => {
  const mk = (i, over = {}) => ({ sellerId: `S${i % 7}`, at: '2026-12-10T12:00:00.000Z', wouldBe: i % 3 ? [] : ['three_ds'], effective: [], groups: { country: i % 2 ? 'US' : 'DE', card_type: i % 4 ? 'credit' : 'prepaid', account_age: 'y2_plus', language: 'en' }, ...over });
  it('default dimensions and subject field are unchanged', () => {
    const r = computeFairness(Array.from({ length: 60 }, (_, i) => mk(i)));
    expect(Object.keys(r.dimensions)).toEqual(['language', 'country', 'account_age']);
  });
  it('a dimension list and subjectId are honoured; the minimum cell counts distinct subjects', () => {
    const checks = Array.from({ length: 60 }, (_, i) => mk(i, { sellerId: undefined, subjectId: `B${i % 4}` }));
    const r = computeFairness(checks, { rates: ['three_ds', 'actioned'], dimensions: ['country', 'card_type'] });
    expect(Object.keys(r.dimensions)).toEqual(['country', 'card_type']);
    expect(r.dimensions.country.groups.length).toBeGreaterThan(0);
    expect(r.dimensions.country.groups.every(g => g.status === 'insufficient_data')).toBe(true);   // 4 subjects < 5
    expect(r.config.dimensions).toBeUndefined();
  });
  it('with 7 distinct subjects the same cells become eligible', () => {
    const checks = Array.from({ length: 60 }, (_, i) => mk(i, { sellerId: undefined, subjectId: `B${i % 7}` }));
    const r = computeFairness(checks, { rates: ['three_ds'], dimensions: ['country'] });
    expect(r.dimensions.country.groups.every(g => g.status === 'ok')).toBe(true);
  });
});
