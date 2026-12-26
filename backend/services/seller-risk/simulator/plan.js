// backend/services/seller-risk/simulator/plan.js — the seeded plan of invented sellers (plan S1 Task 4): fraudsters, honest
// sellers who resemble them, and ordinary sellers. Pure: no clock, no store. `sellerData` is what the form would send; the label is
// in `truth` only, and `truth.attributes` is what an outside party could know. All sellers are built by one function from the same
// lists; kind and class change the truth, and what is sent only where the kind is about it:
//   documentNumber, taxId   the same number on two sellers: only returning_banned (family members share an account, phone or address)
//   accountHolderName       the same full name on two sellers: often returning_banned, but every run has honest namesakes
//   email                   mailbox with another name than the holder's: always (if personal) for name_changed, now and
//                           then for everybody
//   documentNumber          format of another country: always for unusual_document, now and then for everybody
//   routingNumber           wrong US checksum: only typing_error (honest)
//   businessAge             always 0 or 1 for new_sole_trader, which has no registration number; both occur for everybody
// Some shares differ between the classes only to balance what a kind is about (marked * in the catalog): shells are always companies
// and new sole traders never, so other fraud is a company a little less often than other honest sellers (SHARES.company) and fraud
// traders are young more often (youngTrader); foreignDocument balances unusual_document, mailboxOfOther balances name_changed.
import { createRng } from '../../ato/simulator/rng.js';
import {
  FRAUD_KINDS, LOOKALIKE_KINDS, CATEGORIES, FIRST_NAMES, SURNAMES, SANCTIONED_NAMES, BUSINESS_FIRST, BUSINESS_SECOND, COMPANY_ENDINGS,
  TRADER_ENDINGS, STREETS, BANKS, MAIL_DOMAINS, MAILBOXES, COUNTRIES, DOCUMENT_TYPES, SHARES,
} from './catalog.js';

export const COUNT_LIMITS = Object.freeze({ min: 100, max: 400 });   // above it the business names run out
export const HELD_OUT_SEEDS = Object.freeze([5201, 5202, 5203, 5204, 5205, 5206]);   // for S3 only
const THIS_YEAR = 2026;
/** What a returning seller may have in common with the banned one; a document or an account brings the person's name along. */
const RETURN_SHARES = ['phone', 'address', 'accountNumber', 'documentNumber', 'taxId', 'ipAddress'];
const LINK_FIELDS = ['phone', 'address', 'accountNumber', 'documentNumber', 'taxId', 'ipAddress', 'email', 'accountHolderName', 'businessName'];

const fault = (code) => Object.assign(new Error(code), { code });

export function assertSeed(seed, allowHeldOut = false) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw fault('seed_invalid');
  if (HELD_OUT_SEEDS.includes(seed) && allowHeldOut !== true) throw fault('seed_held_out');
}

export const runIdFor = (seed, count) => `SIM-SELLER-${seed}-${count}`;
/** Every seller id carries the mark of its run, for both classes alike. */
export const sellerIdPrefix = (runId) => `SLR-${runId}-`;

export function deepFreeze(value) {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

/** Seeded makers of values that occur once in a run, so that two sellers have something in common only on purpose. */
export function makers(rng) {
  const used = new Set();
  const once = (make) => {
    for (let i = 0; i < 10000; i++) {
      const v = make();
      if (!used.has(v)) { used.add(v); return v; }
    }
    throw fault('values_exhausted');
  };
  const fill = (format) => format.replace(/[#@]/g, c => (c === '#' ? String(rng.int(0, 9)) : String.fromCharCode(65 + rng.int(0, 25))));
  return { once, fill, number: (format) => once(() => fill(format)) };
}

/** The last digit of a US bank code follows from the other eight. */
function withChecksum(code) {
  const sum = [...code.slice(0, 8)].reduce((s, d, i) => s + Number(d) * [3, 7, 1][i % 3], 0);
  return code.slice(0, 8) + String((10 - (sum % 10)) % 10);
}

function mistype(rng, value) {
  const from = Math.max(0, value.length - 5);
  const at = rng.pick([...value].flatMap((c, i) => (i >= from && /\d/.test(c) ? [i] : [])));
  return value.slice(0, at) + String((Number(value[at]) + rng.int(1, 9)) % 10) + value.slice(at + 1);
}

function weak(rng, chances, otherwise) {
  return rng.weighted([...Object.entries(chances), [otherwise, 1 - Object.values(chances).reduce((a, b) => a + b, 0)]]);
}

/** One seller before anything is shared: { sellerData, truth }, sellerId still empty. */
export function buildSeller({ rng, make, sanctionsList }, kind, { country = rng.pick(COUNTRIES), surname = null, namesake = null } = {}) {
  const cls = FRAUD_KINDS.includes(kind) ? 'fraud' : 'honest';
  const isCompany = kind === 'shell_company' || (kind !== 'new_sole_trader' && rng.chance(SHARES.company[cls]));
  const person = () => make.once(() => `${rng.pick(FIRST_NAMES)} ${surname ?? rng.pick(SURNAMES)}`);
  const holder = namesake ?? person();
  const mailName = (kind === 'name_changed' || rng.chance(SHARES.mailboxOfOther[cls]) ? person() : holder).toLowerCase().replace('-', '').split(' ');   // name_changed: the mailbox keeps the earlier name

  const words = make.once(() => `${rng.pick(BUSINESS_FIRST)} ${rng.pick(BUSINESS_SECOND)}`);
  const ownDomain = `${words.toLowerCase().replace(' ', '-')}.example`;
  const ownMail = rng.chance(SHARES.ownDomain);
  const website = ownMail || rng.chance(SHARES.websiteWithoutOwnMail);
  const email = make.once(() => {
    const box = ownMail && rng.chance(0.4) ? rng.pick(MAILBOXES) : rng.pick([mailName.join('.'), `${mailName[0]}${rng.int(10, 99)}`, `${mailName[0][0]}.${mailName[1]}`]);
    return `${box}@${ownMail ? ownDomain : rng.pick(MAIL_DOMAINS)}`;
  });

  const documentType = rng.pick(DOCUMENT_TYPES);
  const foreign = kind === 'unusual_document' || rng.chance(SHARES.foreignDocument[cls]);
  const issuer = foreign ? rng.pick(COUNTRIES.filter(c => c.documents[documentType] !== country.documents[documentType])) : country;
  const businessAge = kind === 'new_sole_trader' ? rng.int(0, 1) : rng.chance(isCompany ? SHARES.young : SHARES.youngTrader[cls]) ? rng.int(0, 1) : rng.int(2, 20);
  const bankCode = make.fill(country.bankCode);

  const sellerData = {
    sellerId: '',
    businessName: `${words} ${rng.pick(isCompany ? COMPANY_ENDINGS : TRADER_ENDINGS)}`,
    businessCategory: rng.pick(CATEGORIES),
    businessRegistrationNumber: isCompany ? make.number(`REG-${THIS_YEAR - businessAge}-#####`) : '',
    businessAge: String(businessAge),
    taxId: make.number('TAX-00-#######'),
    email,
    phone: make.once(() => make.fill(rng.pick(country.phones))),
    country: country.code,
    address: make.once(() => `${rng.int(100, 999)} ${rng.pick(STREETS)}, ${rng.pick(country.cities)}`),
    documentType,
    documentNumber: make.number(issuer.documents[documentType]),
    bankName: rng.pick(BANKS),
    accountNumber: make.number('##########'),
    routingNumber: country.code === 'US' ? withChecksum(bankCode) : bankCode,
    accountHolderName: holder,
    ipAddress: make.once(() => `198.${rng.int(18, 19)}.${rng.int(0, 255)}.${rng.int(1, 254)}`),
    website: website ? `https://${ownDomain}` : '',
    kycVerified: false,    // the form always sends these two
    bankVerified: false,
  };
  const attributes = {
    document: kind === 'synthetic_identity' ? 'invented' : 'genuine',
    documentOf: kind === 'stolen_identity' ? 'another_person' : 'seller',
    documentForeign: foreign,
    accountOf: kind === 'stolen_identity' || kind === 'foreign_bank_account' ? 'another_person' : 'seller',
    earlierNameOnFile: kind === 'name_changed',
    mistyped: null,
    register: !isCompany ? 'none' : kind === 'shell_company' ? rng.weighted(SHARES.shellRegister) : 'active',
    hiddenOwner: kind === 'sanctioned_front' ? rng.pick(sanctionsList) : null,
    bannedBefore: false,
    addressExists: !rng.chance(SHARES.noSuchAddress[cls]),
    credit: rng.chance(SHARES.noCreditHistory[kind] ?? SHARES.noCreditHistory.others) ? 'none' : rng.chance(SHARES.poorCredit[cls]) ? 'poor' : 'fair',
    email: weak(rng, SHARES.email[cls], 'good'),
    network: weak(rng, SHARES.network[cls], 'plain'),
    links: [],
  };
  if (kind === 'typing_error') {
    attributes.mistyped = rng.pick(['documentNumber', 'accountNumber', 'routingNumber', ...(isCompany ? ['businessRegistrationNumber'] : [])]);
    sellerData[attributes.mistyped] = make.once(() => mistype(rng, sellerData[attributes.mistyped]));
  }
  return { sellerData, truth: { class: cls, kind, isCompany, attributes } };
}

/** What moves together with a shared value: other fields that are sent, and what is true about it. */
const COMPANIONS = {
  phone: [[], []],
  address: [[], ['addressExists']],
  accountNumber: [['bankName', 'routingNumber'], ['accountOf']],
  documentNumber: [['documentType'], ['document', 'documentOf', 'documentForeign']],
  taxId: [[], []],
  ipAddress: [[], ['network']],
};
function share(from, to, fields) {
  for (const field of fields) {
    const [sent, known] = COMPANIONS[field];
    for (const k of [field, ...sent]) to.sellerData[k] = from.sellerData[k];
    for (const k of known) to.truth.attributes[k] = from.truth.attributes[k];
  }
}
const some = (rng, fields) => fields.filter(() => rng.chance(SHARES.alsoShared));

function returningPairs(ctx, n) {
  const { rng } = ctx;
  const main = rng.shuffle(RETURN_SHARES);   // the main thing in common goes round, so that no run knows only one way back
  return Array.from({ length: n }, (_, i) => {
    const country = rng.pick(COUNTRIES);
    const fields = new Set([main[i % main.length], ...some(rng, RETURN_SHARES)]);
    const samePerson = fields.has('documentNumber') || fields.has('accountNumber');
    const first = buildSeller(ctx, 'returning_banned', { country });
    const back = buildSeller(ctx, 'returning_banned', { country, namesake: samePerson ? first.sellerData.accountHolderName : null });
    share(first, back, fields);
    back.truth.attributes.bannedBefore = true;
    return [first, back];
  });
}

/** Families and offices of two or three honest sellers at one address. */
function honestGroups(ctx, kind, n, alsoShared) {
  const { rng } = ctx;
  const groups = [];
  for (let left = n; left > 0;) {
    const size = left === 3 || (left > 4 && rng.chance(0.4)) ? 3 : 2;
    const as = { country: rng.pick(COUNTRIES), surname: kind === 'family_address' && rng.chance(0.7) ? rng.pick(SURNAMES) : null };
    const members = Array.from({ length: size }, () => buildSeller(ctx, kind, as));
    for (const m of members.slice(1)) share(members[0], m, ['address', ...some(rng, alsoShared)]);
    groups.push(members);
    left -= size;
  }
  return groups.flat();
}

/** Read off the finished sellers, so that it states what they really have in common. */
function addLinks(sellers) {
  const holders = new Map();   // field and value -> sellers
  for (const s of sellers) for (const f of LINK_FIELDS) {
    const key = `${f}:${s.sellerData[f]}`;
    holders.set(key, [...(holders.get(key) ?? []), s]);
  }
  for (const a of sellers) {
    const fieldsWith = new Map();
    for (const f of LINK_FIELDS) for (const b of holders.get(`${f}:${a.sellerData[f]}`)) {
      if (b !== a) fieldsWith.set(b.sellerData.sellerId, [...(fieldsWith.get(b.sellerData.sellerId) ?? []), f]);
    }
    a.truth.attributes.links.push(...[...fieldsWith].sort(([x], [y]) => (x < y ? -1 : 1)).map(([sellerId, fields]) => ({ sellerId, fields })));
  }
}

/**
 * @param {{ seed: number, count: number, allowHeldOut?: boolean }} options
 * @returns {{ runId: string, sanctionsList: string[], sellers: { sellerData: object, truth: object }[] }} frozen. Of a
 *   returning_banned pair the first (bannedBefore false) stands earlier in the list; it is to be banned before the other applies.
 */
export function planSellers({ seed, count, allowHeldOut = false }) {
  assertSeed(seed, allowHeldOut);
  if (!Number.isInteger(count) || count < COUNT_LIMITS.min || count > COUNT_LIMITS.max) throw fault('count_out_of_range');
  const rng = createRng(`seller-plan:${seed}:${count}`);
  const sanctionsList = rng.shuffle(SANCTIONED_NAMES).slice(0, 5);
  const ctx = { rng, make: makers(rng), sanctionsList };
  const howMany = () => rng.int(Math.ceil(count * SHARES.perKind[0]), Math.floor(count * SHARES.perKind[1]));

  const pairs = returningPairs(ctx, howMany());
  const sellers = pairs.flat();
  sellers.push(...honestGroups(ctx, 'family_address', howMany(), ['phone', 'ipAddress', 'accountNumber']));
  sellers.push(...honestGroups(ctx, 'shared_office', howMany(), ['phone', 'ipAddress']));
  const single = [...FRAUD_KINDS, ...LOOKALIKE_KINDS].filter(k => !['returning_banned', 'family_address', 'shared_office'].includes(k));
  for (const kind of single) for (let n = howMany(); n > 0; n--) sellers.push(buildSeller(ctx, kind));
  for (let n = Math.max(1, Math.round(count * SHARES.namesakes)); n > 0; n--) {
    const one = buildSeller(ctx, 'ordinary');
    sellers.push(one, buildSeller(ctx, 'ordinary', { namesake: one.sellerData.accountHolderName }));
  }
  while (sellers.length < count) sellers.push(buildSeller(ctx, 'ordinary'));

  const order = rng.shuffle(sellers);
  for (const [first, back] of pairs) {
    const [i, j] = [order.indexOf(first), order.indexOf(back)];
    if (i > j) [order[i], order[j]] = [back, first];
  }
  const runId = runIdFor(seed, count);
  order.forEach((s, i) => { s.sellerData.sellerId = `${sellerIdPrefix(runId)}${String(i).padStart(4, '0')}`; });
  addLinks(order);
  return deepFreeze({ runId, sanctionsList, sellers: order });
}
