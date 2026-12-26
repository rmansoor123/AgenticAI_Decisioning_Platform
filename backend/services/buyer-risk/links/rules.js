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
// So a link over transactions is never strong, is weak when one entry could have made it, and always says so. This makes planting more
// work, it does not prevent it: rows on two days are planted as easily. Only a login for that route would.
export const KINDS = Object.freeze({ card: 'telling', device: 'telling', shippingAddress: 'beside', billingAddress: 'beside', ip: 'beside' });
export const TELLING = Object.freeze(Object.keys(KINDS).filter(k => KINDS[k] === 'telling'));

/** What more accounts than this have in common proves nothing: a test card, one model of phone, a parcel shop. */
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

function textOf(kinds, alsoShared, isOpen) {
  return [
    `These accounts share ${listed([...kinds, ...alsoShared].map(k => NAMES[k]))}.`, `That can be harmless: ${kinds.map(k => INNOCENT[k]).join('; ')}.`, 'It does not say who uses them.',
    isOpen ? 'Anybody can enter a transaction under any buyer, without a login, so somebody else may have made this link.' : null,
  ].filter(Boolean).join(' ');
}

/**
 * @param {object} input source: 'transactions' or 'pay_checkouts'; values: of one buyer [{ kind, accounts, rows, firstAt, lastAt, holders: [{ buyerId, rows,
 *   firstAt, lastAt }] }], one entry for each value; accounts: how many have it, this one included (from the limit on "more" is enough);
 *   holders: the others, may be left out for a crowd
 * @returns {{ links: { buyerId, strength, kinds, alsoShared, values, rows: { own, other }, reasons, text }[], shared: { kind, accounts, crowd }[] }}
 *   strong links first, then by id. kinds: what makes the link; values: how many such values are shared; rows: the most rows that one of
 *   them stands in, on each side. shared: every value that others have too. Throws `buyer_links_input_invalid`: an empty list would read as "none".
 */
export function linksFrom(input) {
  const { source, values } = input ?? {};
  if (!['transactions', 'pay_checkouts'].includes(source)) refuse('source');
  if (!Array.isArray(values) || !values.every(isValue)) refuse('values');
  const isOpen = OPEN_SOURCES.includes(source);
  const counted = values.map(v => { const accounts = Math.max(v.accounts, 1 + v.holders.length); return { ...v, accounts, crowd: accounts > crowdLimitOf(v.kind) }; });

  const pairs = counted.filter(v => !v.crowd).flatMap(own => own.holders.map(other => ({ own, other })));
  const links = [];
  for (const [buyerId, all] of Map.groupBy(pairs, p => p.other.buyerId)) {
    const telling = all.filter(p => TELLING.includes(p.own.kind));
    if (telling.length === 0) continue;
    const kinds = ordered(telling.map(p => p.own.kind)), alsoShared = ordered(all.map(p => p.own.kind)).filter(k => !kinds.includes(k));
    links.push({
      buyerId, strength: strengthOf(isOpen, telling), kinds, alsoShared, values: telling.length,
      rows: { own: Math.max(...telling.map(p => p.own.rows)), other: Math.max(...telling.map(p => p.other.rows)) },
      reasons: [...new Set([...kinds, ...alsoShared].flatMap(k => HARMLESS_REASONS[k])), ...(isOpen ? [ANYBODY] : [])], text: textOf(kinds, alsoShared, isOpen),
    });
  }
  const kindOrder = Object.keys(KINDS);
  return {
    links: links.sort((a, b) => STRENGTHS.indexOf(a.strength) - STRENGTHS.indexOf(b.strength) || byText(a.buyerId, b.buyerId)),
    shared: counted.filter(v => v.accounts > 1).map(({ kind, accounts, crowd }) => ({ kind, accounts, crowd })).sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || b.accounts - a.accounts),
  };
}
