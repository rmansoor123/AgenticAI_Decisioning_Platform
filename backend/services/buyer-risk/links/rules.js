// backend/services/buyer-risk/links/rules.js — when two buyer accounts are linked, how strongly, and what is said (buyer risk B3a). Pure. A
// link says that accounts share something. It never says who uses them, and it is no finding against anybody.
//
//   strong    card and device in common (Payments only). A family with one card and one tablet has that too.
//   possible  card or device in common
//   weak      the same over transactions, where one of the two accounts used the device on one day only
//
// Address and internet address link nobody, alone or together: a home, a student home, an office, a parcel shop, a mobile network. They are
// counted (`shared`) and stand beside a link (`alsoShared`).
//
// PLANTED ROWS. Anybody can enter a transaction under any buyer id, and the device of others can be read in the open list of transactions.
// So a link over transactions is never strong, is weak when one entry could have made it, and always says so. And only accounts that used a
// device on more than one day make a crowd there: a handful of single rows must not hide a ring behind "a crowd". This makes planting more
// work, it does not prevent it: rows on two days are planted as easily. Only a login for that route would.
export const KINDS = Object.freeze({ card: 'telling', device: 'telling', shippingAddress: 'beside', billingAddress: 'beside', ip: 'beside' });
export const TELLING = Object.freeze(Object.keys(KINDS).filter(k => KINDS[k] === 'telling'));

/** What more accounts than this have in common proves nothing: a test card, one model of phone, a parcel shop. It does not prove that it is
 *  harmless either: a large ring is a crowd too. */
export const CROWD_LIMIT = 10;
export const WEAK_CROWD_LIMIT = 5;
export const crowdLimitOf = (kind) => (KINDS[kind] === 'telling' ? CROWD_LIMIT : WEAK_CROWD_LIMIT);

/** The usual innocent explanations. */
export const HARMLESS_REASONS = Object.freeze({
  card: ['family_card', 'company_card', 'second_account_of_one_person'],
  device: ['shared_family_device', 'second_hand_device', 'devices_that_look_alike'],
  shippingAddress: ['same_household', 'student_home_or_office', 'parcel_shop_or_neighbour', 'gift'],
  billingAddress: ['same_household', 'company_address'],
  ip: ['home_or_office_network', 'mobile_network'],
});
export const ANYBODY = 'entered_without_login';

const NAMES = { card: 'a card', device: 'a device', shippingAddress: 'a shipping address', billingAddress: 'a billing address', ip: 'an internet address' };
const INNOCENT = { card: 'a card of the family or of a company', device: 'a device of the family, a second-hand one, or devices that look alike to the platform' };
const OPEN_SOURCES = ['transactions'];
/** Whose crowd is counted by lasting use: what anybody can enter. */
export const countsLasting = (source, kind) => OPEN_SOURCES.includes(source) && TELLING.includes(kind);
const STRENGTHS = ['strong', 'possible', 'weak'];
const DAY = 86400000;

const refuse = (field) => { throw Object.assign(new Error(`buyer_links_input_invalid: ${field}`), { code: 'buyer_links_input_invalid' }); };
const isTime = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const isSeen = (v) => Number.isSafeInteger(v?.rows) && v.rows > 0 && isTime(v.firstAt) && isTime(v.lastAt);
const isHolder = (h) => isSeen(h) && typeof h.buyerId === 'string' && h.buyerId.trim() !== '';
const isValue = (v) => isSeen(v) && Object.hasOwn(KINDS, v.kind) && Number.isSafeInteger(v.accounts) && v.accounts > 0 && Array.isArray(v.holders) && v.holders.every(isHolder);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const ordered = (kinds) => Object.keys(KINDS).filter(k => kinds.includes(k));
const listed = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);
const isLasting = ({ firstAt, lastAt }) => Date.parse(lastAt) - Date.parse(firstAt) >= DAY;

function strengthOf(isOpen, telling) {
  if (isOpen) return telling.some(({ own, other }) => isLasting(own) && isLasting(other)) ? 'possible' : 'weak';
  return TELLING.every(k => telling.some(s => s.own.kind === k)) ? 'strong' : 'possible';
}

function textOf(kinds, alsoShared, isOpen, confirmed, accounts) {
  return [
    `These accounts share ${listed([...kinds, ...alsoShared].map(k => NAMES[k]))}.`, `That can be harmless: ${kinds.map(k => INNOCENT[k]).join('; ')}.`, 'It does not say who uses them.',
    accounts > 2 ? `${accounts} accounts on record have ${kinds.length > 1 ? 'the rarest of these' : `this ${kinds[0]}`}.` : null,
    isOpen ? 'Anybody can enter a transaction under any buyer, without a login, so somebody else may have made this link.' : null,
    confirmed ? null : 'The last reading did not reach the rows that this rests on; they may be gone.',
  ].filter(Boolean).join(' ');
}

/**
 * @param {object} input source: 'transactions' or 'pay_checkouts'; values: of one buyer [{ kind, accounts, lasting, rows, firstAt, lastAt, confirmed, holders: [{ buyerId,
 *   rows, firstAt, lastAt, confirmed }] }], one entry for each value; accounts: how many have it, this one included (from the limit on
 *   "more" is enough); lasting: how many of them used it on more than one day, needed for devices of transactions; holders: the others, may
 *   be left out for a crowd; confirmed: false when the last reading of that account did not find it again and could not rule it out
 * @returns {{ links: { buyerId, strength, kinds, alsoShared, values, accounts, lasting, confirmed, rows: { own, other }, reasons, text }[], shared: { kind, accounts, lasting?, crowd }[] }}
 *   strong links first, then by id. kinds: what makes the link; values: how many such values are shared; accounts, lasting: how many
 *   accounts have the rarest of them (lasting null in Payments, where it is not counted); rows: the most rows that one of
 *   them stands in, on each side. shared: every value that others have too; for devices of transactions with both numbers, and only `lasting`
 *   makes the crowd. With more accounts than the limit those with one day of use are counted and not listed. Throws `buyer_links_input_invalid`: an empty list would read as "none".
 */
export function linksFrom(input) {
  const { source, values } = input ?? {};
  if (!['transactions', 'pay_checkouts'].includes(source)) refuse('source');
  if (!Array.isArray(values) || !values.every(isValue)) refuse('values');
  const isOpen = OPEN_SOURCES.includes(source);
  const counted = values.map((v) => {
    const accounts = Math.max(v.accounts, 1 + v.holders.length);
    if (!countsLasting(source, v.kind)) return { ...v, accounts, crowd: accounts > crowdLimitOf(v.kind), lasting: undefined };
    if (!Number.isSafeInteger(v.lasting) || v.lasting < 0) refuse('lasting');
    const longer = v.holders.filter(isLasting), lasting = Math.max(v.lasting, longer.length + (isLasting(v) ? 1 : 0));
    return { ...v, accounts, lasting, crowd: lasting > crowdLimitOf(v.kind), holders: accounts > crowdLimitOf(v.kind) ? longer : v.holders };
  });

  const pairs = counted.filter(v => !v.crowd).flatMap(own => own.holders.map(other => ({ own, other })));
  const links = [];
  for (const [buyerId, all] of Map.groupBy(pairs, p => p.other.buyerId)) {
    const telling = all.filter(p => TELLING.includes(p.own.kind));
    if (telling.length === 0) continue;
    const kinds = ordered(telling.map(p => p.own.kind)), alsoShared = ordered(all.map(p => p.own.kind)).filter(k => !kinds.includes(k));
    const confirmed = telling.some(p => p.own.confirmed !== false && p.other.confirmed !== false);
    const rarest = telling.map(p => p.own).reduce((a, b) => (b.accounts < a.accounts ? b : a));
    links.push({
      buyerId, strength: strengthOf(isOpen, telling), kinds, alsoShared, values: telling.length, accounts: rarest.accounts, lasting: rarest.lasting ?? null, confirmed,
      rows: { own: Math.max(...telling.map(p => p.own.rows)), other: Math.max(...telling.map(p => p.other.rows)) },
      reasons: [...new Set([...kinds, ...alsoShared].flatMap(k => HARMLESS_REASONS[k])), ...(isOpen ? [ANYBODY] : [])], text: textOf(kinds, alsoShared, isOpen, confirmed, rarest.accounts),
    });
  }
  const kindOrder = Object.keys(KINDS);
  return {
    links: links.sort((a, b) => STRENGTHS.indexOf(a.strength) - STRENGTHS.indexOf(b.strength) || byText(a.buyerId, b.buyerId)),
    shared: counted.filter(v => v.accounts > 1).map(({ kind, accounts, lasting, crowd }) => ({ kind, accounts, ...(lasting === undefined ? {} : { lasting }), crowd })).sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || b.accounts - a.accounts),
  };
}
