// backend/services/seller-risk/links/groups.js — the sellers around one seller, over strong links only (plan S2 Task 3). Pure but for the
// `neighbours` function it is given. Whole steps are taken one after the other, so the order of the answers does not matter.
import { byText, harmlessReasonsOf, isKind, isText, orderedKinds, strengthOf } from './rules.js';

export const MAX_STEPS = 3;
/** The seller itself included. */
export const MAX_SELLERS = 200;

const STRENGTHS = ['strong', 'possible'];
const unavailable = () => ({ status: 'unavailable', members: [], steps: 0, tooLarge: false, nearestBlocked: null, missing: 0, partial: false });

function isLink(row, asked) {
  return asked.has(row?.from) && isText(row.sellerId) && STRENGTHS.includes(row.strength) && typeof row.blocked === 'boolean' && typeof row.simulated === 'boolean' && typeof row.current === 'boolean'
    && Array.isArray(row.kinds) && row.kinds.length > 0 && Array.from(row.kinds).every(isKind)
    // a strong link must be strong by its kinds: it is the only one that is followed
    && (row.strength !== 'strong' || strengthOf(row.kinds) === 'strong');
}

const CUT_OFF = Symbol('cut_off');
/** The answer of neighbours(ids), CUT_OFF when it was too long, null when it failed or cannot be read. */
async function answerFor(ids, neighbours) {
  try {
    const answer = await neighbours([...ids]);
    const asked = new Set(ids);
    const whole = Array.isArray(answer?.links) && Array.from(answer.links).every(r => isLink(r, asked))
      && Number.isSafeInteger(answer.missing) && answer.missing >= 0 && typeof answer.partial === 'boolean';
    return whole ? answer : null;
  } catch (error) { return error?.code === 'cut_off' ? CUT_OFF : null; }
}

/** The new sellers of one step. Of several ways to a seller the one from the smallest id is told. */
function stepOf(rows, step, visited, simulated) {
  const found = new Map();
  for (const { from, sellerId, strength, kinds, blocked, current, simulated: world } of rows) {
    if (strength !== 'strong' || world !== simulated || visited.has(sellerId)) continue;
    const held = found.get(sellerId);
    let via = { from, kinds, current };
    if (held && from === held.from) via = { from, kinds: orderedKinds([...held.kinds, ...kinds]), current: held.current || current };
    else if (held && byText(held.from, from) < 0) via = held;
    found.set(sellerId, { ...via, blocked: blocked || Boolean(held?.blocked) });
  }
  return [...found].sort(([a], [b]) => byText(a, b))
    .map(([sellerId, { from, kinds, blocked, current }]) => ({ sellerId, step, blocked, via: { sellerId: from, kinds: orderedKinds(kinds), reasons: harmlessReasonsOf(kinds), current } }));
}

/**
 * @param {object} input simulated: whether the seller is a simulated one (must be stated); neighbours(ids): { links, missing, partial } of
 *   these sellers; each link as linksOf makes it plus `from`, the seller of `ids` it starts at. Possible links and the other world are passed over.
 * @returns {Promise<{ status: 'done'|'unavailable', members: { sellerId, step, blocked, via: { sellerId, kinds, reasons, current } }[], steps: number,
 *   tooLarge: boolean, nearestBlocked: number|null, missing: number, partial: boolean }>} members without the seller itself; steps: the furthest step with a member, and at
 *   MAX_STEPS the group may go on; tooLarge: members holds only the whole steps before the limit was passed; nearestBlocked: the step
 *   of the nearest blocked seller, also in the step that was too large; missing: at least so many sellers with these details exist no more; partial:
 *   somebody has more details than were read, or a later step failed, so links may be missing. What was found before stays: junk sellers further
 *   out must not take it away. 'unavailable' only when the first step failed. Never rejects.
 */
export async function groupOf(input) {
  const { sellerId, simulated, neighbours } = input ?? {};
  if (!isText(sellerId) || typeof simulated !== 'boolean' || typeof neighbours !== 'function') return unavailable();
  const visited = new Set([sellerId]);
  const members = [];
  let ids = [sellerId], steps = 0, tooLarge = false, nearestBlocked = null, missing = 0, partial = false;
  while (ids.length > 0 && steps < MAX_STEPS) {
    const answer = await answerFor(ids, neighbours);
    if (answer === null && steps === 0) return unavailable();
    if (answer === null || answer === CUT_OFF) { partial = true; break; }
    // two steps may have met the same missing seller
    missing = Math.max(missing, answer.missing);
    partial ||= answer.partial;
    const next = stepOf(answer.links, steps + 1, visited, simulated);
    if (next.some(m => m.blocked)) nearestBlocked ??= steps + 1;
    tooLarge = visited.size + next.length > MAX_SELLERS;
    if (tooLarge || next.length === 0) break;
    steps++;
    members.push(...next);
    ids = next.map(m => m.sellerId);
    ids.forEach(id => visited.add(id));
  }
  return { status: 'done', members, steps, tooLarge, nearestBlocked, missing, partial };
}
