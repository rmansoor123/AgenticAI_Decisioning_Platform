// backend/services/seller-risk/verification/binding.js — what a check was about (seller verification Task 2): keyed fingerprints of the details
// that count for it, taken at the start and compared when the answer comes and whenever it is used. Pure.
import { fingerprintsOf } from '../links/fingerprint.js';
import { isKey, keyedHash } from './token-box.js';

const isText = (v) => typeof v === 'string' && v.trim() !== '';
/** As in the honest assessment (seller-risk/assess.js). */
export const personOf = (seller) => [seller?.name, seller?.accountHolderName].find(isText) ?? null;

const spelling = (v) => String(v).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const stated = (v) => (typeof v === 'string' || typeof v === 'number' ? spelling(v) : v === undefined || v === null ? '' : JSON.stringify(v));

/** By the rules of S2; what those cannot read has a hash of its spelling, so that a change is noticed all the same. */
function detail(kind, seller, values, key) {
  const print = fingerprintsOf(seller, { key }).find(p => p.kind === kind)?.fingerprint;
  const text = values.map(stated).join('|');
  return print ?? (/[^|]/.test(text) ? keyedHash(kind, text, key) : null);
}
const nameOf = (label, value, key) => (isText(value) ? keyedHash(label, spelling(value), key) : null);

const DETAILS = {
  identity: (s, key) => ({ document: detail('document', { documentNumber: s.documentNumber, country: s.country }, [s.documentNumber], key) }),
  // read as a US account, as the check does
  bank: (s, key) => ({ account: detail('bankAccount', { routingNumber: s.routingNumber, accountNumber: s.accountNumber, country: 'US' }, [s.routingNumber, s.accountNumber], key) }),
};

const keyMark = (key) => keyedHash('key', 'id', key);
/** Whether a binding was made with this key. With another one nothing can be compared, which is not "other details". */
export const isSameKey = (binding, key) => isKey(key) && binding?.key === keyMark(key);

/** @returns {object|null} null without a key; a detail that is not stated is null */
export function bindingOf(seller, check, key) {
  if (!isKey(key)) return null;
  return { person: nameOf('person', personOf(seller), key), business: nameOf('business', seller.businessName, key), ...DETAILS[check](seller, key), key: keyMark(key) };
}

const isBinding = (b) => b !== null && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length > 0;
export const isSameBinding = (a, b) => isBinding(a) && isBinding(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => Object.hasOwn(b, k) && a[k] === b[k]);
