// backend/agents/tools/person-name.js — what a name is worth for a sanctions screening. Pure; used by the screening tool, the onboarding
// agent and the honest assessment (services/seller-risk), so that they judge alike.

// The SDN list is plain ASCII: "José" is compared with it as "Jose" too, or its accents would lower the score.
const LATIN = { ł: 'l', Ł: 'L', ø: 'o', Ø: 'O', đ: 'd', Đ: 'D', ð: 'd', Ð: 'D', þ: 'th', Þ: 'Th', ß: 'ss', æ: 'ae', Æ: 'AE', œ: 'oe', Œ: 'OE', ı: 'i', ə: 'e', Ə: 'E', 'ʻ': "'", 'ʼ': "'", '®': '', '€': '' };

/** The name in plain ASCII, or null for another script. */
export function toPlainLatin(name) {
  if (typeof name !== 'string') return null;
  const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\x20-\x7e]/gu, c => LATIN[c] ?? c)
    .replace(/\p{Pd}/gu, '-').replace(/[\p{Pi}\p{Pf}]/gu, "'").replace(/\s+/g, ' ').trim();
  return /^[\x20-\x7e]*[A-Za-z][\x20-\x7e]*$/.test(plain) ? plain : null;
}

export const isBlank = (n) => n === undefined || n === null || (typeof n === 'string' && n.trim() === '');
const isText = (v) => typeof v === 'string' && v.trim() !== '';

/** In enforce mode the safety hooks put a reference in the place of a longer text. One that is still there when a tool runs has expired. */
const REFERENCE = /\$U-[0-9a-f]{8}/;
export const isReference = (v) => typeof v === 'string' && REFERENCE.test(v);

/** Can be compared with the list. */
export const isReadable = (n) => toPlainLatin(n) !== null && !isReference(n);

const bare = (plain) => plain?.toUpperCase().replace(/[\s\p{P}]/gu, '') || null;
/** The same name but for case, spaces, signs and accents; a name in another script equals nothing here. */
export const nameKey = (n) => bare(toPlainLatin(n));

const PLACEHOLDERS = ['NA', 'NOTAPPLICABLE', 'NOTPROVIDED'];
const PLACEHOLDER_WORDS = ['NONE', 'UNKNOWN', 'TEST', 'NULL', 'UNDEFINED', 'TBD'];
/** The same without spaces and signs, for a field that is not for a name. */
export const PLACEHOLDER_TEXTS = Object.freeze([...PLACEHOLDERS, ...PLACEHOLDER_WORDS]);
/** "xxx", "aaaa yyy"; two equal letters ("Oo") only when nothing else is there. */
const isOneLetter = (word) => /^([A-Z])\1{2,}$/.test(word);
/** What is typed into a field that must not stay empty: "N/A", "unknown", "TBD", "-", "xxx". "Test Averin" and "Na Li" are names. */
function isPlaceholder(name) {
  const plain = toPlainLatin(name);
  if (plain === null) return !/\p{L}/u.test(name);   // another script can be a name, signs and digits cannot
  return !/[A-Za-z]{2}/.test(plain) || PLACEHOLDERS.includes(bare(plain)) || /^([A-Z])\1+$/.test(bare(plain))
    || plain.toUpperCase().match(/[A-Z]+/g).every(w => PLACEHOLDER_WORDS.includes(w) || isOneLetter(w));
}

/** The name of the company in the field for the person names nobody, and nor does a placeholder. `companyName`: null for a sole trader, who may trade under their own
 *  name. Whether the name can be read is another question (isReadable). */
export function namesPerson(name, companyName) {
  return isText(name) && !isPlaceholder(name) && (nameKey(name) === null || nameKey(name) !== nameKey(companyName));
}

const PERSON_FORMS = ['SOLETRADER', 'SOLEPROPRIETOR', 'SOLEPROPRIETORSHIP', 'INDIVIDUAL'];
export const isSoleTrader = (businessType) => isText(businessType) && PERSON_FORMS.includes(businessType.toUpperCase().replace(/[^A-Z]/g, ''));
