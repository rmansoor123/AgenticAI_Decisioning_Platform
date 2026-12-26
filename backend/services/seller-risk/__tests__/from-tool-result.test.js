// seller plan S1 Task 1: the adapter on the REAL tools (network stubbed), plus a property test over every source. The lists of
// sources are read out of the tool files, so a new source that nobody mapped fails here.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { fromToolResult, SOURCES } from '../checks/from-tool-result.js';
import { CHECKS } from '../checks/result.js';

const AT = '2026-12-25T12:00:00.000Z';
const KEYS = ['ONFIDO_API_KEY', 'HUNTER_API_KEY', 'MAXMIND_LICENSE_KEY', 'PLAID_CLIENT_ID', 'PLAID_SECRET', 'DNB_API_KEY', 'DOWJONES_API_KEY',
  'ABUSEIPDB_API_KEY', 'EMAILREP_API_KEY', 'ABSTRACT_EMAIL_API_KEY', 'OPENCORPORATES_API_KEY'];
const LIST = { initialized: true, entryCount: 19635, lastRefresh: '2026-12-25T11:00:00.000Z' };
const REQUEST = { registrationNumber: '00102498', country: 'GB' };
const CONTEXT = { sanctionsList: LIST, request: REQUEST };
let free, real, external, fraud, answers;

beforeAll(async () => {
  for (const k of KEYS) vi.stubEnv(k, '');
  // no test may reach the network: an address without an answer here fails like an outage
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const host = new URL(url).hostname;
    if (!(host in answers)) throw new Error('no network in tests');
    return { ok: true, json: async () => answers[host] };
  }));
  for (const m of ['warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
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
      ['address', await free.verifyAddressFree({ address: '1 High Street', country: 'GB' })],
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
  it('a routing number: a good checksum is no owner, a foreign number no contradiction', async () => {
    expect(await bank('021000021', 'US')).toBe('unknown/format/format_only');
    expect(await bank('021000022', 'US')).toBe('contradicted/format/malformed');
    expect(await bank('12345', 'US')).toBe('contradicted/format/malformed');
    expect(await bank('021000021', 'US', '123')).toBe('contradicted/format/malformed');
    expect(await bank('001000021', 'CA')).toBe('unknown/none/not_supported');
    expect(await bank('12345', undefined)).toBe('unknown/none/not_supported');
    expect(await bank(undefined, 'US')).toBe('unknown/none/not_provided');
    expect(await bank('021000021', 'US', null)).toBe('unknown/none/not_provided');
  });
  it('an e-mail address without @', async () => expect(of('email', await free.verifyEmailFree('nobody'))).toBe('contradicted/format/malformed'));
});

describe('sanctions', () => {
  const clear = { name: 'Ann Example', businessName: 'A Ltd', sanctionsMatch: false, watchlistMatch: false, matches: [], screenedAt: AT, source: 'ofac-local' };
  const screen = (over, context = CONTEXT) => of('sanctions', { success: true, data: { ...clear, ...over } }, context);

  it('the real tool without a loaded list says "clear"; the check says unknown', async () => {
    const r = await free.screenWatchlistFree({ name: 'Ann Example', country: 'GB' });
    expect(r.data).toMatchObject({ sanctionsMatch: false, source: 'ofac-local' });
    const { getOFACStatus } = await import('../../../agents/tools/ofac-screening.js');
    for (const context of [undefined, {}, { sanctionsList: getOFACStatus() }]) expect(of('sanctions', r, context)).toBe('unknown/none/unavailable');
  });
  it('is clear only with proof that the list was loaded before the screening', () => {
    expect(screen({})).toBe('confirmed/public_list/not_listed');
    for (const over of [{ initialized: false }, { entryCount: 0 }, { entryCount: null }, { lastRefresh: null }, { lastRefresh: '2026-12-25T13:00:00.000Z' }])
      expect(screen({}, { sanctionsList: { ...LIST, ...over } })).toBe('unknown/none/unavailable');
  });
  it('is not clear when no person was screened', () => {
    for (const name of [undefined, null, '', '  ', 5]) expect(screen({ name })).toBe('unknown/none/not_provided');
  });
  it('a name match is contradicted, without the name', () => {
    const r = fromToolResult('sanctions', { success: true, data: { ...clear, sanctionsMatch: true, watchlistMatch: true, matches: [{ name: 'SOME PERSON', score: 0.91, programs: ['X'] }] } });
    expect(short(r)).toBe('contradicted/public_list/list_match');
    expect(r.facts).toMatchObject({ matchCount: 1, topScore: 0.91 });
    expect(JSON.stringify(r)).not.toMatch(/PERSON|Ann|Ltd/);
  });
  it('a result that disagrees with itself is unknown', () => {
    expect(screen({ sanctionsMatch: true })).toBe('unknown/none/unavailable');
    expect(screen({ matches: [{ score: 0.9 }] })).toBe('unknown/none/unavailable');
    expect(screen({ sanctionsMatch: null })).toBe('unknown/none/unavailable');
    // more matches than a fact can hold, and a score that is none
    expect(screen({ sanctionsMatch: true, matches: Array(20000).fill({ score: 'x' }) })).toBe('contradicted/public_list/list_match');
  });
});

describe('outside answers through the real tools', () => {
  it('stopforumspam: only its own answer counts, not the made-up list mixed into it', async () => {
    const ask = async (email) => { answers['api.stopforumspam.org'] = { success: 1, email }; return free.checkFraudDatabasesFree({ email: 'scammer@fake.net' }); };
    const clean = await ask({ appears: 0, frequency: 0 });
    expect(clean.data.isHighRisk).toBe(true);
    expect(of('fraud_lists', clean)).toBe('confirmed/public_list/not_listed');
    expect(of('fraud_lists', await ask({ appears: 1, frequency: 3 }))).toBe('contradicted/public_list/list_match');
  });
  it('ip-api: the country is never evidence', async () => {
    const ask = async (over) => { answers['ip-api.com'] = { status: 'success', countryCode: 'NG', proxy: false, hosting: false, ...over }; return of('ip', await free.checkIpReputationFree('203.0.113.7')); };
    expect(await ask({})).toBe('confirmed/provider/no_anonymous_network');
    expect(await ask({ proxy: true })).toBe('contradicted/provider/anonymous_network');
    expect(await ask({ hosting: true })).toBe('contradicted/provider/hosting_network');
  });
  it('abuseipdb', async () => {
    vi.stubEnv('ABUSEIPDB_API_KEY', 'k');
    const ask = async (data) => { answers['api.abuseipdb.com'] = { data: { countryCode: 'NG', ...data } }; return of('ip', await free.checkIpReputationFree('203.0.113.7')); };
    expect(await ask({ abuseConfidenceScore: 0 })).toBe('confirmed/provider/no_anonymous_network');
    expect(await ask({ abuseConfidenceScore: 80 })).toBe('contradicted/provider/abuse_reports');
    expect(await ask({ abuseConfidenceScore: 0, isTor: true })).toBe('contradicted/provider/anonymous_network');
    expect(await ask({ abuseConfidenceScore: 0, usageType: 'Data Center/Web Hosting/Transit' })).toBe('contradicted/provider/hosting_network');
  });
  it('emailrep', async () => {
    vi.stubEnv('EMAILREP_API_KEY', 'k');
    const ask = async (over, details) => { answers['emailrep.io'] = { email: 'a@b.c', reputation: 'high', suspicious: false, ...over, details: { deliverable: true, disposable: false, ...details } }; return of('email', await free.verifyEmailFree('a@example.com')); };
    expect(await ask()).toBe('confirmed/provider/deliverable');
    expect(await ask({}, { disposable: true })).toBe('contradicted/provider/disposable');
    expect(await ask({}, { deliverable: false })).toBe('contradicted/provider/undeliverable');
    expect(await ask({ suspicious: true })).toBe('contradicted/provider/suspicious');
    // the tool turns a missing answer into "deliverable"; its score gives it away
    expect(await ask({}, { deliverable: undefined })).toBe('unknown/none/unavailable');
    expect(await ask({ suspicious: undefined })).toBe('unknown/none/unavailable');
    expect(await ask({ reputation: 'none' })).toBe('unknown/none/unavailable');
  });
  it('abstractapi', async () => {
    vi.stubEnv('ABSTRACT_EMAIL_API_KEY', 'k');
    const ask = async (over) => { answers['emailvalidation.abstractapi.com'] = { email: 'a@b.c', deliverability: 'DELIVERABLE', ...over }; return of('email', await free.verifyEmailFree('a@example.com')); };
    expect(await ask()).toBe('confirmed/provider/deliverable');
    expect(await ask({ is_disposable_email: { value: true } })).toBe('contradicted/provider/disposable');
    expect(await ask({ deliverability: 'UNKNOWN' })).toBe('unknown/none/unavailable');
  });
  it('opencorporates: the first name hit counts only with the number and country the seller gave', async () => {
    vi.stubEnv('OPENCORPORATES_API_KEY', 'k');
    const ask = async (company, context = CONTEXT) => {
      answers['api.opencorporates.com'] = company ? { results: { companies: [{ company: { name: 'TESCO PLC', company_number: '00102498', jurisdiction_code: 'gb', current_status: 'Active', ...company } }] } } : { error: { message: 'Invalid Api Token' } };
      return fromToolResult('business', await free.verifyBusinessFree({ businessName: 'Tesco', registrationNumber: '00102498', country: 'GB' }), context);
    };
    expect(short(await ask({}))).toBe('confirmed/public_list/registered');
    expect(short(await ask({ jurisdiction_code: 'us_de' }, { request: { registrationNumber: '00102498', country: 'US' } }))).toBe('confirmed/public_list/registered');
    expect(short(await ask({ current_status: 'Dissolved' }))).toBe('contradicted/public_list/register_inactive');
    expect(short(await ask({ current_status: 'Something new' }))).toBe('unknown/none/unavailable');
    // another company, so nothing about this seller, not even when it is dissolved
    expect(short(await ask({ company_number: '999', current_status: 'Dissolved' }))).toBe('unknown/none/unavailable');
    expect(short(await ask({ jurisdiction_code: 'fr' }))).toBe('unknown/none/unavailable');
    expect(short(await ask({}, {}))).toBe('unknown/none/not_provided');
    // the tool writes ACTIVE when the register gives no status, so ACTIVE is reported as not known
    expect((await ask({ current_status: null })).facts).toEqual({ numberMatch: true, statusKnown: false });
    // a refused key looks like "not found" in the tool result
    expect(short(await ask(null))).toBe('unknown/none/unavailable');
  });
  it('nominatim: the address exists, or nothing is known', async () => {
    const ask = async (body) => { answers['nominatim.openstreetmap.org'] = body; return of('address', await free.verifyAddressFree({ address: '1 High Street', country: 'GB' })); };
    expect(await ask([{ type: 'house', address: { road: 'High Street', house_number: '1', country_code: 'gb' } }])).toBe('confirmed/public_list/address_exists');
    expect(await ask([{ type: 'city', address: { city: 'London' } }])).toBe('unknown/none/unavailable');
    expect(await ask([{ type: 'postcode', address: { road: 'High Street' } }])).toBe('unknown/none/unavailable');
    expect(await ask([])).toBe('unknown/none/unavailable');
    expect(await ask({ error: 'too many requests' })).toBe('unknown/none/unavailable');
  }, 20000);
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
  const good = { verified: true, isRegistered: true, status: 'ACTIVE', registrationNumber: '00102498', country: 'GB', name: 'Ann Example', sanctionsMatch: false, matches: [], isBlocked: false, stopForumSpam: { appears: false, frequency: 0 },
    ownershipMatch: true, creditScore: 800, isValid: true, isDeliverable: true, isDisposable: false, suspicious: false, riskScore: 0, riskLevel: 'LOW', isProxy: false, isVpn: false, isTor: false, isDatacenter: false, riskIndicators: [],
    documentNumber: 'A12345678', formatCheck: { valid: true }, routingNumber: '021000021', accountNumber: '1234****', routingValidation: { checksumValid: true }, confidence: 0.99, verifiedAt: AT };
  const sources = [...Object.keys(SOURCES), undefined, null, '', 'onfido', 'IP-API', 'ip-api ', 'constructor', '__proto__', 7, ['ip-api'], {}];
  const valid = (r, check) => { expect(r.check).toBe(check); expect(Object.isFrozen(r)).toBe(true); expect(JSON.stringify(r)).not.toMatch(/00102498|A12345678|021000021|1234\*|Ann|\d{5}/); };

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
  });

  it('a missing value never confirms where the check depends on it', () => {
    const needs = { 'ofac-local': ['name', 'sanctionsMatch', 'matches'], stopforumspam: ['stopForumSpam'], 'ip-api': ['isProxy', 'isDatacenter'], abuseipdb: ['isTor', 'isDatacenter', 'riskLevel'],
      emailrep: ['isValid', 'isDeliverable', 'isDisposable', 'suspicious', 'riskScore'], abstractapi: ['isValid', 'isDeliverable', 'isDisposable'], opencorporates: ['isRegistered', 'status', 'registrationNumber', 'country'], nominatim: ['verified', 'riskIndicators'] };
    expect(Object.keys(needs).sort()).toEqual(Object.values(CAN).flat().sort());
    for (const check of Object.keys(CAN)) for (const source of CAN[check]) for (const key of [...needs[source], 'verifiedAt']) for (const v of [null, undefined])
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
    const context = { get sanctionsList() { return boom(); }, get request() { return boom(); } };
    for (const [check, source] of [['sanctions', 'ofac-local'], ['business', 'opencorporates']]) for (const c of [context, null, 5, { sanctionsList: 1, request: 'x' }])
      expect(of(check, { success: true, data: { ...good, source } }, c)).toMatch(/^unknown/);
  });
});
