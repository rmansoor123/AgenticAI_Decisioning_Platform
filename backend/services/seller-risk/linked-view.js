// backend/services/seller-risk/linked-view.js — what the seller page shows of a stored link assessment (plan S2 Task 6), with the status that
// the linked sellers have now. An explicit field list: ids, kinds, codes and numbers. A row can be edited from outside, so every part is
// checked, and an assessment with one wrong part is told to be unreadable as a whole: "nothing found" must never come from a broken row.
// Only a kind or reason that this version does not know is no such fault; it becomes 'other' or is left out.
import { isIsoTs } from '../../agents/core/account-security/fields.js';
import { withLimit } from './assess.js';
import { MAX_LISTED, VERSION } from './links/assess.js';
import { MAX_SELLERS, MAX_STEPS } from './links/groups.js';
import { KINDS } from './links/kinds.js';
import { blockedLinkOf, CROWD_LIMIT, CROWD_WITH_BLOCKED, HARMLESS_REASONS, isCrowd, isKind, isStrongKind, isText, orderedKinds, strengthOf, WEAK_CROWD_LIMIT } from './links/rules.js';
import { SELLER_STATUSES } from './view.js';

/** On the page; the numbers beside the lists are the true ones. */
const MAX_SHOWN = 20;
const MAX_ID_LENGTH = 100;
const STATUS_LIMIT_MS = 3000;
const OFF_REASONS = ['hash_key_missing', 'hash_key_invalid'];
const REASONS = [...new Set(Object.values(HARMLESS_REASONS))];

function must(ok) { if (!ok) throw new Error('unreadable'); }
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
/** A list cut at MAX_LISTED beside its true number, each entry read by `read`. */
function listOf(list, count, read) {
  must(Array.isArray(list) && isCount(count) && list.length === Math.min(count, MAX_LISTED));
  return list.map(read);
}
const areCodes = (list) => Array.isArray(list) && list.every(isText);
const kindsView = (kinds) => [...orderedKinds(kinds), ...(kinds.every(isKind) ? [] : ['other'])];

/** Sellers whose details were never read: { count, more }, more: there may be others; null when one of the two is not known. */
function readUnread({ notCompared, notComparedMore }) {
  must([undefined, null].includes(notCompared) || isCount(notCompared));
  must([undefined, null, true, false].includes(notComparedMore));
  return isCount(notCompared) && typeof notComparedMore === 'boolean' ? { count: notCompared, more: notComparedMore } : null;
}
/** Whether the seller ever stated a detail that can be compared. */
function readComparable({ different }) {
  must(different !== null && typeof different === 'object' && !Array.isArray(different) && Object.values(different).every(n => isCount(n) && n > 0));
  return Object.keys(different).length > 0;
}

function readLink(l) {
  must(isText(l?.sellerId) && ['strong', 'possible'].includes(l.strength) && typeof l.blocked === 'boolean' && typeof l.current === 'boolean');
  must(areCodes(l.kinds) && l.kinds.length > 0 && areCodes(l.reasons));
  must(!l.kinds.every(isKind) || strengthOf(l.kinds) === l.strength);
  return { sellerId: l.sellerId, strength: l.strength, kinds: l.kinds, reasons: l.reasons, blocked: l.blocked, current: l.current };
}
function readMember(m) {
  must(isText(m?.sellerId) && Number.isInteger(m.step) && m.step >= 1 && m.step <= MAX_STEPS && typeof m.blocked === 'boolean');
  must(isText(m.via?.sellerId) && areCodes(m.via.kinds));
  return { sellerId: m.sellerId, step: m.step, blocked: m.blocked, via: { sellerId: m.via.sellerId, kinds: m.via.kinds } };
}
function readCrowd(c) {
  must(isText(c?.kind) && isCount(c.count) && [null, CROWD_WITH_BLOCKED].includes(c.reason) && (!isKind(c.kind) || isCrowd(c.kind, c.count)));
  return { kind: c.kind, count: c.count, reason: c.reason };
}
function readGroup(g) {
  must(['done', 'unavailable'].includes(g?.status) && typeof g.tooLarge === 'boolean' && isCount(g.steps) && g.steps <= MAX_STEPS && isCount(g.memberCount) && g.memberCount < MAX_SELLERS);
  must(g.nearestBlocked === null || (Number.isInteger(g.nearestBlocked) && g.nearestBlocked >= 1 && g.nearestBlocked <= MAX_STEPS));
  return { status: g.status, members: listOf(g.members, g.memberCount, readMember), memberCount: g.memberCount, steps: g.steps, tooLarge: g.tooLarge, nearestBlocked: g.nearestBlocked };
}
const areDifferent = (list) => new Set(list.map(e => e.sellerId)).size === list.length;

/** The assessment with everything checked. `links` is null when there is no answer about other sellers. */
function read(a) {
  must(a !== null && typeof a === 'object' && a.version === VERSION && isIsoTs(a.at) && ['done', 'unavailable', 'off'].includes(a.status));
  must(typeof a.groupPartial === 'boolean' && [null, true, false].includes(a.simulated) && (a.unreadableKinds === null || areCodes(a.unreadableKinds)));
  const shared = { status: a.status, at: a.at, simulated: a.simulated === true, reason: a.reason, unreadableKinds: a.unreadableKinds, groupPartial: a.groupPartial, unread: readUnread(a) };
  if (a.linkCount === null) {
    must(a.status !== 'done' && a.blocked === null && a.group === null && Array.isArray(a.links) && a.links.length === 0);
    return { ...shared, links: null };
  }
  must(a.status !== 'off' && isCount(a.missing) && a.partial === (a.status === 'unavailable'));
  const links = listOf(a.links, a.linkCount, readLink), crowds = listOf(a.crowds, a.crowdCount, readCrowd), group = readGroup(a.group);
  must(areDifferent(links) && areDifferent(group.members));
  const comparable = readComparable(a);
  must(comparable || (links.length === 0 && crowds.length === 0 && group.members.length === 0));
  must([null, 'near_blocked', 'linked_to_blocked'].includes(a.blocked) && (a.status === 'done' || a.blocked === null));
  if (a.status === 'done') {
    const made = blockedLinkOf({ links, crowds, group, partial: false });
    // a list that was cut can lack the stronger one of two reasons, but never every reason
    const isCut = a.linkCount > links.length || group.memberCount > group.members.length;
    must(isCut ? (made === null) === (a.blocked === null) : made === a.blocked);
  }
  const groupPartial = a.groupPartial || group.tooLarge || group.status !== 'done';
  return { ...shared, groupPartial, comparable, links, linkCount: a.linkCount, crowds, group, blocked: a.blocked, missing: a.missing, partial: a.partial };
}

/** Why only a note: 'contact' (e-mail and phone), 'possible' (a weaker link), 'two_steps', 'crowd'. */
function becauseOf({ blocked, links, crowds, group }) {
  if (blocked !== 'near_blocked') return [];
  const near = links.filter(l => l.blocked);
  return [
    ...(near.some(l => l.strength === 'strong') || group.nearestBlocked === 1 ? ['contact'] : []),
    ...(near.some(l => l.strength === 'possible') ? ['possible'] : []),
    ...(group.nearestBlocked === 2 ? ['two_steps'] : []),
    ...(crowds.some(c => c.reason === CROWD_WITH_BLOCKED) ? ['crowd'] : []),
  ];
}

/** The blocked sellers with a weaker link: how many, and over which kinds. */
function weakerOf({ blocked, links }) {
  const near = blocked === 'near_blocked' ? links.filter(l => l.blocked && l.strength === 'possible') : [];
  return near.length > 0 ? { count: near.length, kinds: kindsView(near.flatMap(l => l.kinds)) } : null;
}

/** The answer with the status that everybody has now; null when it is the same as then, 'unknown' when not everybody was asked about. */
function answerNow({ links, linkCount, crowds, group, blocked }, isBlocked) {
  const members = group.members.map(m => ({ ...m, blocked: isBlocked(m) }));
  const steps = members.filter(m => m.blocked).map(m => m.step);
  // a blocked seller that is not listed (a step that was too large, a list that was cut) counts as before
  const isListed = group.members.some(m => m.blocked && m.step === group.nearestBlocked);
  if (group.nearestBlocked !== null && !isListed) steps.push(group.nearestBlocked);
  const now = blockedLinkOf({ links: links.map(l => ({ ...l, blocked: isBlocked(l) })), crowds, group: { ...group, members, nearestBlocked: steps.length > 0 ? Math.min(...steps) : null }, partial: false });
  // only the strongest answer cannot be changed by a seller who is not listed; the sellers of a crowd are never listed
  const isCut = linkCount > links.length || (now === null && group.memberCount > group.members.length);
  if (now !== 'linked_to_blocked' && isCut) return 'unknown';
  if (now === blocked) return null;
  return now ?? (crowds.some(c => isStrongKind(c.kind)) ? 'unknown' : 'none');
}

/** Map id -> { status, blocked } in one question; null when that failed. Who is not in it is gone. */
async function statusNow(ids, blockStatusOf) {
  try {
    const { sellers } = await withLimit(async () => blockStatusOf(ids), STATUS_LIMIT_MS);
    must(sellers.every(s => isText(s.sellerId) && typeof s.blocked === 'boolean'));
    return new Map(sellers.map(s => [s.sellerId, { status: SELLER_STATUSES.includes(s.status) ? s.status : 'unknown', blocked: s.blocked }]));
  } catch { return null; }
}

const idView = (id) => (id.length <= MAX_ID_LENGTH ? id : null);
/** Blocked ones first, so that the cut hides none of them needlessly. */
const shown = (list) => [...list.filter(e => e.blocked), ...list.filter(e => !e.blocked)].slice(0, MAX_SHOWN);

function crowdsView(crowds) {
  const byKind = Map.groupBy(crowds, c => (isKind(c.kind) ? c.kind : 'other'));
  return [...byKind].map(([kind, list]) => ({ kind, limit: KINDS[kind] === 'weak' ? WEAK_CROWD_LIMIT : CROWD_LIMIT, blocked: list.some(c => c.reason === CROWD_WITH_BLOCKED) }));
}

async function viewOf(a, blockStatusOf) {
  const state = a.status === 'done' ? a.blocked ?? 'none' : a.status;
  const head = { state, at: a.at, simulated: a.simulated };
  const offReason = a.status === 'off' && OFF_REASONS.includes(a.reason) ? a.reason : null;
  const kinds = a.unreadableKinds && kindsView(a.unreadableKinds);
  if (a.links === null) return { ...head, live: true, comparable: null, now: null, offReason, because: [], weaker: null, notCompared: { group: a.groupPartial, own: false, gone: 0, kinds, unread: a.unread }, count: null, sellers: [], crowds: [], group: null };

  const ids = [...new Set([...a.links, ...a.group.members].map(e => e.sellerId))];
  const now = await statusNow(ids, blockStatusOf);
  const today = ({ sellerId, blocked }) => {
    const known = now?.get(sellerId);
    return { status: known?.status ?? null, blocked: known?.blocked ?? blocked, blockedThen: blocked, gone: now !== null && !known };
  };
  const members = a.group.members.map(m => ({ sellerId: idView(m.sellerId), step: m.step, via: m.step === 1 ? null : idView(m.via.sellerId), ...today(m) }));
  const blockedMembers = members.filter(m => m.blocked).sort((x, y) => x.step - y.step);
  return {
    ...head, comparable: a.comparable, live: now !== null, now: a.status === 'done' && now !== null ? answerNow(a, e => today(e).blocked) : null, offReason, because: becauseOf(a), weaker: weakerOf(a),
    notCompared: { group: a.groupPartial, own: a.partial, gone: a.missing, kinds, unread: a.unread },
    count: a.linkCount,
    sellers: shown(a.links.map(l => ({ sellerId: idView(l.sellerId), strength: l.strength, kinds: kindsView(l.kinds), reasons: l.reasons.filter(r => REASONS.includes(r)), current: l.current, ...today(l) }))),
    crowds: crowdsView(a.crowds),
    group: a.group.status !== 'done' ? null : { count: a.group.memberCount, steps: a.group.steps, tooLarge: a.group.tooLarge, blockedCount: blockedMembers.length, more: a.group.memberCount > members.length, blocked: blockedMembers.slice(0, MAX_SHOWN) },
  };
}

/**
 * @param {object} seller the stored data of one seller
 * @param {{ blockStatusOf: (ids: string[]) => Promise<{ sellers: object[] }> }} options of links/store.js; asked at most once
 * @returns {Promise<object|null>} never rejects. null: not assessed; { state: 'unreadable' }; else state 'linked_to_blocked', 'near_blocked', 'none',
 *   'unavailable' or 'off' as it was at `at`, and `now`, the answer with the status of today when it is another one or 'unknown'. live: false when the
 *   status now could not be read; then status is null and blocked the stored one. group.blockedCount counts the listed members (`more`: not all).
 *   notCompared.unread: { count, more } as readUnread gives it, or null. comparable: false for a seller without any detail to compare.
 *   A stored `blocked` also means "blocked before".
 */
export async function linkedSellersView(seller, { blockStatusOf }) {
  const stored = seller?.linkAssessment ?? null;
  if (stored === null) return null;
  try { return await viewOf(read(stored), blockStatusOf); } catch { return { state: 'unreadable' }; }
}
