// seller plan S1 Task 1: the adapter on the REAL tools (network stubbed), plus a property test over every source. The lists of
// sources are read out of the tool files, so a new source that nobody mapped fails here.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { getOFACStatus, initOFACScreening } from '../../../agents/tools/ofac-screening.js';
import { fromToolResult, SOURCES } from '../checks/from-tool-result.js';
import { CHECKS } from '../checks/result.js';

// the cache file of the sanctions list is invented here; nothing is downloaded and nothing is written
const cache = vi.hoisted(() => ({ text: null }));
vi.mock('fs', async (original) => {
  const fs = await original();
  const isCache = (f) => String(f).endsWith('ofac-sdn-cache.json');
  return { ...fs, existsSync: (f) => (isCache(f) ? cache.text !== null : fs.existsSync(f)), readFileSync: (f, ...a) => (isCache(f) ? cache.text : fs.readFileSync(f, ...a)), writeFileSync: () => {}, mkdirSync: () => {} };
});

const AT = '2026-12-25T12:00:00.000Z';
const KEYS = ['ONFIDO_API_KEY', 'HUNTER_API_KEY', 'MAXMIND_LICENSE_KEY', 'PLAID_CLIENT_ID', 'PLAID_SECRET', 'DNB_API_KEY', 'DOWJONES_API_KEY',
  'ABUSEIPDB_API_KEY', 'EMAILREP_API_KEY', 'ABSTRACT_EMAIL_API_KEY', 'OPENCORPORATES_API_KEY'];
const REQUEST = { registrationNumber: '00102498', country: 'GB' };
const CONTEXT = { request: REQUEST };
let free, real, external, fraud, answers;
/** The address tool waits a second between two calls; here the clock jumps instead. */
let jumped = Date.now();
async function findAddress(params) {
  vi.useFakeTimers({ toFake: ['Date'] });
  try { vi.setSystemTime(jumped += 60000); return await free.verifyAddressFree(params); } finally { vi.useRealTimers(); }
}

beforeAll(async () => {
  for (const k of KEYS) vi.stubEnv(k, '');
  // no test may reach the network: an address without an answer here fails like an outage
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const host = new URL(url).hostname;
    if (!(host in answers)) throw new Error('no network in tests');
    return { ok: true, json: async () => answers[host] };
  }));
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
  free = await import('../../../agents/tools/free-apis.js');
  real = await import('../../../agents/tools/real-apis.js');
  external = await import('../../../agents/tools/external-apis.js');
  fraud = await import('../../../agents/tools/fraud-databases.js');
});
beforeEach(() => { answers = {}; for (const k of KEYS) vi.stubEnv(k, ''); });
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const ok = (data) => ({ success: true, data: { verifiedAt: AT, ...data } });
const short = (r) => `${r.outcome}/${r.basis}/${r.reason}`;
const of = (check, result, context) => short(fromToolResult(check, result, context));

describe('sources in the code', () => {
  const read = (f) => readFileSync(new URL(`../../../agents/${f}`, import.meta.url), 'utf8');
  // every quoted text in what is assigned to `source`
  const sourcesIn = (text) => [...new Set([...text.matchAll(/\bsource['"]?\s*[:=](?!=)\s*([^\n,}]*)/g)].flatMap(m => [...m[1].matchAll(/['"`]([^'"`]*)['"`]/g)].map(x => x[1])))].sort();
  const mapped = Object.keys(SOURCES);

  it('maps every source of the onboarding tools and names none that does not exist', () => {
    const agent = read('specialized/seller-onboarding-agent.js');
    const from = agent.indexOf("registerTool('verify_identity'"), to = agent.indexOf("registerTool('analyze_business_category'");
    expect(from > 0 && to > from).toBe(true);
    const found = new Set([agent.slice(from, to), read('tools/free-apis.js'), read('tools/ofac-screening.js')].flatMap(sourcesIn));
    expect([...found].sort()).toEqual([...mapped].sort());
  });
  it('the other tool files name no source of a result', () => {
    expect(sourcesIn(read('tools/real-apis.js'))).toEqual([]);
    expect(sourcesIn(read('tools/external-apis.js'))).toEqual([]);
    // names of invented reports inside the invented consortium answer
    expect(sourcesIn(read('tools/fraud-databases.js'))).toEqual(['ACCOUNT_LINKING_SERVICE', 'CARD_NETWORK', 'CONSORTIUM_MEMBER_', 'DEVICE_REPUTATION_NETWORK']);
  });
});

describe('results that no outside party made', () => {
  it('a claim stays a claim', () => {
    for (const check of ['identity', 'business', 'bank']) expect(of(check, ok({ verified: true, isRegistered: true, ownershipMatch: true, source: 'pre-qualified' }), CONTEXT)).toBe('unknown/claim/claim_only');
  });
  it('simulation, hash, formula and made-up lists are a simulated source', async () => {
    const without = [
      ['business', await free.verifyBusinessFree({ businessName: 'A Ltd', registrationNumber: '1', country: 'GB' })],
      ['ip', await free.checkIpReputationFree('203.0.113.7')],
      ['email', await free.verifyEmailFree('a@example.com')],
      ['address', await findAddress({ address: '1 High Street', country: 'GB' })],
      ['fraud_lists', await free.checkFraudDatabasesFree({ email: 'scammer@fake.net' })],
      ['credit', await free.checkFinancialHistoryDeterministic({ businessName: 'A Ltd', taxId: '123456789' })],
    ];
    expect(without.map(([, r]) => r.data.source)).toEqual(['simulation', 'simulation', 'simulation', 'simulation', 'internal', 'deterministic-model']);
    for (const [check, r] of without) expect(fromToolResult(check, r, CONTEXT)).toMatchObject({ outcome: 'unknown', reason: 'simulated_source', basis: 'none', simulated: true });
  });
  it('the bare simulators name no source and give unknown', async () => {
    const bare = [['ip', await external.checkIpReputation('203.0.113.7')], ['email', await external.verifyEmail('a@example.com')],
      ['business', await external.checkBusinessRegistration({ businessName: 'A', registrationNumber: '1', country: 'GB' })],
      ['fraud_lists', await fraud.checkFraudList({ email: 'a@example.com' })], ['fraud_lists', await fraud.checkConsortiumData({ email: 'a@example.com' })]];
    for (const [check, r] of bare) expect(of(check, r, CONTEXT)).toBe('unknown/none/not_supported');
  });
  it("source 'none' means that no list was asked", () => expect(of('fraud_lists', ok({ isBlocked: false, source: 'none' }))).toBe('unknown/none/unavailable'));
});

describe('format checks', () => {
  const identity = async (documentType, documentNumber, country) => of('identity', await free.verifyIdentityDeterministic({ documentType, documentNumber, country }));
  const bank = async (routingNumber, country, accountNumber = '12345678') => of('bank', await free.verifyBankAccountFree({ routingNumber, country, accountNumber }));

  it('a document number: a good format is no identity, an unusual one no contradiction', async () => {
    expect(await identity('PASSPORT', 'A12345678', 'US')).toBe('unknown/format/format_only');
    // honest documents that the present patterns refuse: an older US passport, a British driving licence
    expect(await identity('PASSPORT', '123456789', 'US')).toBe('unknown/none/not_supported');
    expect(await identity('DRIVERS_LICENSE', 'MORGA657054SM9IJ', 'UK')).toBe('unknown/none/not_supported');
    expect(await identity('NATIONAL_ID', 'АВ123456', 'BG')).toBe('unknown/none/not_supported');
    expect(await identity('PASSPORT', 'A1', 'US')).toBe('contradicted/format/malformed');
    expect(await identity('PASSPORT', undefined, 'US')).toBe('unknown/none/not_provided');
  });
  it('a document number: only an impossible length is malformed', async () => {
    for (const [n, want] of [[3, 'contradicted/format/malformed'], [4, 'unknown/none/not_supported'], [30, 'unknown/none/not_supported'], [31, 'contradicted/format/malformed']]) expect([n, await identity('PASSPORT', '7'.repeat(n), 'US')]).toEqual([n, want]);
  });
  it('a routing number: a good checksum is no owner, separators are no error, a foreign number no contradiction', async () => {
    for (const good of ['021000021', '0210-0002-1', '021 000 021', ' 021000021 ', '021–000–021']) expect([good, await bank(good, 'US')]).toEqual([good, 'unknown/format/format_only']);
    for (const bad of ['021000022', '0210-0002-2', '120000021']) expect([bad, await bank(bad, 'US')]).toEqual([bad, 'contradicted/format/malformed']);
    for (const other of ['12345', '0210000210', 'CHASUS33', 'CHASUS33XXX']) expect([other, await bank(other, 'US')]).toEqual([other, 'unknown/none/not_supported']);
    expect(await bank('001000021', 'CA')).toBe('unknown/none/not_supported');
    expect(await bank('001000021', undefined)).toBe('unknown/none/not_supported');
    for (const none of [undefined, '', ' - ']) expect(await bank(none, 'US')).toBe('unknown/none/not_provided');
    expect(await bank('021000021', 'US', null)).toBe('unknown/none/not_provided');
  });
  it('an e-mail address without @', async () => expect(of('email', await free.verifyEmailFree('nobody'))).toBe('contradicted/format/malformed'));
});

describe('sanctions, with the real tool on an invented list', () => {
  const HOUR = 3600000;
  const filler = Array.from({ length: 12000 }, (_, i) => ({ name: `QX${i.toString(36).toUpperCase().padStart(4, 'Z')} VKJ`, sdnType: 'Entity', programs: [] }));
  const listed = ['ZORAN MALDOVIC', 'JOSE PENALVA'].map(name => ({ name, sdnType: 'Individual', programs: ['X'] }));
  const load = async (entries, ageMs = HOUR) => {
    cache.text = JSON.stringify({ downloadedAt: new Date(Date.now() - ageMs).toISOString(), entryCount: entries.length, entries });
    await initOFACScreening();
  };
  const screen = async (name, businessName = 'Bluebird Trading Ltd') => fromToolResult('sanctions', await free.screenWatchlistFree({ name, businessName, country: 'GB' }));
  const text = async (...a) => short(await screen(...a));

  it('a list that was never loaded says "clear"; the check says unknown', async () => {
    const r = await free.screenWatchlistFree({ name: 'Ann Example', country: 'GB' });
    expect(r.data).toMatchObject({ sanctionsMatch: false, source: 'ofac-local', list: { size: null, downloadedAt: null } });
    expect(getOFACStatus().initialized).toBe(false);
    expect(of('sanctions', r, CONTEXT)).toBe('unknown/none/unavailable');
  });
  it('clear, weak and strong', async () => {
    await load([...filler, ...listed]);
    expect(await text('Ann Example')).toBe('confirmed/public_list/not_listed');
    const hit = await screen('Zoran Maldovic');
    expect(short(hit)).toBe('contradicted/public_list/list_match');
    expect(hit.facts).toEqual({ personScreened: true, listLoaded: true, topScore: 1 });
    expect(JSON.stringify(hit)).not.toMatch(/maldovic|bluebird/i);
    const weak = await screen('Zoran Malik');
    expect(weak.facts.topScore).toBeGreaterThanOrEqual(0.85);
    expect(weak.facts.topScore).toBeLessThan(0.95);
    expect(short(weak)).toBe('unknown/none/weak_match');
    expect(await text('Ann Example', 'Zoran Maldovic')).toBe('contradicted/public_list/list_match');
  });
  it('the limits 0.85 and 0.95', async () => {
    const base = (await free.screenWatchlistFree({ name: 'Ann Example', businessName: 'Bluebird Trading Ltd' })).data;
    const at = (score) => of('sanctions', { success: true, data: { ...base, sanctionsMatch: true, matches: [{ score: 0.85 }, { score }] } });
    expect([at(0.85), at(0.949), at(0.95), at(1)]).toEqual(['unknown/none/weak_match', 'unknown/none/weak_match', 'contradicted/public_list/list_match', 'contradicted/public_list/list_match']);
    for (const odd of [undefined, null, '0.96', 1.2, NaN]) expect(at(odd)).toBe('unknown/none/unavailable');
    for (const over of [{ sanctionsMatch: true }, { matches: [{ score: 0.9 }] }, { sanctionsMatch: null }, { latinTopScore: undefined }]) expect(of('sanctions', { success: true, data: { ...base, ...over } })).toBe('unknown/none/unavailable');
  });
  it('accents count as Latin and do not hide a match; another script is not supported', async () => {
    expect(await text('José Peñalva')).toBe('contradicted/public_list/list_match');
    expect(await text('Łukasz Øberg-Weiß', 'Café “Blå” – Bar')).toBe('confirmed/public_list/not_listed');
    for (const name of ['Зоран Малдович', '山田太郎', 'محمد', 'Zoran Mаldovic Example Person'])  expect([name, await text(name)]).toEqual([name, expect.stringMatching(/^unknown/)]);
    expect(await text('山田太郎')).toBe('unknown/none/not_supported');
    expect(await text('Ann Example', '山田商店')).toBe('unknown/none/not_supported');
  });
  it('no person screened: no name, or the name of the business in its place', async () => {
    for (const name of [undefined, null, '', '  ', 'Bluebird Trading Ltd', 'BLUEBIRD  trading, ltd.']) expect([name, await text(name)]).toEqual([name, 'unknown/none/not_provided']);
    expect(await text('Ann Example', undefined)).toBe('confirmed/public_list/not_listed');
  });
  it('a small, old or undated list is unknown; a refresh that keeps failing makes it old', async () => {
    await load(filler.slice(0, 9999));
    expect(await text('Ann Example')).toBe('unknown/none/unavailable');
    await load(filler.slice(0, 10000));
    expect(await text('Ann Example')).toBe('confirmed/public_list/not_listed');
    await load([...filler, ...listed], 23 * HOUR); // the cache was a day old already when it was loaded
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.now();
      vi.setSystemTime(start + (7 * 24 - 23) * HOUR - 60000);
      expect(await text('Ann Example')).toBe('confirmed/public_list/not_listed');
      vi.setSystemTime(start + (7 * 24 - 23) * HOUR + 60000);
      expect(await text('Ann Example')).toBe('unknown/none/unavailable');
      expect(await screen('Zoran Maldovic')).toMatchObject({ reason: 'list_match', facts: { listLoaded: false } });
    } finally { vi.useRealTimers(); }
    const r = await free.screenWatchlistFree({ name: 'Ann Example' });
    for (const downloadedAt of [null, 'yesterday', '2999-01-01T00:00:00.000Z']) expect(of('sanctions', { success: true, data: { ...r.data, list: { ...r.data.list, downloadedAt } } })).toBe('unknown/none/unavailable');
  });
});

describe('outside answers through the real tools', () => {
  it('stopforumspam: only its own answer counts, not the made-up list mixed into it', async () => {
    const ask = async (email) => { answers['api.stopforumspam.org'] = { success: 1, email }; return free.checkFraudDatabasesFree({ email: 'scammer@fake.net' }); };
    const clean = await ask({ appears: 0, frequency: 0 });
    expect(clean.data.isHighRisk).toBe(true);
    expect(of('fraud_lists', clean)).toBe('confirmed/public_list/not_listed');
    expect(of('fraud_lists', await ask({ appears: 1, frequency: 3 }))).toBe('contradicted/public_list/list_match');
    for (const gap of [{}, { appears: 0 }, { frequency: 0 }, { appears: null, frequency: 0 }]) expect(of('fraud_lists', await ask(gap))).toBe('unknown/none/not_answered');
    for (const odd of [{ appears: 0, frequency: 2 }, { appears: '1', frequency: 0 }, { appears: false, frequency: 0 }]) expect(of('fraud_lists', await ask(odd))).toBe('unknown/none/unavailable');
  });
  it('ip-api: the country is never evidence', async () => {
    const ask = async (over) => { answers['ip-api.com'] = { status: 'success', countryCode: 'NG', ...over }; return of('ip', await free.checkIpReputationFree('203.0.113.7')); };
    expect(await ask({ proxy: false, hosting: false })).toBe('confirmed/provider/no_anonymous_network');
    expect(await ask({ proxy: true })).toBe('contradicted/provider/anonymous_network');
    expect(await ask({ proxy: false, hosting: true })).toBe('contradicted/provider/hosting_network');
    for (const gap of [{}, { proxy: false }, { hosting: false }, { proxy: null, hosting: null }]) expect(await ask(gap)).toBe('unknown/none/not_answered');
    expect(await ask({ proxy: 'no', hosting: false })).toBe('unknown/none/unavailable');
  });
  it('abuseipdb', async () => {
    vi.stubEnv('ABUSEIPDB_API_KEY', 'k');
    const ask = async (data) => { answers['api.abuseipdb.com'] = { data }; return of('ip', await free.checkIpReputationFree('203.0.113.7')); };
    const full = { countryCode: 'NG', abuseConfidenceScore: 0, isTor: false, usageType: 'Fixed Line ISP' };
    expect(await ask(full)).toBe('confirmed/provider/no_anonymous_network');
    expect(await ask({ ...full, abuseConfidenceScore: 30 })).toBe('confirmed/provider/no_anonymous_network');
    expect(await ask({ ...full, abuseConfidenceScore: 31 })).toBe('contradicted/provider/abuse_reports');
    expect(await ask({ ...full, isTor: true })).toBe('contradicted/provider/anonymous_network');
    expect(await ask({ ...full, usageType: 'Data Center/Web Hosting/Transit' })).toBe('contradicted/provider/hosting_network');
    expect(await ask({})).toBe('unknown/none/not_answered');
    for (const k of ['abuseConfidenceScore', 'isTor', 'usageType']) for (const v of [null, undefined]) expect([k, await ask({ ...full, [k]: v })]).toEqual([k, 'unknown/none/not_answered']);
  });
  it('emailrep', async () => {
    vi.stubEnv('EMAILREP_API_KEY', 'k');
    const ask = async (over, details) => { answers['emailrep.io'] = { email: 'a@b.c', reputation: 'high', suspicious: false, ...over, details: { deliverable: true, disposable: false, ...details } }; return of('email', await free.verifyEmailFree('a@example.com')); };
    expect(await ask()).toBe('confirmed/provider/deliverable');
    expect(await ask({}, { spam: true, credentials_leaked: true })).toBe('confirmed/provider/deliverable');
    expect(await ask({}, { disposable: true })).toBe('contradicted/provider/disposable');
    expect(await ask({}, { deliverable: false })).toBe('contradicted/provider/undeliverable');
    expect(await ask({ suspicious: true })).toBe('contradicted/provider/suspicious');
    for (const gap of [[{ suspicious: undefined }], [{ reputation: undefined }], [{}, { deliverable: undefined }], [{}, { disposable: undefined }]]) expect(await ask(...gap)).toBe('unknown/none/not_answered');
    expect(await ask({ reputation: 'none' })).toBe('unknown/none/unavailable');
  });
  it('abstractapi', async () => {
    vi.stubEnv('ABSTRACT_EMAIL_API_KEY', 'k');
    const ask = async (over) => { answers['emailvalidation.abstractapi.com'] = { email: 'a@b.c', deliverability: 'DELIVERABLE', is_disposable_email: { value: false }, ...over }; return of('email', await free.verifyEmailFree('a@example.com')); };
    expect(await ask()).toBe('confirmed/provider/deliverable');
    expect(await ask({ is_disposable_email: { value: true } })).toBe('contradicted/provider/disposable');
    expect(await ask({ deliverability: 'UNDELIVERABLE' })).toBe('contradicted/provider/undeliverable');
    expect(await ask({ deliverability: 'UNKNOWN' })).toBe('unknown/none/unavailable');
    for (const gap of [{ is_disposable_email: undefined }, { is_disposable_email: {} }, { deliverability: undefined }]) expect(await ask(gap)).toBe('unknown/none/not_answered');
  });
  it('opencorporates: only values that the register returned count, never the seller\'s own', async () => {
    vi.stubEnv('OPENCORPORATES_API_KEY', 'k');
    const entry = { name: 'BLUEBIRD LTD', company_number: '00102498', jurisdiction_code: 'gb', current_status: 'Active', inactive: false };
    const ask = async (over, { context = CONTEXT, body, country = 'GB' } = {}) => {
      answers['api.opencorporates.com'] = body ?? { results: { companies: [{ company: { ...entry, ...over } }] } };
      return fromToolResult('business', await free.verifyBusinessFree({ businessName: 'Bluebird', registrationNumber: '00102498', country }), context);
    };
    expect(await ask({})).toMatchObject({ outcome: 'confirmed', reason: 'registered', facts: { numberMatch: true, statusKnown: true } });
    expect(short(await ask({}, { context: { request: { registrationNumber: '001 024-98', country: 'UK' } }, country: 'UK' }))).toBe('confirmed/public_list/registered');
    expect(short(await ask({ jurisdiction_code: 'us_de' }, { context: { request: { registrationNumber: '00102498', country: 'US' } } }))).toBe('confirmed/public_list/registered');
    // the tool writes the claimed number, the claimed country and ACTIVE into these gaps
    for (const gap of ['company_number', 'jurisdiction_code', 'current_status']) for (const v of [null, undefined]) expect([gap, short(await ask({ [gap]: v }))]).toEqual([gap, 'unknown/none/not_answered']);
    expect((await ask({ current_status: null })).facts).toEqual({ numberMatch: true, statusKnown: false });
    for (const status of ['Dissolved', 'Struck off', 'In liquidation', 'Inactive', 'Closed']) expect([status, short(await ask({ current_status: status }))]).toEqual([status, 'contradicted/public_list/register_inactive']);
    for (const current_status of ['Active', null]) expect(short(await ask({ current_status, inactive: true }))).toBe('contradicted/public_list/register_inactive');
    expect(short(await ask({ current_status: 'Something new' }))).toBe('unknown/none/unavailable');
    // another company, so nothing about this seller, not even when it is dissolved
    expect(short(await ask({ company_number: '999', current_status: 'Dissolved' }))).toBe('unknown/none/unavailable');
    expect(short(await ask({ jurisdiction_code: 'fr' }))).toBe('unknown/none/unavailable');
    expect(short(await ask({}, { context: {} }))).toBe('unknown/none/not_provided');
    expect(short(await ask({}, { body: { results: { companies: [] } } }))).toBe('unknown/none/unavailable');
    expect(short(await ask({}, { body: { error: { message: 'Invalid Api Token' } } }))).toBe('unknown/none/not_answered');
  });
  it('nominatim: the address exists in the seller\'s country, or nothing is known', async () => {
    const ask = async (body, context = CONTEXT) => { answers['nominatim.openstreetmap.org'] = body; return of('address', await findAddress({ address: '1 High Street', country: 'GB' }), context); };
    const street = { road: 'High Street', house_number: '1', country_code: 'gb' };
    expect(await ask([{ type: 'house', address: street }])).toBe('confirmed/public_list/address_exists');
    expect(await ask([{ type: 'house', address: street }], { request: { country: 'UK' } })).toBe('confirmed/public_list/address_exists');
    expect(await ask([{ type: 'house', address: { ...street, country_code: 'fr' } }])).toBe('unknown/none/unavailable');
    expect(await ask([{ type: 'house', address: { ...street, country_code: undefined } }])).toBe('unknown/none/not_answered');
    expect(await ask([{ type: 'house', address: street }], {})).toBe('unknown/none/not_provided');
    expect(await ask([{ type: 'house' }])).toBe('unknown/none/not_answered');
    expect(await ask([{ type: 'city', address: { city: 'London', country_code: 'gb' } }])).toBe('unknown/none/not_answered');
    expect(await ask([{ type: 'postcode', address: street }])).toBe('unknown/none/unavailable');
    expect(await ask([])).toBe('unknown/none/unavailable');
    expect(await ask({ error: 'too many requests' })).toBe('unknown/none/not_answered');
  });
  it('enterprise tools without a key fail as not configured; an answer of theirs names no source', async () => {
    const failed = [['identity', await real.verifyIdentityReal({})], ['email', await real.verifyEmailReal('a@example.com')], ['ip', await real.checkIpReputationReal('203.0.113.7')],
      ['bank', await real.verifyBankAccountReal({})], ['business', await real.verifyBusinessReal({})], ['sanctions', await real.screenWatchlistReal({})]];
    for (const [check, r] of failed) expect(of(check, r)).toBe('unknown/none/not_configured');
    expect(of('identity', ok({ verified: true, confidence: 0.95 }))).toBe('unknown/none/not_supported');
    expect(of('bank', ok({ verified: true, ownershipMatch: true }))).toBe('unknown/none/not_supported');
  });
});

describe('failures', () => {
  it('no failure confirms or contradicts', () => {
    for (const [error, reason] of [['Email is required', 'not_provided'], ['IP address is required', 'not_provided'], ['X_API_KEY not configured', 'not_configured'], ['timeout', 'unavailable'], [undefined, 'unavailable'], [{}, 'unavailable']])
      expect(of('email', { success: false, error, data: { verified: false, isDeliverable: true, source: 'emailrep' } })).toBe(`unknown/none/${reason}`);
    expect(of('identity', { success: false, error: 'Invalid email format' })).toBe('unknown/none/unavailable');
  });
  it('refuses a check it does not have', () => expect(() => fromToolResult('credit_score', null)).toThrow());
});

describe('property: nothing random, hashed, claimed or format-only is ever confirmed', () => {
  const CAN = { sanctions: ['ofac-local'], fraud_lists: ['stopforumspam'], ip: ['ip-api', 'abuseipdb'], email: ['emailrep', 'abstractapi'], business: ['opencorporates'], address: ['nominatim'] };
  // the most favourable data for every check at once
  const answered = { proxy: false, hosting: false, abuseConfidenceScore: 0, isTor: false, usageType: 'Fixed Line ISP', deliverable: true, disposable: false, suspicious: false, reputation: 'high', deliverability: 'DELIVERABLE',
    appears: 0, frequency: 0, companyNumber: '00102498', jurisdiction: 'gb', status: 'Active', inactive: false, country: 'gb', road: 'High Street', houseNumber: '1', type: 'house' };
  const good = { verified: true, isRegistered: true, status: 'ACTIVE', registrationNumber: '00102498', country: 'GB', name: 'Ann Example', businessName: 'Bluebird Ltd', sanctionsMatch: false, matches: [], latinTopScore: 0,
    list: { size: 19635, downloadedAt: '2026-12-25T11:00:00.000Z' }, isBlocked: false, stopForumSpam: { appears: false, frequency: 0 }, ownershipMatch: true, creditScore: 800, isValid: true, isDeliverable: true, isDisposable: false,
    suspicious: false, riskScore: 0, riskLevel: 'LOW', isProxy: false, isVpn: false, isTor: false, isDatacenter: false, riskIndicators: [], documentNumber: 'A12345678', formatCheck: { valid: true }, routingNumber: '021000021',
    accountNumber: '1234****', routingValidation: { checksumValid: true }, confidence: 0.99, verifiedAt: AT, screenedAt: AT, asAnswered: answered };
  const sources = [...Object.keys(SOURCES), undefined, null, '', 'onfido', 'IP-API', 'ip-api ', 'constructor', '__proto__', 7, ['ip-api'], {}];
  const valid = (r, check) => { expect(r.check).toBe(check); expect(Object.isFrozen(r)).toBe(true); expect(JSON.stringify(r)).not.toMatch(/00102498|A12345678|021000021|1234\*|Ann|Bluebird|High|\d{5}/); };

  it('over every check and source, with the best possible data', () => {
    const confirmed = {};
    for (const check of CHECKS) for (const source of sources) {
      const r = fromToolResult(check, { success: true, data: { ...good, source } }, CONTEXT);
      valid(r, check);
      if (r.outcome === 'confirmed') (confirmed[check] ??= []).push(source);
      expect(of(check, { success: true, data: { ...good, source, simulated: true } }, CONTEXT)).not.toMatch(/^confirmed/);
      expect(of(check, { success: false, data: { ...good, source } }, CONTEXT)).toMatch(/^unknown/);
      expect(of(check, { data: { ...good, source } }, CONTEXT)).toMatch(/^unknown/);
    }
    for (const list of [...Object.values(confirmed), ...Object.values(CAN)]) list.sort();
    expect(confirmed).toEqual(CAN);
  });

  it('over odd values in every field: no exception, no leak, no wrong confirmation', () => {
    const odd = [undefined, null, '', 'false', 'true', 0, 1, -1, NaN, Infinity, true, false, [], {}, [null], '123456789', { valueOf: 1 }, 10n, new Date(NaN)];
    for (const check of CHECKS) for (const source of Object.keys(SOURCES)) for (const key of Object.keys(good)) for (const v of odd) {
      const r = fromToolResult(check, { success: true, data: { ...good, source, [key]: v } }, CONTEXT);
      valid(r, check);
      if (r.outcome === 'confirmed') expect(CAN[check]).toContain(source);
    }
    for (const check of CHECKS) for (const source of Object.keys(SOURCES)) for (const key of Object.keys(answered)) for (const v of odd) {
      const r = fromToolResult(check, { success: true, data: { ...good, source, asAnswered: { ...answered, [key]: v } } }, CONTEXT);
      valid(r, check);
      if (r.outcome === 'confirmed') expect(CAN[check]).toContain(source);
    }
  });

  it('a missing value never confirms where the check depends on it', () => {
    const needs = { 'ofac-local': ['name', 'sanctionsMatch', 'matches', 'latinTopScore', 'list', 'screenedAt'] };
    const answers = { stopforumspam: ['appears', 'frequency'], 'ip-api': ['proxy', 'hosting'], abuseipdb: ['abuseConfidenceScore', 'isTor', 'usageType'], emailrep: ['deliverable', 'disposable', 'suspicious', 'reputation'],
      abstractapi: ['deliverability', 'disposable'], opencorporates: ['companyNumber', 'jurisdiction', 'status'], nominatim: ['country'] };
    expect([...Object.keys(needs), ...Object.keys(answers)].sort()).toEqual(Object.values(CAN).flat().sort());
    for (const check of Object.keys(CAN)) for (const source of CAN[check]) for (const v of [null, undefined]) {
      for (const key of answers[source] ?? []) expect(of(check, { success: true, data: { ...good, source, asAnswered: { ...answered, [key]: v } } }, CONTEXT)).toBe('unknown/none/not_answered');
      if (answers[source]) expect(of(check, { success: true, data: { ...good, source, asAnswered: v } }, CONTEXT)).toBe('unknown/none/not_answered');
      expect(of(check, { success: true, data: { ...good, source, verifiedAt: v, screenedAt: v } }, CONTEXT)).toMatch(/^unknown/);
    }
    for (const check of ['sanctions']) for (const source of CAN[check]) for (const key of needs[source]) for (const v of [null, undefined])
      expect(of(check, { success: true, data: { ...good, source, [key]: v } }, CONTEXT)).toMatch(/^unknown/);
  });

  it('odd results, getters that throw or change their answer', () => {
    const boom = () => { throw new Error('secret 123456789'); };
    let reads = 0;
    const odd = [undefined, null, 0, '', 'ok', true, [], {}, () => 1, Promise.resolve(1), { success: true }, { success: true, data: null }, { success: true, data: 'x' }, { success: true, data: [] }, { success: 'true', data: good },
      { get success() { return boom(); } }, { success: true, get data() { return boom(); } }, new Proxy({}, { get: boom, ownKeys: boom, getOwnPropertyDescriptor: boom }),
      ...Object.keys(good).map(k => ({ success: true, data: Object.defineProperty({ ...good, source: 'ip-api' }, k, { enumerable: true, get: boom }) }))];
    for (const check of CHECKS) for (const r of odd) expect(of(check, r, CONTEXT)).toMatch(/^unknown/);
    for (const check of CHECKS) expect(of(check, { success: true, data: { ...good, get source() { return reads++ % 2 ? 'ip-api' : 'simulation'; } } }, CONTEXT)).not.toMatch(/^confirmed/), reads = 0;
    for (const [check, source] of [['address', 'nominatim'], ['business', 'opencorporates']]) for (const c of [{ get request() { return boom(); } }, null, 5, { request: 'x' }, { request: { registrationNumber: 1, country: 2 } }])
      expect(of(check, { success: true, data: { ...good, source } }, c)).toBe('unknown/none/not_provided');
  });
});

describe('the fields that the present decision reads', () => {
  const time = expect.any(String);
  const without = ({ success, data }) => { const { asAnswered: _a, list: _l, latinTopScore: _t, ...rest } = data; return { success, data: rest }; };

  it('are what they were, gaps filled as before', async () => {
    answers = { 'ip-api.com': { status: 'success' } };
    expect(without(await free.checkIpReputationFree('203.0.113.7'))).toEqual({ success: true, data: { ipAddress: '203.0.113.7', riskScore: 0, riskLevel: 'LOW', isVpn: false, isProxy: false, isTor: false, isDatacenter: false,
      location: { country: undefined, countryName: undefined, city: undefined, region: undefined, lat: undefined, lon: undefined, isHighRiskCountry: false }, asn: { number: '', organization: undefined, isHighRisk: false }, isMobile: false, checkedAt: time, source: 'ip-api' } });
    vi.stubEnv('ABUSEIPDB_API_KEY', 'k');
    answers = { 'api.abuseipdb.com': { data: {} } };
    expect(without(await free.checkIpReputationFree('203.0.113.7'))).toEqual({ success: true, data: { ipAddress: '203.0.113.7', riskScore: 0, riskLevel: 'LOW', isVpn: false, isProxy: false, isTor: false, isDatacenter: false,
      location: { isHighRiskCountry: false }, asn: { number: 'AS', isHighRisk: false }, abuseHistory: { reports: 0, lastReported: null }, checkedAt: time, source: 'abuseipdb' } });
    vi.stubEnv('ABSTRACT_EMAIL_API_KEY', 'k');
    answers = { 'emailvalidation.abstractapi.com': { email: 'x' } };
    const mail = { email: 'a@example.com', isDisposable: false, isFreeProvider: false, isBusinessEmail: true, isCatchAll: false, verifiedAt: time };
    expect(without(await free.verifyEmailFree('a@example.com'))).toEqual({ success: true, data: { ...mail, isValid: false, isDeliverable: false, hasValidMx: false, domain: { name: 'example.com' }, riskScore: 30, riskLevel: 'MEDIUM', source: 'abstractapi' } });
    vi.stubEnv('EMAILREP_API_KEY', 'k');
    answers = { 'emailrep.io': { email: 'x' } };
    expect(without(await free.verifyEmailFree('a@example.com'))).toEqual({ success: true, data: { ...mail, isValid: true, isDeliverable: true, hasValidMx: true, domain: { name: 'example.com', isNew: false }, riskScore: 25, riskLevel: 'LOW', source: 'emailrep' } });
    answers = { 'api.stopforumspam.org': { success: 1, email: {} } };
    expect(without(await free.checkFraudDatabasesFree({ email: 'scammer@fake.net', businessName: 'A' }))).toEqual({ success: true, data: { email: 'scammer@fake.net', businessName: 'A', isBlocked: false, isHighRisk: true, riskScore: 0,
      stopForumSpam: { appears: false, frequency: 0, lastSeen: null }, consortiumData: {}, checkedAt: time, source: 'stopforumspam' } });
    vi.stubEnv('OPENCORPORATES_API_KEY', 'k');
    const asked = { businessName: 'A', registrationNumber: '1', country: 'GB', businessCategory: 'TOYS' };
    answers = { 'api.opencorporates.com': { results: { companies: [{ company: { name: 'A LTD' } }] } } };
    expect(without(await free.verifyBusinessFree(asked))).toEqual({ success: true, data: { ...asked, businessName: 'A LTD', isRegistered: true, registrationDate: null, businessAge: null, status: 'ACTIVE', legalEntityType: 'UNKNOWN', verifiedAt: time, source: 'opencorporates' } });
    answers = { 'api.opencorporates.com': { error: 'x' } };
    expect(without(await free.verifyBusinessFree(asked))).toEqual({ success: true, data: { ...asked, isRegistered: false, status: 'NOT_FOUND', verifiedAt: time, source: 'opencorporates' } });
    const place = { address: 'x', country: 'GB', addressType: 'HOME' };
    answers = { 'nominatim.openstreetmap.org': [{ lat: '1', lon: '2', display_name: 'X' }] };
    expect(without(await findAddress(place))).toEqual({ success: true, data: { ...place, verified: true, verificationMethod: 'GEOCODING', formattedAddress: 'X', location: { lat: 1, lon: 2 }, riskIndicators: ['INCOMPLETE_ADDRESS'], verifiedAt: time, source: 'nominatim' } });
    answers = { 'nominatim.openstreetmap.org': { error: 'x' } };
    expect(without(await findAddress(place))).toEqual({ success: true, data: { ...place, verified: false, verificationMethod: 'GEOCODING', riskIndicators: ['ADDRESS_NOT_FOUND'], verifiedAt: time, source: 'nominatim' } });
    const who = { name: 'Zoran Maldovic', businessName: 'Bluebird Ltd', country: 'GB' };
    expect(without(await free.screenWatchlistFree(who))).toEqual({ success: true, data: { ...who, sanctionsMatch: true, pepMatch: false, watchlistMatch: true,
      matches: [{ name: 'ZORAN MALDOVIC', score: 1, sdnType: 'Individual', programs: ['X'], listSource: 'OFAC SDN' }], screenedAt: time, source: 'ofac-local' } });
  });
  it('the present decision does not read the new ones', () => {
    expect(readFileSync(new URL('../../../agents/specialized/seller-onboarding-agent.js', import.meta.url), 'utf8')).not.toMatch(/asAnswered|latinTopScore|data\??\.list\b/);
  });
});
