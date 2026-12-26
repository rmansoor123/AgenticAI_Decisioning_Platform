// backend/services/seller-risk/verification/company-names.js — does the field for the person hold the name of a company (seller
// verification Task 1)? person-name.js only knows the same spelling; here the legal form does not count. Pure.
import { namesPerson } from '../../../agents/tools/person-name.js';
import { wordsOf } from './names.js';

/** No person is called so. */
const FORMS = new Set(['ltd', 'limited', 'llc', 'inc', 'incorporated', 'corp', 'corporation', 'plc', 'llp', 'gmbh', 'ohg', 'sarl', 'srl', 'bv', 'aps', 'pty', 'pte', 'pvt', 'ltda', 'eirl', 'sprl', 'kft', 'sro', 'ooo']);
/** Surnames too ("Ann Co", "Ann Sas"): at the end they make it a company only when the document does not say otherwise. */
const ALSO_NAMES = new Set(['co', 'company', 'sa', 'ag', 'kg', 'ug', 'ab', 'as', 'nv', 'oy', 'lp', 'se', 'rl', 'cv', 'spol', 'sas', 'spa']);

const isForm = (w) => FORMS.has(w) || ALSO_NAMES.has(w);
export const hasLegalForm = (name) => typeof name === 'string' && wordsOf(name).some(w => FORMS.has(w));

/** The name without "The" and the legal form at its end. */
function coreOf(name) {
  const words = typeof name === 'string' ? wordsOf(name) : [];
  if (words[0] === 'the') words.shift();
  while (words.length > 1 && isForm(words.at(-1))) words.pop();
  return words.join('');
}

/** Whether `name` may count as the name of a person who is not on a document. */
export function statesPerson(name, businessName) {
  if (!namesPerson(name, businessName) || hasLegalForm(name) || ALSO_NAMES.has(wordsOf(name).at(-1))) return false;
  return coreOf(name) === '' || coreOf(name) !== coreOf(businessName);
}
