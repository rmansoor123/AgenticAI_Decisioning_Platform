// backend/services/seller-risk/links/rules.js — when two sellers are linked (plan S2 Task 3). Pure. A link is a possible reason to look,
// no proof, so each one carries its harmless reason. Input that cannot be read is refused with a code, because an empty list would
// read as "no links"; the message names the field, never its value.
import { KINDS } from './kinds.js';

/** A value that more sellers have than this proves nothing (an office, a provider, a market place). */
export const CROWD_LIMIT = 10;
export const WEAK_CROWD_LIMIT = 5;

/** The usual innocent explanation, by the strongest shared kind. */
export const HARMLESS_REASONS = Object.freeze({ strong: 'same_owner_two_shops', medium: 'family_or_adviser', weak: 'shared_place_or_provider' });

const refuse = (field) => { throw Object.assign(new Error(`links_input_invalid: ${field}`), { code: 'links_input_invalid' }); };
export const isText = (v) => typeof v === 'string' && v.trim() !== '';
export const isKind = (v) => typeof v === 'string' && Object.hasOwn(KINDS, v);
/** Compares by code units: the same on every machine. */
export const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Each kind once, in the order of KINDS. */
export const orderedKinds = (kinds) => Object.keys(KINDS).filter(k => kinds.includes(k));
const countOf = (kinds, strength) => orderedKinds(kinds).filter(k => KINDS[k] === strength).length;

/** 'strong', 'possible' or null for the kinds that two sellers share, without crowd values. Two values of one kind are one kind. */
export function strengthOf(kinds) {
  const medium = countOf(kinds, 'medium');
  if (countOf(kinds, 'strong') >= 1 || medium >= 2) return 'strong';
  return medium === 1 || countOf(kinds, 'weak') >= 2 ? 'possible' : null;
}

export const harmlessReasonOf = (kinds) => HARMLESS_REASONS[['strong', 'medium', 'weak'].find(s => countOf(kinds, s) > 0)];

export const isCrowd = (kind, count) => count > (KINDS[kind] === 'weak' ? WEAK_CROWD_LIMIT : CROWD_LIMIT);

const listOf = (value, field) => (Array.isArray(value) ? Array.from(value) : refuse(field));
const keyOf = ({ kind, fingerprint }) => `${kind}:${fingerprint}`;
const isPrint = (p) => isKind(p?.kind) && isText(p.fingerprint) && [undefined, true, false].includes(p.current);
/** The values of a seller as Map key -> { kind, current }; `held` are values of the same seller known already. */
function printsOf(list, field, held = new Map()) {
  const prints = new Map(held);
  for (const p of listOf(list, field)) {
    if (!isPrint(p)) refuse(field);
    prints.set(keyOf(p), { kind: p.kind, current: p.current !== false || prints.get(keyOf(p))?.current === true });
  }
  return prints;
}

/** The other sellers of the same world, one entry per seller; the seller itself is left out. */
function othersOf(list, sellerId, simulated) {
  const found = new Map();
  for (const o of listOf(list, 'others')) {
    if (!isText(o?.sellerId)) refuse('others.sellerId');
    if (typeof o.simulated !== 'boolean') refuse('others.simulated');
    if (typeof o.blocked !== 'boolean') refuse('others.blocked');
    const held = found.get(o.sellerId);
    const prints = printsOf(o.fingerprints, 'others.fingerprints', held?.prints);
    if (o.sellerId === sellerId || o.simulated !== simulated) continue;
    found.set(o.sellerId, { blocked: o.blocked || Boolean(held?.blocked), prints });
  }
  return found;
}

/**
 * @param {object} input
 *   own: [{ kind, fingerprint, current? }] of the seller, current: false for a detail that was changed since; simulated: whether the seller is a simulated one (must be stated);
 *   others: [{ sellerId, simulated, blocked, fingerprints: [{ kind, fingerprint, current? }] }], several entries for one seller are put together;
 *     blocked: status BLOCKED or the mark blockedBefore (wasBlocked in seller-onboarding/decision-to-store.js);
 *   counts: [{ kind, fingerprint, count }] for every own value: how many sellers of the same world have it, this one included.
 * @returns {{ links: { sellerId, strength: 'strong'|'possible', kinds, reason, blocked, simulated, current }[], crowds: { kind, count }[] }}
 *   strong links first, then by id. current: false when the link would be weaker or none without details that one of the two has
 *   changed since; it counts all the same. Throws `links_input_invalid`.
 */
export function linksOf(input) {
  const { sellerId, simulated, own, others, counts } = input ?? {};
  if (!isText(sellerId)) refuse('sellerId');
  if (typeof simulated !== 'boolean') refuse('simulated');
  const mine = printsOf(own, 'own');
  const sellers = othersOf(others, sellerId, simulated);
  const counted = new Map(listOf(counts, 'counts').map(c => (isKind(c?.kind) && isText(c.fingerprint) && Number.isSafeInteger(c.count) && c.count >= 0 ? [keyOf(c), c.count] : refuse('counts'))));

  const crowds = [];
  const telling = new Map();
  for (const [key, { kind, current }] of mine) {
    if (!counted.has(key)) refuse('counts');
    // the count and the list are read one after the other, so the list may already know more sellers
    const count = Math.max(counted.get(key), 1 + [...sellers.values()].filter(s => s.prints.has(key)).length);
    if (isCrowd(kind, count)) crowds.push({ kind, count });
    else telling.set(key, { kind, current });
  }

  const links = [];
  for (const [id, { blocked, prints }] of sellers) {
    const shared = [...telling].filter(([key]) => prints.has(key));
    const kinds = orderedKinds(shared.map(([, { kind }]) => kind));
    const strength = strengthOf(kinds);
    if (!strength) continue;
    const today = shared.filter(([key, { current }]) => current && prints.get(key).current).map(([, { kind }]) => kind);
    links.push({ sellerId: id, strength, kinds, reason: harmlessReasonOf(kinds), blocked, simulated, current: strengthOf(today) === strength });
  }
  const kindOrder = Object.keys(KINDS);
  return {
    links: links.sort((a, b) => (a.strength === b.strength ? byText(a.sellerId, b.sellerId) : a.strength === 'strong' ? -1 : 1)),
    crowds: crowds.sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || b.count - a.count),
  };
}

/**
 * Whether the seller is linked to a blocked one: over one strong link 'linked_to_blocked'; over a possible link or two strong steps
 * 'near_blocked', a note only; else null. 'unavailable' when nothing was found but the group could not be read.
 * @param {{ links: object[], group: object }} input the results of linksOf and groupOf
 */
export function blockedLinkOf({ links, group }) {
  const nearest = group?.status === 'done' ? group.nearestBlocked : null;
  if (nearest === 1 || links.some(l => l.blocked && l.strength === 'strong')) return 'linked_to_blocked';
  if (nearest === 2 || links.some(l => l.blocked)) return 'near_blocked';
  return group?.status === 'done' ? null : 'unavailable';
}
