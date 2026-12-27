// backend/services/buyer-risk/links/index.js — links between buyer accounts (buyer risk B3a). Recorded only: no decision, score, route or page.
// recordBuyer writes the fingerprints of one buyer, linksOfBuyer reads the links live and writes nothing, deleteBuyer takes a buyer out. None of them
// rejects for a database that fails; "unavailable" and "unknown" never mean "none".
// Times are those of the database, which also stamps the rows.
// deps: { db: db_ops, key: `secret` of resolvePaymentsHashKey, isPostgres, timeoutMs }
import { fingerprintOf, keyIdOf } from './fingerprint.js';
import { buyerIdOf, SOURCES, valuesOf } from './kinds.js';
import { CROWD_LIMIT, linksFrom, TELLING } from './rules.js';
import { codeOf, createStore } from './store.js';

export { MAX_UNREAD } from './store.js';
/** Newest rows of a buyer that one reading looks at. */
export const LIMITS = Object.freeze(Object.fromEntries(Object.entries(SOURCES).map(([name, s]) => [name, s.limit])));
/** Listed links; linkCount is the true number. */
export const MAX_LISTED = 50;

const keyReason = (key) => (key === undefined || key === null || key === '' ? 'hash_key_missing' : 'hash_key_invalid');

/** Every value that was found: leaving some out would let anybody push a link out with rows of invented devices. */
function printsOf(values, key) {
  return values.map(({ value, ...seen }) => ({ ...seen, fingerprint: fingerprintOf(seen.kind, value, key) }));
}

async function recordSource(source, buyerId, { store, key, keyId, at }) {
  try {
    const { rows, cutOff } = await store.rowsOfBuyer(source, buyerId);
    const { values, unreadable } = valuesOf(source, rows, { now: Date.parse(at) });
    const prints = printsOf(values, key);
    const saved = await store.save(source, buyerId, { prints, rows: rows.length, cutOff, unreadable, keyId, at });
    return { source, status: saved ? 'recorded' : 'overtaken', reason: null, rows: rows.length, values: prints.length, unreadable, cutOff };
  } catch (error) { return notRead(source, codeOf(error)); }
}
const notRead = (source, reason) => ({ source, status: 'unavailable', reason, rows: null, values: null, unreadable: [], cutOff: null });

/**
 * Reads the rows of a buyer and stores the fingerprints of what the account used; may be repeated. Two at a time do no harm: the reading that
 * began later wins.
 * Several at a time do no harm, but a deletion of the buyer meanwhile is undone, see deleteBuyer.
 * @returns {Promise<{ buyerId, at, status: 'recorded'|'partial'|'unavailable'|'off'|'refused', reason, sources: object[] }>} partial: one source failed
 */
export async function recordBuyer(input, { key, ...deps }) {
  const id = buyerIdOf(input?.buyerId), keyId = keyIdOf(key);
  if (!id) return { buyerId: null, at: null, status: 'refused', reason: 'buyer_not_given', sources: [] };
  if (!keyId) return { buyerId: id, at: null, status: 'off', reason: keyReason(key), sources: [] };
  const store = createStore(deps);
  const sources = [];
  let at;   // before the rows are read, so that whatever comes meanwhile counts as newer
  try { at = await store.clock(); } catch (error) { const reason = codeOf(error); return { buyerId: id, at: null, status: 'unavailable', reason, sources: Object.keys(SOURCES).map(s => notRead(s, reason)) }; }
  for (const source of Object.keys(SOURCES)) sources.push(await recordSource(source, id, { store, key, keyId, at }));
  const lost = sources.filter(s => s.status === 'unavailable');
  return { buyerId: id, at, status: lost.length === 0 ? 'recorded' : lost.length < sources.length ? 'partial' : 'unavailable', reason: lost.length === sources.length ? lost[0].reason : null, sources };
}

/** What each source holds of cards and devices, and how it is named. */
const HOLDS = { transactions: { where: 'In the transactions', what: 'device' }, pay_checkouts: { where: 'In Payments', what: 'card or device' } };
const TEXTS = {
  none: ({ where, what }) => `${where} no other account on record used the same ${what}.`,
  off: 'The comparison of accounts is switched off.', unavailable: 'The accounts could not be compared. That does not mean that there is no link.',
  never_recorded: 'This buyer was never compared with others.', recorded_with_another_key: 'This buyer was compared under an earlier key only.', buyer_not_given: 'No buyer is named.',
  outdated: 'The buyer has rows that came after the last reading.', cut_off: 'Not everything this account used was read.', unreadable: ({ what }) => `A ${what} of this buyer was stated in a form that cannot be compared.`,
  others_not_known: 'It is not known whether all other buyers were read.', others_not_read: 'Some other buyers were not read, so a link to them would not be seen.',
  others_cut_off: 'Some other buyers were read only in part, so a link to them may be missing.', others_unreadable: ({ what }) => `A ${what} of another buyer could not be compared, so a link may be missing.`,
  unread_ids: 'Rows under ids with several outer spaces belong to no account here and were not compared.',
  no_card_or_device: ({ what }) => `No ${what} of this buyer is on record that could be compared.`,
  crowd: ({ what }) => `A ${what} is used by so many accounts that it links nobody. That is no sign that it is harmless.`,
  only_counted: 'So many accounts share a device that those which used it on one day only are counted and not listed.', simulated: 'These records are simulated.',
};
const say = (source, ...codes) => codes.filter(Boolean).map(c => (typeof TEXTS[c] === 'function' ? TEXTS[c](HOLDS[source]) : TEXTS[c])).join(' ');

async function linksOfSource(source, buyerId, { store, keyId }) {
  const { simulated } = SOURCES[source];
  const head = { source, simulated };
  const without = (answer, reason) => ({ ...head, answer, reason, open: [], recordedAt: null, links: [], linkCount: null, shared: [], notCompared: null, unreadable: [], unreadIds: null, text: say(source, TEXTS[answer] ? answer : reason) });
  if (!buyerId) return without('unknown', 'buyer_not_given');
  if (!keyId.id) return without('off', keyId.reason);
  try {
    const mark = await store.markOf(source, buyerId);
    if (!mark) return without('unknown', 'never_recorded');
    if (mark.keyId !== keyId.id) return without('unknown', 'recorded_with_another_key');
    // before the look at the others: who is read in between counts as not read, never the other way round
    const notCompared = await store.unread(source, buyerId, keyId.id).catch(() => null), partly = await store.partly(source, buyerId, keyId.id).catch(() => null), unreadIds = await store.unreadIds(source).catch(() => null);
    const { values, partial } = await store.around(source, buyerId, keyId.id);
    const { links, shared } = linksFrom({ source, values });
    const open = [
      mark.outdated && 'outdated', (mark.cutOff || partial) && 'cut_off', mark.unreadable.some(k => TELLING.includes(k)) && 'unreadable', (notCompared === null || partly === null || unreadIds === null) && 'others_not_known', notCompared && (notCompared.count > 0 || notCompared.more) && 'others_not_read', partly?.cutOff && 'others_cut_off', partly?.unreadable && 'others_unreadable',
      !values.some(v => TELLING.includes(v.kind)) && 'no_card_or_device', shared.some(s => s.crowd && TELLING.includes(s.kind)) && 'crowd', shared.some(s => s.lasting !== undefined && !s.crowd && s.accounts > CROWD_LIMIT) && 'only_counted',
    ].filter(Boolean);
    const answer = links.length > 0 ? 'links' : open.length > 0 ? 'unknown' : 'none';
    return { ...head, answer, reason: null, open, recordedAt: mark.readAt, links: links.slice(0, MAX_LISTED), linkCount: links.length, shared, notCompared, unreadable: mark.unreadable, unreadIds, text: say(source, answer === 'none' && 'none', ...open, unreadIds && 'unread_ids', simulated && 'simulated') };
  } catch (error) { return without('unavailable', codeOf(error)); }
}

/**
 * The accounts that share a card or a device with this one, for each source apart.
 * @returns {Promise<{ buyerId, readAt, sources: { source, simulated, answer: 'links'|'none'|'unknown'|'unavailable'|'off', reason, open: string[], recordedAt,
 *   links, linkCount, shared, notCompared: { count, more }|null, unreadable: string[], unreadIds: boolean|null, text }[] }>} links and shared: see linksFrom in rules.js. open: what was not seen;
 *   with any of it "none" is not said. unreadable: kinds that a row of this buyer stated in a form that cannot be compared; an address among
 *   them leaves "none" standing, because it links nobody. unreadIds: rows stand under ids that nobody can record; that is said in the text and leaves "none" standing too.
 *   linkCount null: there is no answer.
 */
export async function linksOfBuyer(input, { key, ...deps }) {
  const id = buyerIdOf(input?.buyerId), store = createStore(deps);
  const keyId = { id: keyIdOf(key), reason: keyReason(key) };
  const clock = id && keyId.id ? store.clock().catch(() => null) : null;
  const sources = [];
  for (const source of Object.keys(SOURCES)) sources.push(await linksOfSource(source, id, { store, keyId }));
  return { buyerId: id, readAt: await clock, sources };
}

const DELETE_AGAIN = 'A reading of this buyer that is still under way brings the rows back: delete the buyer again when it has ended.';
/** For a buyer whose data are deleted. The rows of the sources are not touched: while they are there, the next recordBuyer makes the fingerprints
 *  again. So does one that is under way, and nothing here can see that: the caller first stops recording this buyer, or deletes again after it. */
export async function deleteBuyer(input, deps) {
  const id = buyerIdOf(input?.buyerId);
  if (!id) return { status: 'refused', reason: 'buyer_not_given', deleted: null, text: TEXTS.buyer_not_given };
  try { return { status: 'deleted', reason: null, deleted: await createStore(deps).remove(id), text: DELETE_AGAIN }; } catch (error) { return { status: 'unavailable', reason: codeOf(error), deleted: null, text: 'Nothing is known to be deleted.' }; }
}
