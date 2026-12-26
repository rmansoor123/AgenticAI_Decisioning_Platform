// backend/services/seller-risk/links/kinds.js — which details of a seller are compared with those of others, and when two spellings are
// the same value (plan S2 Task 1). Pure. The normalised values are readable: only fingerprint.js may take them, nothing else.
//
// TREATED AS EQUAL, and why no two different values meet there:
//   everywhere    case (only where it can be undone: "ß" and "ı" stay), composed or decomposed accents, full-width characters, digits of
//                 every script, invisible characters. Accents stay: "Café" is not "Cafe".
//   numbers       every sign and space — they only group digits; the usual labels ("EIN", "TAX-", "Passport No."); a JSON number is the
//                 text of its digits. Kept: leading zeros, look-alikes (O and 0). An SSN and an EIN with the same digits are not told apart.
//   tax id and    from 8 characters in every country, so that a returning seller cannot hide by stating another one; the numbers of two
//   document      countries may clash there, which is possible but rare. Shorter ones count within the stated country only.
//                 11 digits can be two German tax numbers: 133/815/08159 and 133/8150/8159 differ, and without the slashes it is both.
//   register      number within its country, because registers count from 1 everywhere; a German HRB number needs its court.
//   bank account  code and number together, within the country of the code: told by the code itself (IFSC, check digit of US codes), else the
//                 stated one if its codes have this length, else every country whose codes have. A valid IBAN holds both, so neither the code
//                 beside it nor the country counts; a CLABE holds the Mexican code and number. An IBAN and the same account in national form
//                 are NOT recognised as equal.
//   e-mail        +tag (design), dots and googlemail.com at Gmail, which delivers them to one mailbox.
//   phone         national form with the country of the seller = international form; "(0)" and the 0 after the country code. Without a
//                 known country a national number is none: the same digits exist in several countries.
//   address       signs, except between digits ("12/3", "1/23" and "123" are three houses); St, Rd, Ave, Blvd, Ln, Dr; the country of the
//                 seller at the end. It counts within the country.
//   website       host without "www."; no path, therefore no platforms where the path names the shop.
//   internet addr. notations of one address; never a network.
//   business name signs between words, dots and apostrophes, "&" = "and", Ltd = Limited, Inc, Corp, Co at the end. Ltd and Inc differ.
//
// NOT COMPARED: what is not stated, placeholders, test values, references of the quarantine, and values that say nothing about the seller
// (private address, page on a platform). Everything else that cannot be read (masked, prose, unclear country, wrong type or length) is
// UNREADABLE and reported by its kind, so that a detail cannot be hidden by the way it is written.
import { isIP, BlockList } from 'net';
import { domainToASCII } from 'url';
import { SIMULATED_SCAN } from '../../business/seller-onboarding/simulated-scan.js';
import { isReference } from '../../../agents/tools/person-name.js';

export const KINDS = Object.freeze({
  taxId: 'strong', bankAccount: 'strong', document: 'strong', register: 'strong',
  email: 'medium', phone: 'medium',
  address: 'weak', website: 'weak', ip: 'weak', businessName: 'weak',
});

/** An own plain field; a getter is not run, an inherited field not seen. */
const own = (obj, field) => (obj !== null && typeof obj === 'object' ? Object.getOwnPropertyDescriptor(obj, field)?.value : undefined);

/** Stated, but it cannot be compared. null: nothing to compare. */
const UNREADABLE = Symbol('unreadable');

// ---- text ----
const DIGIT = /^\p{Nd}$/u;
/** The digits of a script follow each other from 0 to 9. */
function westernDigit(c) {
  const code = c.codePointAt(0);
  let first = code;
  while (DIGIT.test(String.fromCodePoint(first - 1))) first--;
  return String((code - first) % 10);
}
const upper = (c) => { const u = c.toUpperCase(); return u.length === c.length && u.toLowerCase() === c ? u : c; };
const oneSpelling = (text) => text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').normalize('NFC')
  .replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/(?![0-9])\p{Nd}/gu, westernDigit)
  .replace(/\p{Ll}/gu, upper).replace(/\s+/g, ' ').trim();

const NO_VALUE = new Set(['NA', 'NO', 'NONE', 'NIL', 'NULL', 'UNDEFINED', 'UNKNOWN', 'TBD', 'TBC', 'TBA', 'PENDING', 'APPLIED', 'APPLIEDFOR', 'PLACEHOLDER', 'NOTPROVIDED', 'NOTAVAILABLE', 'NOTAPPLICABLE', 'NOTYET', 'NONEYET', 'COMINGSOON']);
const onlyKeys = (text) => text.replace(/[^\p{L}\p{N}]/gu, '');
const isNothing = (v) => { if (v === undefined || v === null) return true; if (typeof v !== 'object') return false; for (const _ in v) return false; return true; };

const isWholeReference = (v) => typeof v === 'string' && v.length < 100 && isReference(v) && /^\S+$/.test(v.trim()) && v.trim().length === 11;   // $U- and 8 characters

/** The text in one spelling, null or UNREADABLE. The length is looked at first, so that a huge text costs nothing. */
function tidy(value, max) {
  if (typeof value !== 'string') return isNothing(value) ? null : UNREADABLE;
  if (value.length > max) return UNREADABLE;
  if (isReference(value)) return isWholeReference(value) ? null : UNREADABLE;   // text beside a reference would hide the text
  if (!value.isWellFormed()) return UNREADABLE;
  const text = oneSpelling(value);
  if (MASK.test(text)) return UNREADABLE;
  const key = onlyKeys(text);
  return key === '' || NO_VALUE.has(key) ? null : text;
}
/** normalise(text) for a text that can be read. */
const read = (value, max, normalise) => { const text = tidy(value, max); return typeof text === 'string' ? normalise(text) : text; };
const MASK = /[*•●▪■…]/;
const count = (text, re) => text.match(re)?.length ?? 0;

// ---- test values and placeholders ----
const steps = (digits, by) => [...digits].every((d, i) => i === 0 || Number(d) === (Number(digits[i - 1]) + by + 10) % 10);
/** 000000, 7777777, 12345678, 0987654321. Fewer than four digits say nothing. */
const isSequence = (digits) => {
  if (digits.length < 4) return false;
  const d = digits.replace(/^0+/, '');
  return d === '' || steps(digits, 0) || (d.length >= 4 && [0, 1, -1].some(by => steps(d, by)));
};
const isTestNumber = (digits) => isSequence(digits) || (digits.length >= 6 && /^(\d{1,3})\1+$/.test(digits));
/** 20-20-20 and 400-400 are real bank codes. */
const isTestCode = (digits) => isSequence(digits) || /^(\d{3})\1{2,}$/.test(digits);
const PLACEHOLDER = 'TEST|SAMPLE|DEMO|DUMMY|EXAMPLE|FAKE|PLACEHOLDER|PENDING|UNKNOWN|NOTPROVIDED|NOTAVAILABLE|NOTAPPLICABLE|APPLIED|NONE|NULL|UNDEFINED';
const HAS_PLACEHOLDER = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:${PLACEHOLDER})(?!\\p{L})|TB[ACD](?![\\p{L}\\p{N}]))`, 'u');
const IS_PART = /(?<!\p{L})(?:ENDING|ENDS|LAST ?FOUR|LAST ?4)(?!\p{L})/u;   // "ending in 9482"
/** Published examples and collective numbers: the Mexican tax ids for "the public" and "a foreigner", US numbers from advertisements, IBANs of the manuals. */
const PUBLISHED = new Set(['XAXX010101000', 'XEXX010101000', '078051120', '219099999', 'GB82WEST12345698765432', 'GB29NWBK60161331926819', 'DE89370400440532013000', 'FR1420041010050500013M02606']);

// ---- numbers ----
const MAX_NUMBER_TEXT = 64;
/** Words that people write beside a number. One that is written together with it goes only when the whole is no number itself (isWhole). Not in the lists: what is also the beginning of real numbers (DL, ID, RC, SC). */
const labels = (words, { glued = 3, isWhole = () => false } = {}) => {
  const list = words.split(' ');
  const word = `(?:${words.replaceAll(' ', '|')})`;
  const more = `(?:${words.replaceAll(' ', '|')}|ID|NO|NR|NUM|NUMBER|NUMERO|CODE|CARD)`;
  const alone = `(?:${list.filter(w => /^\w+$/.test(w) && w.length >= glued).join('|')})`;
  return { isWhole, apart: new RegExp(`(?<![\\p{L}\\p{N}])(?:${word}|NUMBER)(?:[^\\p{L}\\p{N}]+${more})*(?![\\p{L}\\p{N}])`, 'gu'), glued: new RegExp(`^${alone}(?=\\d+$)|(?<=^\\d+)${alone}$|^IBAN(?=[A-Z]{2}\\d{2})`) };
};
/** SBIN0001234: bank, 0, branch; the branches of a bank count from 1. */
const isIfsc = (code) => /^[A-Z]{4}0(?!0{6})[A-Z0-9]{6}$/.test(code);
/** PAN850101123: a Mexican tax id, initials, date and three more; the initials may look like a label. */
const isRfc = (number) => /^\p{L}{3,4}\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[A-Z0-9]{3}$/u.test(number);
const TAX = labels('EIN FEIN SSN ITIN TIN TAX TAXID VAT GST GSTIN ABN TFN PAN RFC CPF CNPJ UTR SIN SIREN SIRET NIF TVA UST USTID USTIDNR STEUERNUMMER STEUERNR STEUER STNR INSURANCE NATIONAL FEDERAL EMPLOYER', { isWhole: isRfc });
const DOCUMENT = labels('PASSPORT REISEPASS PASSEPORT PASAPORTE PASSAPORTE LICENSE LICENCE DRIVER DRIVERS DRIVING DOCUMENT IDENTITY NATIONAL PERSONALAUSWEIS AADHAAR CURP', { glued: 6 });   // three letters and digits are a Mexican licence
const REGISTER = labels('REG REGISTER REGISTRATION REGISTERED COMPANY BUSINESS CRN ACN ABN CIN SIREN SIRET CNPJ HANDELSREGISTER HANDELSREGISTERNUMMER AMTSGERICHT');
const BANK_CODE = labels('ABA RTN ROUTING SORT SORTCODE BLZ BANKLEITZAHL IFSC IFS BSB BANK BRANCH TRANSIT AGENCIA', { isWhole: isIfsc });
const ACCOUNT = labels('ACCOUNT ACCT ACC A/C IBAN KONTO KONTONUMMER KONTONR KTO CLABE CUENTA CONTA COMPTE CHECKING SAVINGS');

/** A mathematical or other variant of a Latin letter. */
const plainLetter = (c) => { const k = c.normalize('NFKC'); return /^[A-Za-z]$/.test(k) ? k.toUpperCase() : c; };

/** A number of an office or a bank without signs and labels. isReal(number): a form that needs no further look. */
function numberOf(value, { label, min, max, digits, isTest = isTestNumber, isReal = () => false }) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return UNREADABLE;   // a larger one has lost digits
    value = String(value);
  }
  return read(value, MAX_NUMBER_TEXT, (text) => {
    if (/([\p{Pd}._#])\1{2}/u.test(text) || IS_PART.test(text)) return UNREADABLE;
    const named = text.replace(/(?<=\d)\p{M}+/gu, '').replace(label.apart, ' ').trim();
    const whole = named.replace(/[\p{P}\p{S}\p{Z}\p{Cc}]/gu, '').replace(/(?![A-Z])\p{L}/gu, plainLetter);
    const bare = label.isWhole(whole) ? whole : whole.replace(label.glued, '');
    if (bare === '' || PUBLISHED.has(bare)) return null;
    const figures = bare.replace(/\D/g, '');
    if (HAS_PLACEHOLDER.test(text)) return figures.length >= 6 && !isTest(figures) ? UNREADABLE : null;
    if (isReal(bare)) return bare;
    if (/^0+$/.test(bare) || isTest(figures)) return null;
    const isSentence = count(named, /(?<![^ ])\p{L}{3,}(?![^ ])/gu) - count(named, /(?<![^ ])HR[AB](?![^ ])/g) >= 2;
    // Greek and Cyrillic letters look like Latin ones and stand in no number of these countries
    return isSentence || !/^[\p{L}0-9]+$/u.test(bare) || /[\p{Script=Greek}\p{Script=Cyrillic}]/u.test(bare) || bare.includes('XXX') || bare.length < min || bare.length > max || figures.length < digits ? UNREADABLE : bare;
  });
}
const LONG_NUMBER = 8;
/** A short number is given out in many countries, so it counts within the stated one; without a known country it cannot be compared. */
function scoped(number, country) {
  if (typeof number !== 'string' || number.length >= LONG_NUMBER) return number;
  return country === null ? UNREADABLE : `${country}|${number}`;
}
/** 11 digits of a German tax number: district, area and number have 3/3/5 digits, in one state 3/4/4. */
const TAX_SHAPES = [/^(\d{3})(\d{3})(\d{5})$/, /^(\d{3})(\d{4})(\d{4})$/];
function taxIdsOf(value, country) {
  const number = numberOf(value, { label: TAX, min: 6, max: 30, digits: 4 });
  if (typeof number !== 'string' || !/^\d{11}$/.test(number)) return [scoped(number, country)];
  const forms = TAX_SHAPES.map(shape => number.replace(shape, '$1/$2/$3'));
  const written = typeof value === 'string' ? oneSpelling(value).replace(/ /g, '') : '';
  const stated = forms.filter(f => written.includes(f));
  return stated.length > 0 ? stated : forms;
}
/** German documents may hold few digits; Canadian ones have six characters in the catalog. */
const documentOf = (value, country) => scoped(numberOf(value, { label: DOCUMENT, min: 6, max: 30, digits: 1 }), country);

function registerOf(value, country) {
  const number = numberOf(value, { label: REGISTER, min: 6, max: 40, digits: 4 });
  if (typeof number !== 'string') return number;
  if (country === null) return UNREADABLE;
  const german = country === 'DE' ? /^(\p{L}*)HR([AB])(\d+)(\p{L}*)$/u.exec(number) : null;
  if (!german) return `${country}|${number}`;
  const court = german[1] + german[4];
  return court.length <= 2 ? UNREADABLE : `DE|HR${german[2]}${german[3]}${court}`;
}

function isIban(text) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(text)) return false;
  const digits = (text.slice(4) + text.slice(0, 4)).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
  return [...digits].reduce((rest, d) => (rest * 10 + Number(d)) % 97, 0) === 1;
}
const weigh = (digits, each) => [...digits].reduce((sum, d, i) => sum + each(Number(d) * [3, 7, 1][i % 3]), 0) % 10;
const isUsCode = (code) => /^\d{9}$/.test(code) && !/^0+$/.test(code) && weigh(code, n => n) === 0;
const isClabe = (number) => /^\d{18}$/.test(number) && (10 - weigh(number.slice(0, 17), n => n % 10)) % 10 === Number(number[17]);
const CODE_LENGTHS = { US: [9], GB: [6], CA: [8, 9], DE: [8], FR: [10], AU: [6], NG: [6, 9], BR: [7], MX: [6], JP: [7], ZA: [6] };

/** The code within its country, or within each one it can belong to; null or UNREADABLE as for a number. */
function bankCodesOf(value, country) {
  // A BIC names no branch, so the account beside it would not be unique.
  const code = numberOf(value, { label: BANK_CODE, min: 4, max: 11, digits: 4, isTest: isTestCode, isReal: isIfsc });
  if (typeof code !== 'string') return code;
  if (isIfsc(code)) return [`IN|${code}`];
  if (!/^\d+$/.test(code)) return UNREADABLE;
  if (isUsCode(code)) return [`US|${code}`];
  const lengths = Object.hasOwn(CODE_LENGTHS, country ?? '') ? CODE_LENGTHS[country] : [];
  // a lost zero comes back where all codes of the country have one length; the check digit has to agree if there is one
  if (country === 'US' && code.length < 9 && isUsCode(code.padStart(9, '0'))) return [`US|${code.padStart(9, '0')}`];
  if (typeof value === 'number') {
    if (country === 'CA' && code.length === 8) return [`CA|0${code}`, `CA|${code}`];
    if (country !== 'US' && lengths.length === 1 && code.length < lengths[0]) return [`${country}|${code.padStart(lengths[0], '0')}`];
  }
  if (lengths.includes(code.length)) return [`${country}|${code}`];
  const possible = Object.keys(CODE_LENGTHS).filter(c => CODE_LENGTHS[c].includes(code.length));
  // the stated country has no such codes, or we do not know them: then it is one more possibility
  const all = OTHER_COUNTRIES.has(country) ? [...possible, country] : possible;
  return all.length > 0 ? all.map(c => `${c}|${code}`) : UNREADABLE;
}
/** One stated part is a stated detail: without the other it cannot be compared. */
function bankAccountsOf(code, number, country) {
  const account = numberOf(number, { label: ACCOUNT, min: 6, max: 34, digits: 4 });
  const read = bankCodesOf(code, country);
  if (typeof account !== 'string') return [account === null && read === null ? null : UNREADABLE];
  if (isIban(account)) return [`IBAN|${account}`];
  const codes = Array.isArray(read) ? read : [];
  if (isClabe(account) && !codes.some(c => c.startsWith('IN|') || isUsCode(c.slice(3)))) return [`MX|${account.slice(0, 6)}|${account.slice(6, 17)}`];
  // or the code stands in the field for the number once more
  if (codes.length === 0 || codes.some(c => account.includes(c.slice(3)))) return [UNREADABLE];
  return codes.map(c => `${c}|${account}`);
}

// ---- country: only says where a number or an address counts, never compared itself ----
const COUNTRY_NAMES = {
  US: ['US', 'USA', 'U S', 'U S A', 'UNITED STATES', 'UNITED STATES OF AMERICA', 'AMERICA'],
  GB: ['UK', 'GB', 'GBR', 'U K', 'G B', 'GREAT BRITAIN', 'BRITAIN', 'UNITED KINGDOM', 'ENGLAND', 'SCOTLAND', 'WALES', 'NORTHERN IRELAND'],
  CA: ['CA', 'CAN', 'CANADA'], DE: ['DE', 'DEU', 'GER', 'GERMANY', 'DEUTSCHLAND'], FR: ['FR', 'FRA', 'FRANCE'], AU: ['AU', 'AUS', 'AUSTRALIA'], IN: ['IN', 'IND', 'INDIA', 'BHARAT'], NG: ['NG', 'NGA', 'NIGERIA'],
  BR: ['BR', 'BRA', 'BRAZIL', 'BRASIL'], MX: ['MX', 'MEX', 'MEXICO', 'MÉXICO'], JP: ['JP', 'JPN', 'JAPAN', 'NIPPON'], ZA: ['ZA', 'ZAF', 'RSA', 'SOUTH AFRICA'],
};
const COUNTRY_OF = new Map(Object.entries(COUNTRY_NAMES).flatMap(([code, names]) => names.map(n => [n.replaceAll(' ', ''), code])));
/** The other ISO 3166 codes: a code that no country has is no country. */
const OTHER_COUNTRIES = new Set(('AD AE AF AG AI AL AM AO AQ AR AS AT AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BS BT BV BW BY BZ CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO '
  + 'GA GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IO IQ IR IS IT JE JM JO KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MY MZ '
  + 'NA NC NE NF NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZM ZW').split(' '));
/** The code of the country, or null when it is not stated or not known. */
function countryOf(value) {
  if (typeof value !== 'string' || value.length > 60 || !value.isWellFormed()) return null;
  const key = onlyKeys(oneSpelling(value)).replace(/^THE(?=.{4})/, '');
  return COUNTRY_OF.get(key) ?? (OTHER_COUNTRIES.has(key) ? key : null);
}

// ---- e-mail and phone ----
const NO_MAILBOX = new Set(['NONE', 'NA', 'N/A', 'NOMAIL', 'NOEMAIL', 'NO-EMAIL', 'NOREPLY', 'NO-REPLY', 'UNKNOWN', 'NOTPROVIDED', 'PLACEHOLDER', 'NULL', 'UNDEFINED']);
const EXAMPLE_MAILBOX = new Set(['SELLER', 'TEST', 'USER', 'NAME', 'YOU', 'YOUR', 'YOURNAME', 'EMAIL', 'MAIL', 'EXAMPLE', 'JOHN.DOE', 'JOHNDOE', 'JANE.DOE', 'ADMIN', 'INFO']);
const EXAMPLE_HOSTS = new Set(['example.com', 'example.org', 'example.net', 'test.com', 'domain.com', 'yourdomain.com']);

/** A host name of at least two parts in its ASCII form, or null. */
function hostOf(text) {
  const host = domainToASCII(text).toLowerCase().replace(/\.$/, '');
  return host.length <= 253 && /^(?:[a-z0-9_-]{1,63}\.)+(?=[a-z0-9-]*[a-z])[a-z0-9-]{2,63}$/.test(host) ? host : null;
}
const emailOf = (value) => read(value, 254, (text) => {
  const [box, domain, ...more] = text.split('@');
  const typed = domain && more.length === 0 && /^[\p{L}\p{M}\p{N}.!#$%&'/=?^_`{|}~+-]+$/u.test(box) ? hostOf(domain) : null;
  if (typed === null) return UNREADABLE;
  const host = typed === 'googlemail.com' ? 'gmail.com' : typed;
  const untagged = box.replace(/\+.*$/, '');
  const local = host === 'gmail.com' ? untagged.replaceAll('.', '') : untagged;
  if (local === '') return UNREADABLE;
  return /^X+$/.test(local) || NO_MAILBOX.has(local) || (EXAMPLE_HOSTS.has(host) && EXAMPLE_MAILBOX.has(local)) ? null : `${local}@${host}`;
});

/** code: of the country; exit: dialled for other countries (00 is known everywhere); trunk: a 0 stands before a national number; length:
 *  of a national number without it; bare: a number of this length without the 0 cannot be a local one. */
const NORTH_AMERICA = { code: '1', exit: '011', trunk: false, length: [10, 10], bare: true };
const DIALLING = new Map(Object.entries({
  US: NORTH_AMERICA, CA: NORTH_AMERICA,
  GB: { code: '44', trunk: true, length: [10, 10], bare: true }, DE: { code: '49', trunk: true, length: [6, 11], bare: false },
  FR: { code: '33', trunk: true, length: [9, 9], bare: true }, AU: { code: '61', exit: '0011', trunk: true, length: [9, 9], bare: true },
  IN: { code: '91', trunk: true, length: [10, 10], bare: true }, NG: { code: '234', trunk: true, length: [8, 10], bare: false },
  BR: { code: '55', trunk: true, length: [10, 11], bare: true }, MX: { code: '52', trunk: false, length: [10, 10], bare: true },
  JP: { code: '81', exit: '010', trunk: true, length: [9, 10], bare: true }, ZA: { code: '27', trunk: true, length: [9, 9], bare: true },
}));
const TRUNK_CODES = [...DIALLING.values()].filter(d => d.trunk).map(d => d.code);

/** Country code and number without prefix, or null when it is not clear which country is meant. */
function internationalOf(text, country) {
  const digits = text.replace(/\D/g, '');
  const plan = DIALLING.get(country);
  if (text.startsWith('+')) return digits;
  if (digits.startsWith('00') && !(plan?.exit && digits.startsWith(plan.exit))) return digits.slice(2);
  if (!plan) return null;
  const [min, max] = plan.length;
  const fits = (n) => n.length >= min && n.length <= max && !n.startsWith('0');
  if (plan.exit && digits.startsWith(plan.exit) && digits.length > max + 1) return digits.slice(plan.exit.length);
  if (plan.trunk && digits.startsWith('0')) return fits(digits.slice(1)) ? plan.code + digits.slice(1) : null;
  if (digits.length > max && digits.startsWith(plan.code) && fits(digits.slice(plan.code.length))) return digits;
  return plan.bare && fits(digits) ? plan.code + digits : null;
}
const PHONE_LABEL = /(?<!\p{L})(?:TELEPHONE|TELEFON|TEL|PHONE|MOBILE|MOB|CELL)(?!\p{L})/gu;
const phoneOf = (value, country) => read(Number.isSafeInteger(value) && value >= 0 ? String(value) : value, MAX_NUMBER_TEXT, (text) => {
  const plain = text.replace(PHONE_LABEL, '').replace(/(?<=\d)\p{M}+/gu, '');
  const isLong = /^[^\d+]*(?:\+|00)/.test(plain);
  const signs = plain.replace(/\(0\)/, isLong ? '' : '0').replace(/[^\p{L}\p{M}\p{N}+]/gu, '');
  if (!/^\+?\d+$/.test(signs)) return UNREADABLE;
  if (/^\+?0+$/.test(signs)) return null;
  const digits = internationalOf(signs, country);
  if (digits === null || digits.startsWith('0')) return UNREADABLE;
  const code = TRUNK_CODES.find(c => digits.startsWith(`${c}0`));
  const number = code ? code + digits.slice(code.length + 1) : digits;
  if (number.length < 8 || number.length > 15) return UNREADABLE;
  return isTestNumber(number.slice(-7)) ? null : number;
});

// ---- address ----
const MAX_ADDRESS = 300;
const STREET_WORDS = new Map(Object.entries({ ST: 'STREET', RD: 'ROAD', AVE: 'AVENUE', BLVD: 'BOULEVARD', LN: 'LANE', DR: 'DRIVE' }));
/** A tidy address without its signs. */
function placeOf(text) {
  return text.replace(/['’‘`´]/g, '').replace(/(?<=\d) ?(\p{Pd}|\/) ?(?=\d)/gu, (_, sign) => (sign === '/' ? '/' : '-'))
    .replace(/(?<!\d)\p{P}|\p{P}(?!\d)|[^\P{P}\-/.]/gu, ' ').split(' ').filter(w => w !== '').map(w => STREET_WORDS.get(w) ?? w).join(' ');
}
const EXAMPLE_ADDRESSES = new Set(['123 Main St', '123 Main St, City, State', '123 Main St, City, State, ZIP', SIMULATED_SCAN.address].map(a => placeOf(tidy(a, MAX_ADDRESS))));   // of the forms, and of the simulated ID scan
const ADDRESS_PARTS = [['street', 'street1', 'line1', 'addressLine1'], ['street2', 'line2', 'addressLine2'], ['city', 'town'], ['state', 'region', 'province', 'county'], ['zip', 'zipCode', 'postalCode', 'postcode']];
const PART_NAMES = new Set(ADDRESS_PARTS.flat());
const NOT_IN_TEXT = new Set(['country', 'countryCode', 'type', 'label', 'lat', 'lng', 'latitude', 'longitude']);

/** The parts in the order in which they are written; placeholders are no parts. UNREADABLE when a part is stated and a needed one is
 *  missing, or when one is not understood: it may be the flat that makes the difference. */
function addressText(parts) {
  if (Array.isArray(parts)) return isNothing(parts) ? null : UNREADABLE;
  const texts = {};
  let isUnclear = false;
  for (const field in parts) {
    if (!Object.hasOwn(parts, field) || NOT_IN_TEXT.has(field)) continue;
    const value = own(parts, field);
    const text = tidy(Number.isSafeInteger(value) ? String(value) : value, MAX_ADDRESS);
    if (text === UNREADABLE) return UNREADABLE;
    if (isWholeReference(value)) isUnclear = true;
    if (text === null || /^0+$/.test(text)) continue;
    if (!PART_NAMES.has(field)) return UNREADABLE;
    texts[field] = text;
  }
  const [street, second, city, state, zip] = ADDRESS_PARTS.map(names => names.map(n => texts[n]).filter(v => v !== undefined).join(', '));
  if (street + second + city + state + zip === '') return null;
  return !isUnclear && street !== '' && (city !== '' || zip !== '') ? [street, second, city, state, zip].filter(p => p !== '').join(', ') : UNREADABLE;
}

function addressOf(value, sellerCountry) {
  const isParts = value !== null && typeof value === 'object';
  const country = (isParts ? countryOf(own(value, 'country')) : null) ?? sellerCountry;
  const stated = isParts ? addressText(value) : value;
  if (stated === UNREADABLE) return UNREADABLE;
  return read(stated, MAX_ADDRESS, (text) => {
    const words = placeOf(text);
    const named = (COUNTRY_NAMES[country] ?? [country]).filter(n => words.endsWith(` ${n}`)).sort((a, b) => b.length - a.length)[0];
    const place = named ? words.slice(0, -named.length - 1) : words;
    if (EXAMPLE_ADDRESSES.has(place)) return null;
    const isLatin = !/[^\p{Script=Latin}\P{L}]/u.test(place);   // other scripts write no spaces
    return !/\d/.test(place) || count(place, /[\p{L}\p{N}]/gu) < 10 || (isLatin && place.split(' ').length < 3) ? UNREADABLE : `${country ?? ''}|${place}`;
  });
}

// ---- website, internet address, business name ----
/** Mail providers, and platforms where the path names the shop: the host says nothing about the seller. */
const SHARED_HOSTS = new Set(('gmail.com googlemail.com yahoo.com hotmail.com outlook.com live.com msn.com icloud.com aol.com gmx.de gmx.net web.de mail.com proton.me protonmail.com yandex.ru mail.ru qq.com 163.com '
  + 'facebook.com m.facebook.com instagram.com tiktok.com youtube.com x.com twitter.com linkedin.com pinterest.com wa.me t.me linktr.ee google.com sites.google.com maps.google.com '
  + 'etsy.com ebay.com ebay.co.uk ebay.de amazon.com amazon.co.uk amazon.de amazon.co.jp walmart.com aliexpress.com alibaba.com mercadolivre.com.br mercadolibre.com.mx rakuten.co.jp jumia.com.ng').split(' '));

const websiteOf = (value) => read(value, 2048, (text) => {
  let url;
  try { url = new URL(/^[A-Z][A-Z0-9+.-]*:(?!\d)/.test(text) ? text : `https://${text}`); } catch { return UNREADABLE; }   // the error holds the text
  const host = /^https?:$/.test(url.protocol) ? hostOf(url.hostname)?.replace(/^www\./, '') : null;
  if (!host || !host.includes('.')) return UNREADABLE;
  return EXAMPLE_HOSTS.has(host) || SHARED_HOSTS.has(host) ? null : host;
});

/** Nobody's own address: private, local, reserved, for manuals, and the resolvers that forms show as examples. The range for benchmarks
 *  (198.18.0.0/15) is not here, because the simulator uses it. */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['8.8.8.8', 32], ['8.8.4.4', 32], ['1.1.1.1', 32]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv6');

const ipOf = (value) => read(value, MAX_NUMBER_TEXT, (written) => {
  const text = written.toLowerCase();
  const version = text.includes('%') ? 0 : isIP(text);
  if (version === 0) return UNREADABLE;
  let ip = version === 6 ? new URL(`http://[${text}]`).hostname.slice(1, -1) : text;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mapped) ip = mapped.slice(1).flatMap(h => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]).join('.');
  return NOT_PUBLIC.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4') ? null : ip;
});

const ENDINGS = new Map(Object.entries({ LIMITED: 'LTD', INCORPORATED: 'INC', CORPORATION: 'CORP', COMPANY: 'CO' }));
const NO_NAMES = new Set(['N A', 'NA', 'NONE', 'NULL', 'UNDEFINED', 'UNKNOWN', 'TBD', 'NOT PROVIDED', 'NOT APPLICABLE', 'NOT AVAILABLE', 'TEST', 'TEST CO', 'TEST BUSINESS', 'TEST SHOP', 'TEST SELLER', 'EXAMPLE', 'SAMPLE', 'DEMO',
  'BUSINESS', 'BUSINESS NAME', 'CO', 'COMPANY NAME', 'MY CO', 'MY BUSINESS', 'MY SHOP', 'YOUR CO', 'YOUR BUSINESS', 'SHOP', 'STORE', 'ACME', 'ACME CORP', 'SOLE TRADER', 'SELF EMPLOYED', 'INDIVIDUAL']);
const businessNameOf = (value) => read(value, 200, (text) => {
  const words = text.replace(/['’‘`´]|(?<!\d)\.|\.(?!\d)/g, '').replaceAll('&', ' AND ').replace(/[\p{Pd}\p{Ps}\p{Pe}\p{Pi}\p{Pf},/":;_|!?]/gu, ' ').split(' ').filter(w => w !== '');
  const name = words.map((w, i) => (i === words.length - 1 ? ENDINGS.get(w) ?? w : w)).join(' ');
  if (NO_NAMES.has(name) || (/^[\d ]+$/.test(name) && isTestNumber(name.replaceAll(' ', '')))) return null;
  return count(name, /[\p{L}\p{N}]/gu) < 3 ? UNREADABLE : name;
});

/** kind -> values, null or UNREADABLE. Claims like kycVerified and the ID scan of the request (idVerification) are not looked at: they
 *  neither add nor switch off anything. */
function readingsOf(seller) {
  if (seller === null || typeof seller !== 'object' || Array.isArray(seller)) return {};
  const get = (field) => own(seller, field);
  const country = countryOf(get('country'));
  return {
    taxId: taxIdsOf(get('taxId'), country),
    bankAccount: bankAccountsOf(get('routingNumber'), get('accountNumber'), country),
    document: [documentOf(get('documentNumber'), country)],
    register: ['businessRegistrationNumber', 'registrationNumber'].map(f => registerOf(get(f), country)),
    email: [emailOf(get('email'))],
    phone: [phoneOf(get('phone'), country)],
    address: [addressOf(get('address'), country)],
    website: [websiteOf(get('website'))],
    ip: [ipOf(get('ipAddress'))],
    businessName: [businessNameOf(get('businessName'))],
  };
}

/**
 * The comparable details of a seller. READABLE VALUES: for fingerprint.js only; never store, log or return them.
 * @returns {{ kind: string, value: string }[]} in the order of KINDS, without duplicates. A kind has several values when two fields state
 *   it or when the text can mean more than one number (see above).
 */
export function detailsOf(seller) {
  const found = readingsOf(seller);
  return Object.keys(KINDS).flatMap(kind => [...new Set(found[kind])].filter(v => typeof v === 'string').map(value => ({ kind, value })));
}

/** The kinds that the seller stated in a way that cannot be compared; never the value. @returns {string[]} in the order of KINDS */
export function unreadableKinds(seller) {
  const found = readingsOf(seller);
  return Object.keys(KINDS).filter(kind => found[kind]?.includes(UNREADABLE));
}
