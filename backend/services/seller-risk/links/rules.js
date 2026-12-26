// backend/services/seller-risk/links/rules.js — when two sellers are linked (plan S2 Task 3). Pure. A link is a possible reason to look,
// no proof, so each one carries its harmless reasons. Input that cannot be read is refused with a code, because an empty list would
// read as "no links"; the message names the field, never its value.
import { KINDS } from './kinds.js';

/** A value that more sellers have than this proves nothing (an office, a provider, a market place). */
export const CROWD_LIMIT = 10;
export const WEAK_CROWD_LIMIT = 5;

/** The usual innocent explanation for each shared kind. */
export const HARMLESS_REASONS = Object.freeze({
  taxId: 'same_owner', bankAccount: 'joint_account_or_same_owner', document: 'same_owner', register: 'same_owner',
  email: 'family_accountant_or_agency', phone: 'family_accountant_or_agency',
  address: 'shared_building', website: 'shared_provider_or_place', ip: 'shared_provider_or_place', businessName: 'common_name',
});
/** The note on a crowd value of a strong kind that a blocked seller has too: junk sign-ups with its details must not hide it. */
export const CROWD_WITH_BLOCKED = 'crowd_with_blocked';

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

/** Each reason once, in the order of the kinds. */
export const harmlessReasonsOf = (kinds) => [...new Set(orderedKinds(kinds).map(k => HARMLESS_REASONS[k]))];
export const isStrongKind = (kind) => KINDS[kind] === 'strong';

export const isCrowd = (kind, count) => count > (KINDS[kind] === 'weak' ? WEAK_CROWD_LIMIT : CROWD_LIMIT);

const listOf = (value, field) => (Array.isArray(value) ? Array.from(value) : refuse(field));
const keyOf = ({ kind, fingerprint }) => `${kind}:${fingerprint}`;
const isPrint = (p) => isKind(p?.kind) && isText(p.fingerprint) && [undefined, true, false].includes(p.current);
/** The values of a seller as Map key -> { kind, current }, added to `prints`, the values of the same seller known already. */
function printsOf(list, field, prints = new Map()) {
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

const isCounted = (c) => isKind(c?.kind) && isText(c.fingerprint) && Number.isSafeInteger(c.count) && c.count >= 0
  && (typeof c.blocked === 'boolean' || (c.blocked === undefined && !isStrongKind(c.kind)));

/**
 * @param {object} input
 *   own: [{ kind, fingerprint, current? }] of the seller, current: false for a detail that was changed since; simulated: whether the seller is a simulated one (must be stated);
 *   others: [{ sellerId, simulated, blocked, fingerprints: [{ kind, fingerprint, current? }] }], several entries for one seller are put together;
 *     blocked: status BLOCKED or the mark blockedBefore (wasBlocked in seller-onboarding/decision-to-store.js);
 *   counts: [{ kind, fingerprint, count, blocked }] for every own value: how many sellers of the same world have it, this one included;
 *     blocked: whether another one of them is blocked, must be stated for strong kinds.
 * @returns {{ links: { sellerId, strength: 'strong'|'possible', kinds, reasons, blocked, simulated, current }[], crowds: { kind, count, reason: 'crowd_with_blocked'|null }[] }}
 *   strong links first, then by id. current: false when the link would be weaker or none without details that one of the two has
 *   changed since; it counts all the same. Throws `links_input_invalid`.
 */
export function linksOf(input) {
  const { sellerId, simulated, own, others, counts } = input ?? {};
  if (!isText(sellerId)) refuse('sellerId');
  if (typeof simulated !== 'boolean') refuse('simulated');
  const mine = printsOf(own, 'own');
  const sellers = othersOf(others, sellerId, simulated);
  const counted = new Map(listOf(counts, 'counts').map(c => (isCounted(c) ? [keyOf(c), c] : refuse('counts'))));

  const crowds = [];
  const telling = new Map();
  for (const [key, { kind, current }] of mine) {
    if (!counted.has(key)) refuse('counts');
    // the count and the list are read one after the other, so the list may already know more sellers
    const holders = [...sellers.values()].filter(s => s.prints.has(key));
    const stated = counted.get(key);
    const count = Math.max(stated.count, 1 + holders.length);
    const infamous = isStrongKind(kind) && (stated.blocked || holders.some(s => s.blocked));
    if (isCrowd(kind, count)) crowds.push({ kind, count, reason: infamous ? CROWD_WITH_BLOCKED : null });
    else telling.set(key, { kind, current });
  }

  const links = [];
  for (const [id, { blocked, prints }] of sellers) {
    const shared = [...telling].filter(([key]) => prints.has(key));
    const kinds = orderedKinds(shared.map(([, { kind }]) => kind));
    const strength = strengthOf(kinds);
    if (!strength) continue;
    const today = shared.filter(([key, { current }]) => current && prints.get(key).current).map(([, { kind }]) => kind);
    links.push({ sellerId: id, strength, kinds, reasons: harmlessReasonsOf(kinds), blocked, simulated, current: strengthOf(today) === strength });
  }
  const kindOrder = Object.keys(KINDS);
  return {
    links: links.sort((a, b) => (a.strength === b.strength ? byText(a.sellerId, b.sellerId) : a.strength === 'strong' ? -1 : 1)),
    crowds: crowds.sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || b.count - a.count || Number(a.reason === null) - Number(b.reason === null)),
  };
}

/**
 * Whether the seller is linked to a blocked one: 'linked_to_blocked' over one strong link with a shared strong kind. Else 'near_blocked',
 * a note only: over e-mail and phone (relatives, accountants, agencies), a possible link, two strong steps, or a strong crowd value that a
 * blocked seller has too. Else null, or 'unavailable' when the own details, the direct links or the crowds could not be read whole.
 * A wider circle that was not read whole never makes it 'unavailable', because every junk seller who copies a detail could then spoil
 * the answer: tell groupPartialOf(group) beside it. What was found always counts.
 * @param {{ links: object[], crowds: object[], group: object, partial: boolean }} input the results of linksOf and groupOf; partial: of ownOf
 */
export function blockedLinkOf({ links, crowds, group, partial }) {
  const known = group?.status === 'done';
  const first = known ? group.members.filter(m => m.step === 1 && m.blocked).map(m => m.via) : [];
  const direct = Array.isArray(links) ? links.filter(l => l.blocked) : [];
  if ([...direct, ...first].some(l => l.kinds.some(isStrongKind))) return 'linked_to_blocked';
  const near = direct.length > 0 || (known && [1, 2].includes(group.nearestBlocked)) || crowds?.some(c => c.reason === CROWD_WITH_BLOCKED);
  if (near) return 'near_blocked';
  return Array.isArray(links) && Array.isArray(crowds) && partial === false ? null : 'unavailable';
}

/** Whether the wider circle was not read completely: "nothing found there" must not be said then. */
export const groupPartialOf = (group) => !(group?.status === 'done' && group.partial === false && group.tooLarge === false);
