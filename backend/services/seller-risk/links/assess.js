// backend/services/seller-risk/links/assess.js — the link assessment of one seller (plan S2 Task 4): own details, other sellers with the
// same ones, the group around, and whether a blocked seller is linked. Stores seller ids, kinds, codes and numbers, never a value or a
// fingerprint. What could not be found out is null or 'unavailable', never empty as if nothing had been found.
//
// It is a picture of its time: when a linked seller is blocked later, this assessment is not made again. Whoever shows it reads the
// block status now with blockStatusOf of store.js (the seller page does).
//
// `notCompared`: sellers whose details were never read (before the backfill, or whose own run failed or is not finished). A link to them
// cannot be seen, so "no link" may only be said without them.
import { withLimit } from '../assess.js';
import { groupOf } from './groups.js';
import { unreadableKinds } from './kinds.js';
import { blockedLinkOf, CROWD_WITH_BLOCKED, groupPartialOf, linksOf } from './rules.js';

export const VERSION = 'seller-links-v1';
/** Listed in each list; the numbers beside them are the true ones. */
export const MAX_LISTED = 50;

const attempt = (read) => { try { return read(); } catch { return null; } };
/** A code only: a message can carry values of the seller. */
export const codeOf = (error) => (typeof error?.code === 'string' && /^\w{1,40}$/.test(error.code) ? error.code : 'failed');

/** An assessment without an answer. groupPartial: nothing is known about the wider circle either. */
export function unanswered(status, reason, { at, seller }) {
  return {
    version: VERSION, at, status, reason, links: [], linkCount: null, crowds: [], crowdCount: null, group: null, groupPartial: true, blocked: null, notCompared: null, notComparedMore: null,
    unreadableKinds: seller ? attempt(() => unreadableKinds(seller)) : null, different: {}, missing: null, partial: null, simulated: seller ? seller.simulated === true : null,
  };
}

/** Unknown (null) when it fails or takes more than a third of the time: the links count for more. */
const unreadOf = (store, simulated, until) => withLimit(() => store.unreadSellers({ simulated }), Math.max(0, until - performance.now()) / 3).catch(() => ({ count: null, more: null }));

/** The first ones, blocked sellers before the others so that the cap hides none of them needlessly. */
const listed = (list, isTelling) => [...list.filter(isTelling), ...list.filter(e => !isTelling(e))].slice(0, MAX_LISTED);

/**
 * @param {object} input seller: the stored row of the platform, which also says whether it is simulated; prints: fingerprintsOf(seller), saved
 *   already, null without a key; at: when the row was read or before, ISO; store: of createLinkStore; groupUntil: when the walk over
 *   the group has to end (performance.now()). What it found by then stays, and the direct answer does not depend on it.
 *   unread: { count, more } of unreadSellers when the caller has asked already.
 * @returns {Promise<object>} never rejects
 */
export async function assessLinks({ sellerId, seller, prints, at, store, groupUntil, offReason = 'hash_key_missing', unread }) {
  if (prints === null) return unanswered('off', offReason, { at, seller });
  const simulated = seller.simulated === true;
  try {
    const own = await store.ownOf(sellerId);
    if (own.missing > 0) return unanswered('unavailable', 'seller_missing', { at, seller });
    const known = new Set(own.own.map(p => p.fingerprint));
    // stated and saved, but not there: "no links" would be wrong
    if (!prints.every(p => known.has(p.fingerprint))) return unanswered('unavailable', 'fingerprints_missing', { at, seller });
    // before the look at the others: who is saved in between counts as unread, never the other way round
    const notRead = own.own.length === 0 ? { count: 0, more: false } : unread ?? await unreadOf(store, simulated, groupUntil);
    const { counts, missing: gone } = await store.countsOf(own.own, { simulated, sellerId });
    const { others, missing: goneToo } = await store.othersSharing(sellerId, { simulated, own: own.own, counts });
    const { links, crowds } = linksOf({ sellerId, simulated, own: own.own, others, counts });

    const group = await groupOf({ sellerId, simulated, neighbours: (ids) => withLimit(() => store.neighbours(ids), Math.max(0, groupUntil - performance.now())) });
    const blocked = blockedLinkOf({ links, crowds, group, partial: own.partial });
    return {
      version: VERSION, at, status: blocked === 'unavailable' ? 'unavailable' : 'done', reason: blocked === 'unavailable' ? 'own_details_partial' : null,
      links: listed(links, l => l.blocked), linkCount: links.length,
      crowds: listed(crowds, c => c.reason === CROWD_WITH_BLOCKED), crowdCount: crowds.length,
      group: { status: group.status, members: listed(group.members, m => m.blocked), memberCount: group.members.length, steps: group.steps, tooLarge: group.tooLarge, nearestBlocked: group.nearestBlocked },
      groupPartial: groupPartialOf(group), blocked: blocked === 'unavailable' ? null : blocked, notCompared: notRead.count, notComparedMore: notRead.more,
      unreadableKinds: unreadableKinds(seller), different: own.different, missing: Math.max(gone, goneToo, group.missing), partial: own.partial, simulated,
    };
  } catch (error) { return unanswered('unavailable', codeOf(error), { at, seller }); }
}
