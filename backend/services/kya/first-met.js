// backend/services/kya/first-met.js — did the agent first meet the shop it paid on a flagged page of another shop (plan K5 Task 6)? Such a page
// counts only when its text holds the shop's counterparty id as a whole token. A page that names a shop by its display name alone is not
// caught: names are not unique, and similar ones would accuse honest shops. Ids and texts stay in here; the answers are yes, no and unknown.

/** Rows read at once, and most pages and most mandates looked up for one checkout. */
const PARALLEL = 10;
export const EARLIER_LOOKUPS = 100;
/** What continues an id: SLR-A is not named by SLR-A2 or SLR-A-B. `_` and `-` do so only with a letter or digit behind them (in front of
 *  the id: before them), so that `_SLR-A_` in Markdown or `SLR-A- cheap` still names it. */
/** Characters that nobody sees (zero-width ones, soft hyphens). Any number of them may stand inside an id; one beside it ends it, also
 *  where it is a letter or a mark to Unicode. */
const UNSEEN = '[\\p{Cf}\\p{Default_Ignorable_Code_Point}]';
const PART = `(?!${UNSEEN})[\\p{L}\\p{N}\\p{M}]`;
const JOINED = `(?!${UNSEEN})[\\p{L}\\p{N}]`;

export function namesShop(text, counterparty) {
  if (typeof text !== 'string' || typeof counterparty !== 'string') return false;
  // without its own unseen characters: two repetitions side by side in the pattern would backtrack
  const id = [...counterparty.replace(new RegExp(UNSEEN, 'gu'), '')].map(c => c.replace(/[\\^$.*+?()[\]{}|/]/, '\\$&')).join(`${UNSEEN}*`);
  return id !== '' && new RegExp(`(?<!${PART}|${JOINED}[_-])${id}(?!${PART}|[_-]${JOINED})`, 'iu').test(text);
}

/** Whether `is` holds for one of `keys`: true, false, or null when a row is missing or there are more than are looked up. */
async function some(keys, get, is) {
  let unknown = keys.length > EARLIER_LOOKUPS;
  for (let i = 0; i < Math.min(keys.length, EARLIER_LOOKUPS); i += PARALLEL) {
    const batch = keys.slice(i, Math.min(i + PARALLEL, EARLIER_LOOKUPS));
    const rows = await Promise.all(batch.map(get));
    if (rows.some((row, n) => row && is(row, batch[n]))) return true;
    unknown ||= rows.some(row => !row);
  }
  return unknown ? null : false;
}

/** Whether the agent had read a page of this shop, or made a verified purchase there, before the time `ts`; null: cannot be decided.
 *  A page id that is not known says nothing about a shop and is passed over: an agent could report a made-up one to suppress the signal.
 *  `pages` ({ pageId, firstRead }) and `checkouts` (request rows): what is known of the window; `truncated`: that is not all. A failed read is thrown. */
export async function dealtBefore({ stores, pages, checkouts, truncated, counterparty, ts }) {
  const read = await some(pages.filter(p => p.firstRead < ts).map(p => p.pageId), async id => (await stores.pages.get(id)) ?? {}, row => row.counterparty === counterparty);
  if (read) return true;
  const earlier = new Map();   // mandate -> its reservations
  for (const c of checkouts) if (c.ts < ts) earlier.set(c.mandateId ?? '', [...(earlier.get(c.mandateId ?? '') ?? []), c.reservationId ?? '']);
  let lost = false;   // a purchase that nobody can tell the shop of
  const bought = await some([...earlier.keys()], id => (id ? stores.mandates.get(id) : null), (mandate, id) => earlier.get(id).some((reservationId) => {
    const shop = Object.hasOwn(mandate.reservations ?? {}, reservationId) ? mandate.reservations[reservationId].counterparty : null;
    lost ||= !shop;
    return shop === counterparty;
  }));
  if (bought) return true;
  return truncated || lost || read === null || bought === null ? null : false;
}
