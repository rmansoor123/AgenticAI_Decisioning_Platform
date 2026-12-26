// The answer of the honest-assessment route for a seller with these stored requests of outside checks, made by the real service and views;
// only the table is a stand-in. Used by the tests and by the fixtures of the page.
import { honestAssessmentView } from '../../view.js';
import { assessSeller } from '../../assess.js';
import { checkResult, unknownResult } from '../../checks/result.js';
import { bindingOf } from '../../verification/binding.js';
import { createVerificationService } from '../../verification/service.js';
import { verificationView } from '../../verification/view.js';

export const NOW = Date.parse('2026-12-26T12:00:00.000Z');
export const KEY = 'ab'.repeat(32), OTHER_KEY = 'cd'.repeat(32);
export const SELLER = Object.freeze({
  sellerId: 'SLR-1', status: 'ACTIVE', name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', routingNumber: '110000000', accountNumber: '1111222233', country: 'US',
  onboardingRiskAssessment: { decision: 'REVIEW', riskScore: 40, evaluatedAt: '2026-12-25T12:00:00.000Z' },
});
const DOT = { businessName: 'Invented Crates Ltd.' };
const PROVIDER = { identity: 'stripe', bank: 'plaid' }, SOURCE = { identity: 'stripe-identity', bank: 'plaid' };
const FACTS = { identity: { nameMatch: true }, bank: { ownershipMatch: true } };
const time = (hour) => new Date(NOW - hour * 3_600_000).toISOString();

/** hour: how many hours ago it was asked; the answer comes an hour later. */
const row = (check, hour, over = {}) => ({
  id: `11111111-2222-4333-8444-${String(hour).padStart(12, '0')}`, sellerId: 'SLR-1', check, provider: PROVIDER[check], ref: 'slv_secretref', box: 'v1.secretbox', state: 'finished', startedAt: time(hour), answeredAt: time(hour - 1), expiresAt: time(hour - 48),
  bound: bindingOf(SELLER, check, KEY), result: null, live: true, code: 'secret_code', cleanup: 'secret_cleanup', ...over,
});
const finding = (check, outcome, reason, at) => checkResult({ check, outcome, reason, basis: 'provider', source: SOURCE[check], simulated: false, checkedAt: at, facts: outcome === 'confirmed' ? FACTS[check] : {} });
export const confirmed = (check, hour = 30, over) => row(check, hour, { result: finding(check, 'confirmed', 'verified', time(hour - 1)), ...over });
export const against = (check, hour = 30, reason = 'mismatch', over) => row(check, hour, { result: finding(check, 'contradicted', reason, time(hour - 1)), ...over });
export const nothing = (check, hour = 30, reason = 'not_answered', over) => row(check, hour, { result: unknownResult(check, reason, { source: SOURCE[check], checkedAt: time(hour - 1) }), ...over });
/** The provider answered and only the comparison is in doubt; the facts are those of the adapters. */
export const doubtful = (check, reason, facts) => row(check, 30, { result: unknownResult(check, reason, { source: SOURCE[check], checkedAt: time(29), facts }) });
const DOCUMENT_ONLY = { documentVerified: true, nameMatch: null };
export const testAnswer = (check, hour = 30) => nothing(check, hour, 'simulated_source', { live: false });
export const waiting = (check, hour = 5, over) => row(check, hour, { state: 'open', answeredAt: null, ...over });
const withOtherKey = (request) => ({ ...request, bound: bindingOf(SELLER, request.check, OTHER_KEY) });
const about = (request, details) => ({ ...request, bound: bindingOf({ ...SELLER, ...details }, request.check, KEY) });

const ON = (check) => ({ status: 'on', reason: null, provider: PROVIDER[check], live: true });
const OFF = { status: 'off', reason: 'not_configured', provider: null, live: false };
export const CONFIG = { both: { identity: ON('identity'), bank: ON('bank'), dailyLimit: 20 }, identityOnly: { identity: ON('identity'), bank: OFF, dailyLimit: 20 }, off: { identity: OFF, bank: OFF, dailyLimit: 20 } };

const byTime = (list) => list.toSorted((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
const rank = (r) => (['confirmed', 'contradicted'].includes(r.result?.outcome) ? 0 : r.live ? 1 : 2);
/** Answers the two reads of the page as store.js does. */
const storeOf = (rows, failing) => ({
  async newestFor(_id, check) {
    if (failing) throw Object.assign(new Error('down'), { code: 'query_failed' });
    return byTime(rows).find(r => r.check === check && (r.state !== 'finished' || r.result !== null)) ?? null;
  },
  latestFor: async () => byTime(rows.filter(r => r.state === 'finished' && r.result !== null)).toSorted((a, b) => rank(a) - rank(b)),
});

/** @param state requests: rows of the table; assessed: the ones that the stored assessment was made with (all by default); then and now: how the
 *    seller differed at the assessment and differs today; honest: false for a seller without an assessment */
export async function answerOf({ requests = [], config = CONFIG.both, key = KEY, then = {}, now = {}, assessed = requests, renewedAt, honest = true, failing = false }) {
  const serviceOf = (store, k) => createVerificationService({ store, adapters: {}, config, readSeller: async () => null, key: k, now: () => NOW });
  const sellerThen = { ...SELLER, ...then };
  const made = honest && await assessSeller({
    sellerData: sellerThen, evidence: [], screenPerson: async () => null, findDuplicates: async () => [], now: () => NOW - 24 * 3_600_000, hashKey: KEY,
    ...(assessed.length > 0 && { verified: await serviceOf(storeOf(assessed), KEY).answersFor(sellerThen) }),
  });
  const seller = JSON.parse(JSON.stringify({ ...SELLER, ...now, ...(honest && { honestAssessment: { ...made, ...(renewedAt && { renewedAt }) } }) }));
  const store = storeOf(requests, failing);
  const verification = await verificationView(seller, { store, config, key, answersFor: serviceOf(store, key).answersFor, now: () => NOW });
  return { ...honestAssessmentView(seller, { key }), ...(verification && { verification }) };
}

const renewedAt = '2026-12-26T09:00:00.000Z';
/** One for every state of the section. */
export const STATES = {
  'off-never-asked': { config: CONFIG.off },
  'off-with-old-answers': { config: CONFIG.off, requests: [confirmed('identity')], renewedAt },
  'off-while-waiting': { config: CONFIG.off, requests: [waiting('bank')] },
  'never-asked': {},
  'one-not-set-up': { config: CONFIG.identityOnly },
  'waiting-for-the-seller': { requests: [waiting('identity'), waiting('bank')] },
  'waiting-with-test-keys': { requests: [waiting('identity', 5, { live: false })] },
  'time-is-over': { requests: [waiting('identity', 60)] },
  'being-started': { requests: [row('bank', 1, { state: 'reserved', answeredAt: null })] },
  'both-confirmed': { requests: [confirmed('identity'), confirmed('bank')], renewedAt },
  'both-against': { requests: [against('identity'), against('bank')], renewedAt },
  'document-did-not-pass': { requests: [against('identity', 30, 'not_verified')], renewedAt },
  'ended-without-an-answer': { requests: [nothing('identity'), nothing('bank', 30, 'unavailable')], renewedAt },
  'cannot-be-handled': { requests: [nothing('identity', 30, 'not_supported'), nothing('bank', 30, 'not_provided')], renewedAt },
  'document-with-a-short-form': { requests: [doubtful('identity', 'not_supported', DOCUMENT_ONLY)], renewedAt },
  'document-in-another-script': { requests: [doubtful('identity', 'not_supported', DOCUMENT_ONLY)], renewedAt },
  'account-with-a-doubtful-owner': { requests: [doubtful('bank', 'not_answered', { accountFound: true })], renewedAt },
  'account-under-another-code': { requests: [doubtful('bank', 'not_answered', { accountFound: null })], renewedAt },
  'details-changed-while-asked': { requests: [nothing('bank', 30, 'not_run')], renewedAt },
  'test-answers': { requests: [testAnswer('identity'), testAnswer('bank')], renewedAt },
  'earlier-finding-counts': { requests: [against('identity', 40), nothing('identity', 20), confirmed('bank', 40), waiting('bank')], renewedAt },
  'details-changed-since': { requests: [confirmed('identity'), confirmed('bank')], now: { accountNumber: '9999888877' }, renewedAt },
  'full-stop-after-a-contradiction': { requests: [against('bank')], now: DOT, renewedAt },
  'full-stop-then-another-answer': { requests: [against('bank', 40), about(confirmed('identity', 10), DOT)], then: DOT, now: DOT, renewedAt },
  'key-just-changed': { requests: [against('identity'), confirmed('bank')], key: OTHER_KEY, renewedAt },
  'key-changed-and-renewed': { requests: [withOtherKey(against('identity')), confirmed('bank', 10)], renewedAt },
  'set-aside-behind-a-newer-answer': { requests: [withOtherKey(against('identity', 40)), nothing('identity', 5)], renewedAt },
  'key-is-missing': { requests: [confirmed('identity')], key: null, renewedAt },
  'answer-unreadable': { requests: [row('identity', 30, { result: { outcome: 'confirmed', reason: 'invented' } })], renewedAt },
  'not-in-the-assessment-yet': { requests: [against('identity')], assessed: [] },
  'marked-as-simulated': { requests: [confirmed('identity')], now: { simulated: true }, renewedAt },
  'could-not-be-read': { failing: true },
  'no-assessment': { requests: [confirmed('identity')], honest: false },
};
