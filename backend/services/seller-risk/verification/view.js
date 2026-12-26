// backend/services/seller-risk/verification/view.js — what the seller page shows of the outside checks (seller verification Task 4): for each check
// the newest request with its state, time and answer, and whether that answer counts. An explicit field list: no reference, hash, box, link, key,
// id or fact. Never rejects, so that a failed read or a missing migration does not spoil the rest of the page.
import { isSameBinding, isSameKey, bindingOf } from './binding.js';
import { coded } from './http.js';
import { isReal, resultOf } from './service.js';
import { CHECK_NAMES } from './store.js';
import { isKey } from './token-box.js';

/** The provider answered and only the comparison with what was stated could not decide: the one word that the page gets of the facts. */
function doubtOf({ check, outcome, facts }) {
  if (outcome !== 'unknown') return null;
  if (check === 'identity') return facts.documentVerified === true && facts.nameMatch === null ? 'names_not_compared' : null;
  if (facts.accountFound === true) return 'owner_unclear';
  return facts.accountFound === null ? 'account_unclear' : null;
}
/** No answer that can be used, unless there is a doubt. */
const NO_ANSWER = ['not_answered', 'unavailable', 'not_run'];
const isFinding = (result) => result !== null && result.outcome !== 'unknown';
const told = (result) => ({ outcome: result.outcome, reason: result.reason, at: result.checkedAt, doubt: doubtOf(result) });

function stateOf(row, result, isSetUp) {
  if (row === null) return isSetUp ? 'never_asked' : 'not_set_up';
  if (row.state === 'reserved') return 'starting';
  if (row.state === 'open') return 'waiting';
  return result !== null && NO_ANSWER.includes(result.reason) && doubtOf(result) === null ? 'ended' : 'answered';
}

/** Why the newest answer does not count; null when it does, or when there is nothing in it to count. */
function whyNot(row, result, seller, key) {
  if (row?.state !== 'finished') return null;
  if (result === null) return 'unreadable';
  if (!isFinding(result)) return null;
  if (!isReal(seller)) return 'simulated_seller';
  if (!isKey(key)) return 'no_key';
  if (!isSameKey(row.bound, key)) return 'other_key';
  return isSameBinding(row.bound, bindingOf(seller, row.check, key)) ? null : 'other_details';
}

function checkView(check, row, { seller, config, key, answers, now }) {
  const isSetUp = config[check].status === 'on' && isKey(key), isOpen = row?.state === 'open';
  const result = row?.state === 'finished' ? resultOf(row) : null, notCounted = whyNot(row, result, seller, key);
  const counting = answers.results.find(r => r.check === check && isFinding(r)) ?? null;
  return {
    check, provider: row?.provider ?? (isSetUp ? config[check].provider : null), state: stateOf(row, result, isSetUp),
    asked: row?.startedAt ?? null, until: isOpen ? row.expiresAt : null, isOver: isOpen && Date.parse(row.expiresAt) <= now(),
    answered: row?.answeredAt ?? null, isTest: row?.live === false, answer: result && told(result), notCounted,
    // a finding of an earlier request, unless the newest answer is the one that counts
    counted: counting && !(isFinding(result) && notCounted === null) ? told(counting) : null,
    // the newest answer has its reason already
    setAside: answers.setAside.filter(a => a.check === check && !(a.reason === notCounted && a.finding === (isFinding(result) ? result.outcome : null))).map(({ reason, finding }) => ({ reason, finding })),
  };
}

/**
 * @param {object} seller the stored data of one seller, with sellerId
 * @param {object} parts store, config, key and now of the verification; answersFor of its service
 * @returns {Promise<{ state: 'on'|'off'|'unavailable', checks: object[] }|null>} null when everything is off and nobody was asked, or that cannot be read
 */
export async function verificationView(seller, { store, config, key, answersFor, now = Date.now }) {
  const isOff = CHECK_NAMES.every(c => config[c].status !== 'on');
  try {
    if (!seller?.sellerId) throw coded('seller_missing');
    const rows = await Promise.all(CHECK_NAMES.map(c => store.newestFor(seller.sellerId, c)));
    const isAsked = rows.some(r => r !== null);
    if (isOff && !isAsked) return null;
    // without the key none can count, and each row says so
    const answers = isAsked && isKey(key) ? await answersFor(seller) : { results: [], setAside: [] };
    return { state: isOff ? 'off' : 'on', checks: CHECK_NAMES.map((c, i) => checkView(c, rows[i], { seller, config, key, answers, now })) };
  } catch (error) {
    if (isOff) return null;
    console.warn('[SellerVerification] requests not read:', error?.code ?? error?.name ?? 'error');
    return { state: 'unavailable', checks: [] };
  }
}
