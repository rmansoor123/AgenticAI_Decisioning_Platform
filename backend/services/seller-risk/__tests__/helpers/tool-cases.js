// Calls of the free onboarding tools with stubbed answers, full and with gaps. The `data` of each was recorded with the tools as they
// were before the honest checks (3c84d06) in tool-data-before.json. One line was updated since: the pattern that the identity check names as
// applied, when its rules changed (8b9270e). One clock, one Math.random, no network.
const ENTRY = { name: 'BLUEBIRD LTD', company_number: '00102498', jurisdiction_code: 'gb', current_status: 'Active', inactive: false, incorporation_date: '2015-03-01', company_type: 'Ltd', opencorporates_url: 'https://opencorporates.com/companies/gb/00102498' };
const BUSINESS = { businessName: 'Bluebird', registrationNumber: '00102498', country: 'GB', businessCategory: 'TOYS' };
const PLACE = { address: '1 High Street', country: 'GB', addressType: 'BUSINESS' };
const oc = (company) => ({ 'api.opencorporates.com': { results: { companies: company ? [{ company }] : [] } } });
const osm = (body) => ({ 'nominatim.openstreetmap.org': body });
const KEY = { ABUSEIPDB_API_KEY: 'k' }, REP = { EMAILREP_API_KEY: 'k' }, ABS = { ABSTRACT_EMAIL_API_KEY: 'k' }, OC = { OPENCORPORATES_API_KEY: 'k' };

/** [tool, argument, answers by host, keys] */
export const TOOL_CASES = [
  ['checkIpReputationFree', '203.0.113.7', { 'ip-api.com': { status: 'success', countryCode: 'NG', country: 'Nigeria', proxy: true, hosting: true, mobile: false, as: 'AS1 X', org: 'X', lat: 1, lon: 2 } }],
  ['checkIpReputationFree', '203.0.113.7', { 'ip-api.com': { status: 'success' } }],
  ['checkIpReputationFree', '203.0.113.7', { 'api.abuseipdb.com': { data: { abuseConfidenceScore: 80, isTor: true, usageType: 'Data Center/Web Hosting/Transit', countryCode: 'DE', isp: 'X', totalReports: 3, lastReportedAt: 'x' } } }, KEY],
  ['checkIpReputationFree', '203.0.113.7', { 'api.abuseipdb.com': { data: {} } }, KEY],
  ['checkIpReputationFree', '203.0.113.7', {}],
  ['checkIpReputationFree', '', {}],
  ['verifyEmailFree', 'a@example.com', { 'emailrep.io': { email: 'x', reputation: 'none', suspicious: true, details: { disposable: true, deliverable: false, spam: true, free_provider: true } } }, REP],
  ['verifyEmailFree', 'a@example.com', { 'emailrep.io': { email: 'x' } }, REP],
  ['verifyEmailFree', 'a@example.com', { 'emailvalidation.abstractapi.com': { email: 'x', deliverability: 'DELIVERABLE', quality_score: '0.9', is_disposable_email: { value: false }, is_mx_found: { value: true } } }, ABS],
  ['verifyEmailFree', 'a@example.com', { 'emailvalidation.abstractapi.com': { email: 'x' } }, ABS],
  ['verifyEmailFree', 'a@example.com', {}],
  ['verifyEmailFree', 'nobody', {}],
  ['screenWatchlistFree', { name: 'Zoran Maldovic', businessName: 'Bluebird Ltd', country: 'GB' }, {}],
  ['screenWatchlistFree', { name: 'José Peñalva', country: 'GB' }, {}],
  ['screenWatchlistFree', { businessName: 'Bluebird Ltd' }, {}],
  ['screenWatchlistFree', {}, {}],
  ['checkFraudDatabasesFree', { email: 'scammer@fake.net', businessName: 'A' }, { 'api.stopforumspam.org': { success: 1, email: { appears: 1, frequency: 3, lastseen: 'x' } } }],
  ['checkFraudDatabasesFree', { email: 'scammer@fake.net', businessName: 'A' }, { 'api.stopforumspam.org': { success: 1, email: {} } }],
  ['checkFraudDatabasesFree', { email: 'scammer@fake.net', phone: '+15550100' }, {}],
  ['verifyBusinessFree', BUSINESS, oc(ENTRY), OC],
  ['verifyBusinessFree', BUSINESS, oc({ name: 'A LTD' }), OC],
  ['verifyBusinessFree', BUSINESS, oc(null), OC],
  ['verifyBusinessFree', BUSINESS, { 'api.opencorporates.com': { error: 'x' } }, OC],
  ['verifyBusinessFree', BUSINESS, {}],
  ['verifyAddressFree', PLACE, osm([{ lat: '1', lon: '2', display_name: 'X', type: 'house', address: { road: 'High Street', house_number: '1', country_code: 'fr', building: 'b' } }])],
  ['verifyAddressFree', PLACE, osm([{ lat: '1', lon: '2', display_name: 'X' }])],
  ['verifyAddressFree', PLACE, osm([])],
  ['verifyAddressFree', PLACE, osm({ error: 'x' })],
  ['verifyAddressFree', PLACE, {}],
  ['verifyBankAccountFree', { accountNumber: '12345678', routingNumber: '0210-0002-1', accountHolderName: 'Ann', country: 'US' }, {}],
  ['verifyIdentityDeterministic', { documentType: 'PASSPORT', documentNumber: 'A12345678', country: 'US' }, {}],
  ['checkFinancialHistoryDeterministic', { businessName: 'A', taxId: '1', country: 'GB' }, {}],
];
export const LISTED = [{ name: 'ZORAN MALDOVIC', sdnType: 'Individual', programs: ['X'] }, { name: 'JOSE PENALVA', sdnType: 'Individual', programs: ['X'] }];
export const START = Date.parse('2026-12-25T12:00:00.000Z');
