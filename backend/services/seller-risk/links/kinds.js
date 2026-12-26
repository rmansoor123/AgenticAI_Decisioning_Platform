// backend/services/seller-risk/links/kinds.js — which details of a seller are compared with those of others, and when two spellings are
// the same value (plan S2 Task 1). Pure. The normalised values are readable: only fingerprint.js may take them, nothing else.
//
// TREATED AS EQUAL, and why no two different values meet there:
//   everywhere    case (only where it can be undone: "ß" and "ı" stay), composed or decomposed accents, full-width characters, digits of
//                 other scripts, invisible characters. Accents stay: "Café" is not "Cafe".
//   numbers       spaces and the signs - . , / \ _ : # ( ) ' — they only group digits. Kept: leading zeros, labels ("TAX-"), look-alikes (O and 0).
//   tax id and    from 8 characters in every country, so that a returning seller cannot hide by stating another one; the numbers of two
//   document      countries may clash there, which is possible but rare. Shorter ones count within the stated country only.
//   register      number within its country, because registers count from 1 everywhere; a German HRB number needs its court.
//   bank account  code and number together. A valid IBAN holds both, so the code beside it does not count. An IBAN and the same account in
//                 national form are NOT recognised as equal.
//   e-mail        +tag (design), dots and googlemail.com at Gmail, which delivers them to one mailbox.
//   phone         national form with the country of the seller = international form; "(0)" and the 0 after the country code. Without a
//                 known country a national number is none: the same digits exist in several countries.
//   address       signs, except between digits ("12/3", "1/23" and "123" are three houses); St, Rd, Ave, Blvd, Ln, Dr; the country of the
//                 seller at the end. It counts within the country.
//   website       host without "www."; no path, therefore no platforms where the path names the shop.
//   internet addr. notations of one address; never a network.
//   business name signs between words, dots and apostrophes, "&" = "and", Ltd = Limited, Inc, Corp, Co at the end. Ltd and Inc differ.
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

// ---- text ----
const ZEROS = [0x0660, 0x06f0, 0x0966, 0x09e6];   // Arabic, Persian, Devanagari, Bengali
const westernDigit = (c) => { const code = c.codePointAt(0); return String(code - ZEROS.findLast(z => z <= code)); };
const upper = (c) => { const u = c.toUpperCase(); return u.length === c.length && u.toLowerCase() === c ? u : c; };

/** The text in one spelling, or null: no text, too long (looked at first, so that a huge one costs nothing), broken, or a quarantine reference. */
function tidy(value, max) {
  if (typeof value !== 'string' || value.length > max || !value.isWellFormed() || isReference(value)) return null;
  const text = value.normalize('NFC').replace(/[\u00ad\u200b\u200e\u200f\u2060\ufeff]/g, '')
    .replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\u0660-\u0669\u06f0-\u06f9\u0966-\u096f\u09e6-\u09ef]/g, westernDigit)
    .replace(/\p{Ll}/gu, upper).replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}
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
const PLACEHOLDER = '(?:TEST|SAMPLE|DEMO|DUMMY|EXAMPLE|FAKE|PLACEHOLDER|PENDING|UNKNOWN|NOTPROVIDED|NOTAVAILABLE|NOTAPPLICABLE|APPLIED|NONE|NULL|UNDEFINED|ENDING|LASTFOUR|LAST4)';
const STARTS_PLACEHOLDER = new RegExp(`^${PLACEHOLDER}`);
const HAS_PLACEHOLDER = new RegExp(`(?<![\\p{L}\\p{N}])(?:TB[ACD]|${PLACEHOLDER})(?![\\p{L}\\p{N}])`, 'u');
/** Published examples and collective numbers: the Mexican tax ids for "the public" and "a foreigner", US numbers from advertisements, IBANs of the manuals. */
const PUBLISHED = new Set(['XAXX010101000', 'XEXX010101000', '078051120', '219099999', 'GB82WEST12345698765432', 'GB29NWBK60161331926819', 'DE89370400440532013000', 'FR1420041010050500013M02606']);

// ---- numbers ----
const SEPARATORS = /[\s\p{Pd}.,/\\_:#()'’]/gu;
const MAX_NUMBER_TEXT = 64;
/** A number of an office or a bank without its separators, or null. */
function numberOf(value, { min, max, digits, isTest = isTestNumber }) {
  const text = tidy(value, MAX_NUMBER_TEXT);
  if (text === null || MASK.test(text) || /([\p{Pd}._#])\1{2}/u.test(text) || HAS_PLACEHOLDER.test(text)) return null;
  if (text.split(' ').filter(w => /^\p{L}{3,}$/u.test(w) && !/^HR[AB]$/.test(w)).length >= 2) return null;   // a sentence, not a number
  const bare = text.replace(SEPARATORS, '');
  if (!/^[\p{L}\p{Nd}]+$/u.test(bare) || bare.length < min || bare.length > max) return null;
  const figures = bare.replace(/\D/g, '');
  if (figures.length < digits || isTest(figures) || bare.includes('XXX') || STARTS_PLACEHOLDER.test(bare) || PUBLISHED.has(bare)) return null;
  return bare;
}
const LONG_NUMBER = 8;
/** A short number is given out in many countries, so it counts within the stated one; without a country it is none. */
function scoped(number, country) {
  if (number === null || number.length >= LONG_NUMBER) return number;
  return country === null ? null : `${country}|${number}`;
}
const taxIdOf = (value, country) => scoped(numberOf(value, { min: 6, max: 30, digits: 4 }), country);
/** German documents may hold few digits; Canadian ones have six characters in the catalog. */
const documentOf = (value, country) => scoped(numberOf(value, { min: 6, max: 30, digits: 1 }), country);

function registerOf(value, country) {
  const number = numberOf(value, { min: 6, max: 40, digits: 4 });
  if (number === null || country === null || (country === 'DE' && /^HR[AB]\d+[A-Z]{0,2}$/.test(number))) return null;
  return `${country}|${number}`;
}

function isIban(text) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(text)) return false;
  const digits = (text.slice(4) + text.slice(0, 4)).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
  return [...digits].reduce((rest, d) => (rest * 10 + Number(d)) % 97, 0) === 1;
}
function bankAccountOf(code, number) {
  const account = numberOf(number, { min: 6, max: 34, digits: 4 });
  if (account === null) return null;
  if (isIban(account)) return `IBAN|${account}`;
  // A BIC alone names no branch, so the account beside it would not be unique.
  const bank = numberOf(code, { min: 6, max: 11, digits: 4, isTest: isTestCode });
  return bank === null ? null : `${bank}|${account}`;
}

// ---- country: only says where a number or an address counts, never compared itself ----
const COUNTRY_NAMES = {
  US: ['US', 'USA', 'UNITED STATES', 'UNITED STATES OF AMERICA'], GB: ['UK', 'GB', 'GREAT BRITAIN', 'UNITED KINGDOM'], CA: ['CA', 'CANADA'], DE: ['DE', 'GERMANY', 'DEUTSCHLAND'], FR: ['FR', 'FRANCE'], AU: ['AU', 'AUSTRALIA'],
  IN: ['IN', 'INDIA'], NG: ['NG', 'NIGERIA'], BR: ['BR', 'BRAZIL', 'BRASIL'], MX: ['MX', 'MEXICO', 'MÉXICO'], JP: ['JP', 'JAPAN'], ZA: ['ZA', 'SOUTH AFRICA'],
};
const COUNTRY_OF = new Map(Object.entries(COUNTRY_NAMES).flatMap(([code, names]) => names.map(n => [n, code])));
function countryOf(value) {
  const text = tidy(value, 60);
  if (text === null) return null;
  return COUNTRY_OF.get(text) ?? (/^[A-Z]{2}$/.test(text) ? text : null);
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
function emailOf(value) {
  const [box, domain, ...more] = tidy(value, 254)?.split('@') ?? [];
  if (!domain || more.length > 0 || !/^[\p{L}\p{M}\p{N}.!#$%&'/=?^_`{|}~+-]+$/u.test(box)) return null;
  const typed = hostOf(domain);
  const host = typed === 'googlemail.com' ? 'gmail.com' : typed;
  const untagged = box.replace(/\+.*$/, '');
  const local = host === 'gmail.com' ? untagged.replaceAll('.', '') : untagged;
  if (host === null || local === '' || /^X+$/.test(local) || NO_MAILBOX.has(local) || (EXAMPLE_HOSTS.has(host) && EXAMPLE_MAILBOX.has(local))) return null;
  return `${local}@${host}`;
}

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
function phoneOf(value, country) {
  const text = tidy(value, 40);
  if (text === null || !/^\+?[\d\s\p{Pd}.()/]+$/u.test(text)) return null;
  const digits = internationalOf(text.replace(/\(0\)/, text.startsWith('+') || text.startsWith('00') ? '' : '0'), country);
  if (digits === null || digits.startsWith('0')) return null;
  const code = TRUNK_CODES.find(c => digits.startsWith(`${c}0`));
  const number = code ? code + digits.slice(code.length + 1) : digits;
  return number.length < 8 || number.length > 15 || isTestNumber(number.slice(-7)) ? null : number;
}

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
const isEmpty = (v) => v === undefined || v === null || v === '';

/** The parts in the order in which they are written; null when one is not understood, because it may be the flat that makes the difference. */
function addressText(parts) {
  if (Array.isArray(parts)) return null;
  for (const field in parts) {
    if (!Object.hasOwn(parts, field) || NOT_IN_TEXT.has(field)) continue;
    const value = own(parts, field);
    if (!isEmpty(value) && (!PART_NAMES.has(field) || typeof value !== 'string' || value.length > MAX_ADDRESS || isReference(value))) return null;
  }
  const [street, second, city, state, zip] = ADDRESS_PARTS.map(names => names.map(n => own(parts, n)).filter(v => !isEmpty(v)).join(', '));
  return street !== '' && (city !== '' || zip !== '') ? [street, second, city, state, zip].filter(p => p !== '').join(', ') : null;
}

function addressOf(value, sellerCountry) {
  const isParts = value !== null && typeof value === 'object';
  const country = (isParts ? countryOf(own(value, 'country')) : null) ?? sellerCountry;
  const text = tidy(isParts ? addressText(value) : value, MAX_ADDRESS);
  if (text === null || MASK.test(text)) return null;
  const words = placeOf(text);
  const named = (COUNTRY_NAMES[country] ?? [country]).find(n => words.endsWith(` ${n}`));
  const place = named ? words.slice(0, -named.length - 1) : words;
  const isLatin = !/[^\p{Script=Latin}\P{L}]/u.test(place);   // other scripts write no spaces
  if (!/\d/.test(place) || count(place, /[\p{L}\p{N}]/gu) < 10 || (isLatin && place.split(' ').length < 3) || EXAMPLE_ADDRESSES.has(place)) return null;
  return `${country ?? ''}|${place}`;
}

// ---- website, internet address, business name ----
/** Mail providers, and platforms where the path names the shop: the host says nothing about the seller. */
const SHARED_HOSTS = new Set(('gmail.com googlemail.com yahoo.com hotmail.com outlook.com live.com msn.com icloud.com aol.com gmx.de gmx.net web.de mail.com proton.me protonmail.com yandex.ru mail.ru qq.com 163.com '
  + 'facebook.com m.facebook.com instagram.com tiktok.com youtube.com x.com twitter.com linkedin.com pinterest.com wa.me t.me linktr.ee google.com sites.google.com maps.google.com '
  + 'etsy.com ebay.com ebay.co.uk ebay.de amazon.com amazon.co.uk amazon.de amazon.co.jp walmart.com aliexpress.com alibaba.com mercadolivre.com.br mercadolibre.com.mx rakuten.co.jp jumia.com.ng').split(' '));

function websiteOf(value) {
  const text = tidy(value, 2048);
  if (text === null) return null;
  let url;
  try { url = new URL(/^[A-Z][A-Z0-9+.-]*:(?!\d)/.test(text) ? text : `https://${text}`); } catch { return null; }   // the error holds the text
  const host = /^https?:$/.test(url.protocol) ? hostOf(url.hostname)?.replace(/^www\./, '') : null;
  return !host || !host.includes('.') || EXAMPLE_HOSTS.has(host) || SHARED_HOSTS.has(host) ? null : host;
}

/** Nobody's own address: private, local, reserved, for manuals, and the resolvers that forms show as examples. The range for benchmarks
 *  (198.18.0.0/15) is not here, because the simulator uses it. */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['8.8.8.8', 32], ['8.8.4.4', 32], ['1.1.1.1', 32]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv6');

function ipOf(value) {
  const text = tidy(value, MAX_NUMBER_TEXT)?.toLowerCase();
  const version = text === undefined || text.includes('%') ? 0 : isIP(text);
  if (version === 0) return null;
  let ip = version === 6 ? new URL(`http://[${text}]`).hostname.slice(1, -1) : text;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mapped) ip = mapped.slice(1).flatMap(h => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]).join('.');
  return NOT_PUBLIC.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4') ? null : ip;
}

const ENDINGS = new Map(Object.entries({ LIMITED: 'LTD', INCORPORATED: 'INC', CORPORATION: 'CORP', COMPANY: 'CO' }));
const NO_NAMES = new Set(['N A', 'NA', 'NONE', 'NULL', 'UNDEFINED', 'UNKNOWN', 'TBD', 'NOT PROVIDED', 'NOT APPLICABLE', 'NOT AVAILABLE', 'TEST', 'TEST CO', 'TEST BUSINESS', 'TEST SHOP', 'TEST SELLER', 'EXAMPLE', 'SAMPLE', 'DEMO',
  'BUSINESS', 'BUSINESS NAME', 'CO', 'COMPANY NAME', 'MY CO', 'MY BUSINESS', 'MY SHOP', 'YOUR CO', 'YOUR BUSINESS', 'SHOP', 'STORE', 'ACME', 'ACME CORP', 'SOLE TRADER', 'SELF EMPLOYED', 'INDIVIDUAL']);
function businessNameOf(value) {
  const text = tidy(value, 200);
  if (text === null || MASK.test(text)) return null;
  const words = text.replace(/['’‘`´]|(?<!\d)\.|\.(?!\d)/g, '').replaceAll('&', ' AND ').replace(/[\p{Pd}\p{Ps}\p{Pe}\p{Pi}\p{Pf},/":;_|!?]/gu, ' ').split(' ').filter(w => w !== '');
  const name = words.map((w, i) => (i === words.length - 1 ? ENDINGS.get(w) ?? w : w)).join(' ');
  return count(name, /[\p{L}\p{N}]/gu) < 3 || NO_NAMES.has(name) || (/^[\d ]+$/.test(name) && isTestNumber(name.replaceAll(' ', ''))) ? null : name;
}

/**
 * The comparable details of a seller. READABLE VALUES: for fingerprint.js only; never store, log or return them.
 * Claims like kycVerified and the ID scan of the request (idVerification) are not looked at: they neither add nor switch off anything.
 * @returns {{ kind: string, value: string }[]} in the order of KINDS, without duplicates
 */
export function detailsOf(seller) {
  if (seller === null || typeof seller !== 'object' || Array.isArray(seller)) return [];
  const get = (field) => own(seller, field);
  const country = countryOf(get('country'));
  const found = {
    taxId: [taxIdOf(get('taxId'), country)],
    bankAccount: [bankAccountOf(get('routingNumber'), get('accountNumber'))],
    document: [documentOf(get('documentNumber'), country)],
    register: ['businessRegistrationNumber', 'registrationNumber'].map(f => registerOf(get(f), country)),
    email: [emailOf(get('email'))],
    phone: [phoneOf(get('phone'), country)],
    address: [addressOf(get('address'), country)],
    website: [websiteOf(get('website'))],
    ip: [ipOf(get('ipAddress'))],
    businessName: [businessNameOf(get('businessName'))],
  };
  return Object.keys(KINDS).flatMap(kind => [...new Set(found[kind])].filter(v => v !== null).map(value => ({ kind, value })));
}
