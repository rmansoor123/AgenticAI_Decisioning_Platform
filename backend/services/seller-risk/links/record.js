// backend/services/seller-risk/links/record.js — saves the fingerprints of a seller and stores the link assessment (plan S2 Task 4), after
// onboarding and after a change of details. Best effort beside the process: it never rejects and nobody waits for it.
//
// Two sign-ups at the same moment: each one saves its fingerprints before it looks for others, so the later of the two saves is followed
// by a look that finds the earlier one. At least one of the two knows the link.
//
// A sign-up saves them when it starts, too: until the run of the agent ends, others would find neither the seller nor a reason why not.
//
// Before a change the old details are saved too, with an earlier time, so that they are known but not current: a seller who was never read
// could otherwise lose the telling one by changing it.
import { onPostgres, withLimit, LIMIT_MS } from '../assess.js';
import { resolvePaymentsHashKey } from '../../payments/hash-key.js';
import { assessLinks, codeOf, unanswered } from './assess.js';
import { fingerprintsOf } from './fingerprint.js';
import { unreadableKinds } from './kinds.js';
import { createLinkStore } from './store.js';

/** Sets this one field, so it cannot bring back an older status, and only when no newer run has stored its answer. `updated_at` stays.
 *  ISO times of one length compare as text; "C" keeps the language of the database out of it. */
const STATEMENT = `UPDATE sellers SET data = jsonb_set(data, '{linkAssessment}', ?::jsonb, true)
  WHERE seller_id = ? AND COALESCE(data->'linkAssessment'->>'at', '') COLLATE "C" < ?`;
/** Shares of the limit: the group ends first, so that the direct answer is kept; then all of the assessment; the rest is for storing it,
 *  also when it is "unavailable". */
const GROUP_SHARE = 0.65;
const ASSESS_SHARE = 0.8;

export const storeAssessment = (db, sellerId, assessment) => db.run(STATEMENT, [JSON.stringify(assessment), sellerId, assessment.at]);

let last = 0;
/** The time now, later than that of every earlier run of this process: of two changes in one millisecond the second is the newer one. */
function nextAt(now) {
  const time = Math.max(now(), last + 1);
  const at = new Date(time).toISOString(); // an invalid clock throws here and spoils no later run
  last = time;
  return at;
}

/** Whether a change of the row alters what is compared. Without a key that cannot be told, so it counts as altered. */
function isAltered(before, after, key) {
  const [a, b] = [before, after].map(s => fingerprintsOf(s, { key }));
  return b === null || JSON.stringify([a, unreadableKinds(before)]) !== JSON.stringify([b, unreadableKinds(after)]);
}

/** `db` that refuses every further statement once `isOver()`: a run that was given up does not go on in the background. */
export function guarded(db, isOver) {
  const pass = (method) => async (...args) => { if (isOver()) throw Object.assign(new Error('timeout'), { code: 'timeout' }); return db[method](...args); };
  return { raw: pass('raw'), run: pass('run'), getById: pass('getById') };
}

/** The details of the row, and before them those of the row that it replaced. `prints` null: no key, nothing to save. */
async function save({ store, sellerId, seller, prints, at, key, before, beforeAt }) {
  if (prints === null) return;
  const simulated = seller.simulated === true;
  const old = before ? fingerprintsOf(before, { key }) : [];
  if (old.length > 0 && JSON.stringify(old) !== JSON.stringify(prints)) await store.saveFingerprints(sellerId, old, { simulated, at: beforeAt });
  await store.saveFingerprints(sellerId, prints, { simulated, at });
}

/**
 * Right after the row of a sign-up was written; before: the row it replaced, if there was one. The run at the end saves again, with a later
 * time, so it does not matter when this one arrives or whether it fails. Never rejects, nobody waits for it.
 */
export async function saveAtSignUp({ db, sellerId, before, now = Date.now, env = process.env, isPostgres = onPostgres, limitMs = LIMIT_MS } = {}) {
  let over = false;
  try {
    const beforeAt = before ? nextAt(now) : null;
    const at = nextAt(now);
    await new Promise(resolve => { setImmediate(resolve); });
    const key = resolvePaymentsHashKey(env).secret;
    if (!key || !isPostgres()) return; // the run at the end says so
    const own = guarded(db, () => over);
    await withLimit(async () => {
      const seller = (await own.getById('sellers', 'seller_id', sellerId))?.data;
      if (seller) await save({ store: createLinkStore({ db: own, isPostgres }), sellerId, seller, prints: fingerprintsOf(seller, { key }), at, key, before, beforeAt });
    }, limitMs);
  } catch (error) {
    over = true;
    console.warn('[LinkAssessment] not saved at sign-up:', codeOf(error));
  }
}

async function saveAndAssess({ db, sellerId, at, key, offReason, isPostgres, groupUntil, seen, before, beforeAt }) {
  // read here and not taken from the request: the newest details, and the mark `simulated` that only the platform sets
  const seller = (await db.getById('sellers', 'seller_id', sellerId))?.data;
  if (!seller) return unanswered('unavailable', 'seller_missing', { at });
  seen.seller = seller;
  const prints = fingerprintsOf(seller, { key });
  const store = createLinkStore({ db, isPostgres });
  await save({ store, sellerId, seller, prints, at, key, before, beforeAt });
  return assessLinks({ sellerId, seller, prints, at, store, groupUntil, offReason });
}

/**
 * @param {object} run db: db_ops; before, after: the row before and after a change of the seller; without `after` (onboarding) it
 *   always runs, and `before` is the row that was replaced, if there was one
 * @returns {{ assessed: Promise<object|null>, stored: Promise<void> }} neither rejects. assessed: the assessment as soon as it is made, before
 *   it is stored; null when nothing compared was changed
 */
export function recordLinkAssessment({ db, sellerId, before, after, now = Date.now, env = process.env, isPostgres = onPostgres, limitMs = LIMIT_MS } = {}) {
  let at = null;
  const assessed = (async () => {
    const seen = {};
    let over = false;
    try {
      await new Promise(resolve => { setImmediate(resolve); });
      const resolved = resolvePaymentsHashKey(env);
      if (before && after && !isAltered(before, after, resolved.secret)) return null;
      const beforeAt = before ? nextAt(now) : null;
      at = nextAt(now);
      if (!isPostgres()) return unanswered('unavailable', 'not_postgres', { at });
      const groupUntil = performance.now() + limitMs * GROUP_SHARE;
      return await withLimit(() => saveAndAssess({
        db: guarded(db, () => over), sellerId, at, key: resolved.secret, offReason: resolved.reason, isPostgres, groupUntil, seen, before, beforeAt,
      }), limitMs * ASSESS_SHARE);
    } catch (error) {
      over = true;
      return unanswered('unavailable', codeOf(error), { at, seller: seen.seller });
    }
  })();
  const stored = assessed.then(async (assessment) => {
    if (assessment === null) return;
    if (assessment.status === 'unavailable') console.warn('[LinkAssessment] unavailable:', assessment.reason);
    if (assessment.at === null || assessment.reason === 'not_postgres') return;
    await withLimit(() => storeAssessment(db, sellerId, assessment), limitMs * (1 - ASSESS_SHARE));
  }).catch(error => { console.warn('[LinkAssessment] not recorded:', codeOf(error)); });
  return { assessed, stored };
}
