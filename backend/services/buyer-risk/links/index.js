// backend/services/buyer-risk/links/index.js — links between buyer accounts (buyer risk B3a). Recorded only: no decision, score, route or page.
// recordBuyer writes the fingerprints of one buyer, linksOfBuyer reads the links live and writes nothing, deleteBuyer takes a buyer out. None of them
// rejects for a database that fails; "unavailable" and "unknown" never mean "none".
// deps: { db: db_ops, now, key: `secret` of resolvePaymentsHashKey, isPostgres, timeoutMs }
import { fingerprintOf, keyIdOf } from './fingerprint.js';
import { buyerIdOf, SOURCES, valuesOf } from './kinds.js';
import { linksFrom, TELLING } from './rules.js';
import { codeOf, createStore, MAX_SAVED } from './store.js';

export { MAX_UNREAD } from './store.js';
/** Newest rows of a buyer that one reading looks at. */
export const LIMITS = Object.freeze(Object.fromEntries(Object.entries(SOURCES).map(([name, s]) => [name, s.limit])));
/** Listed links; linkCount is the true number. */
export const MAX_LISTED = 50;

const isoNow = (now) => new Date(now()).toISOString();
const keyReason = (key) => (key === undefined || key === null || key === '' ? 'hash_key_missing' : 'hash_key_invalid');

/** The newest values of each kind, at most MAX_SAVED of one. */
function printsOf(values, key) {
  return [...Map.groupBy(values, v => v.kind).values()].flatMap(list => list.toSorted((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0)).slice(0, MAX_SAVED))
    .map(({ value, ...seen }) => ({ ...seen, fingerprint: fingerprintOf(seen.kind, value, key) }));
}

async function recordSource(source, buyerId, { store, key, keyId, at }) {
  try {
    const { rows, cutOff } = await store.rowsOfBuyer(source, buyerId);
    const { values, unreadable } = valuesOf(source, rows, { now: Date.parse(at) });
    const prints = printsOf(values, key);
    const isCut = cutOff || prints.length < values.length;
    const saved = await store.save(source, buyerId, { prints, rows: rows.length, cutOff: isCut, keyId, at });
    return { source, status: saved ? 'recorded' : 'overtaken', reason: null, rows: rows.length, values: prints.length, unreadable, cutOff: isCut };
  } catch (error) { return { source, status: 'unavailable', reason: codeOf(error), rows: null, values: null, unreadable: [], cutOff: null }; }
}

/**
 * Reads the rows of a buyer and stores the fingerprints of what the account used; may be repeated. Two at a time do no harm: the reading that
 * began later wins.
 * @returns {Promise<{ buyerId, at, status: 'recorded'|'partial'|'unavailable'|'off'|'refused', reason, sources: object[] }>} partial: one source failed
 */
export async function recordBuyer({ buyerId } = {}, { now = Date.now, key, ...deps }) {
  const at = isoNow(now);   // before the rows are read, so that whatever comes meanwhile counts as newer
  const id = buyerIdOf(buyerId), keyId = keyIdOf(key);
  if (!id) return { buyerId: null, at, status: 'refused', reason: 'buyer_not_given', sources: [] };
  if (!keyId) return { buyerId: id, at, status: 'off', reason: keyReason(key), sources: [] };
  const store = createStore(deps);
  const sources = [];
  for (const source of Object.keys(SOURCES)) sources.push(await recordSource(source, id, { store, key, keyId, at }));
  const lost = sources.filter(s => s.status === 'unavailable');
  return { buyerId: id, at, status: lost.length === 0 ? 'recorded' : lost.length < sources.length ? 'partial' : 'unavailable', reason: lost.length === sources.length ? lost[0].reason : null, sources };
}

const TEXTS = {
  none: 'No other account on record used the same card or device.',
  off: 'The comparison of accounts is switched off.', unavailable: 'The accounts could not be compared. That does not mean that there is no link.',
  never_recorded: 'This buyer was never compared with others.', recorded_with_another_key: 'This buyer was compared under an earlier key only.', buyer_not_given: 'No buyer is named.',
  outdated: 'The buyer has rows that came after the last reading.', cut_off: 'Not everything this account used was read.', others_not_read: 'Some other buyers were not read, so a link to them would not be seen.',
  others_not_known: 'It is not known whether all other buyers were read.', no_card_or_device: 'No card or device of this buyer is on record that could be compared.',
  crowd: 'A card or device is used by so many accounts that it links nobody.', simulated: 'These records are simulated.',
};
const say = (...codes) => codes.filter(Boolean).map(c => TEXTS[c]).join(' ');

async function linksOfSource(source, buyerId, { store, keyId }) {
  const { simulated } = SOURCES[source];
  const head = { source, simulated };
  const without = (answer, reason) => ({ ...head, answer, reason, open: [], recordedAt: null, links: [], linkCount: null, shared: [], notCompared: null, text: say(TEXTS[answer] ? answer : reason) });
  if (!buyerId) return without('unknown', 'buyer_not_given');
  if (!keyId.id) return without('off', keyId.reason);
  try {
    const mark = await store.markOf(source, buyerId);
    if (!mark) return without('unknown', 'never_recorded');
    if (mark.keyId !== keyId.id) return without('unknown', 'recorded_with_another_key');
    // before the look at the others: who is read in between counts as not read, never the other way round
    const notCompared = await store.unread(source, buyerId, keyId.id).catch(() => null);
    const { values, partial } = await store.around(source, buyerId, keyId.id);
    const { links, shared } = linksFrom({ source, values });
    const open = [
      mark.outdated && 'outdated', (mark.cutOff || partial) && 'cut_off', notCompared === null && 'others_not_known', notCompared && (notCompared.count > 0 || notCompared.more) && 'others_not_read',
      !values.some(v => TELLING.includes(v.kind)) && 'no_card_or_device', shared.some(s => s.crowd && TELLING.includes(s.kind)) && 'crowd',
    ].filter(Boolean);
    const answer = links.length > 0 ? 'links' : open.length > 0 ? 'unknown' : 'none';
    return { ...head, answer, reason: null, open, recordedAt: mark.readAt, links: links.slice(0, MAX_LISTED), linkCount: links.length, shared, notCompared, text: say(answer === 'none' && 'none', ...open, simulated && 'simulated') };
  } catch (error) { return without('unavailable', codeOf(error)); }
}

/**
 * The accounts that share a card or a device with this one, for each source apart.
 * @returns {Promise<{ buyerId, readAt, sources: { source, simulated, answer: 'links'|'none'|'unknown'|'unavailable'|'off', reason, open: string[], recordedAt,
 *   links, linkCount, shared, notCompared: { count, more }|null, text }[] }>} links and shared: see linksFrom in rules.js. open: what was not seen;
 *   with any of it "none" is not said. linkCount null: there is no answer.
 */
export async function linksOfBuyer({ buyerId } = {}, { now = Date.now, key, ...deps }) {
  const id = buyerIdOf(buyerId), store = createStore(deps);
  const keyId = { id: keyIdOf(key), reason: keyReason(key) };
  const sources = [];
  for (const source of Object.keys(SOURCES)) sources.push(await linksOfSource(source, id, { store, keyId }));
  return { buyerId: id, readAt: isoNow(now), sources };
}

/** For a buyer whose data are deleted. The rows of the sources are not touched: while they are there, the next recordBuyer makes the fingerprints again. */
export async function deleteBuyer({ buyerId } = {}, deps) {
  const id = buyerIdOf(buyerId);
  if (!id) return { status: 'refused', reason: 'buyer_not_given', deleted: null };
  try { return { status: 'deleted', reason: null, deleted: await createStore(deps).remove(id) }; } catch (error) { return { status: 'unavailable', reason: codeOf(error), deleted: null }; }
}
