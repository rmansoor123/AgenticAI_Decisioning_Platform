// backend/services/seller-risk/detection/record.js — stores the review priority of a seller beside the two assessments it is made from (plan S3 Task 3). It
// decides nothing: no status, score or decision depends on it.
//
// One statement sets this one field, and only while the row still holds the assessments and the priority that were read. So parallel writers do not lose
// each other's fields, an older computation never replaces a newer one, and whoever comes too late reads again. `updated_at` stays: the seller did not change.
import { isDeepStrictEqual } from 'node:util';
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { onPostgres, withLimit, LIMIT_MS } from '../assess.js';
import { codeOf } from '../links/assess.js';
import { guarded } from '../links/record.js';
import { pointsNow } from './points.js';
import { VERSION } from './priority.js';
import { hasTimes, reviewOf } from './review.js';

const STATEMENT = `UPDATE sellers SET data = jsonb_set(data, '{reviewPriority}', ?::jsonb, true)
  WHERE seller_id = ? AND data->'honestAssessment' = ?::jsonb
    AND COALESCE(data->'linkAssessment', 'null'::jsonb) = ?::jsonb AND COALESCE(data->'reviewPriority', 'null'::jsonb) = ?::jsonb`;
const TRIES = 5;

const fault = (code) => Object.assign(new Error(code), { code });
const json = (v) => JSON.stringify(v ?? null);

/**
 * Makes the priority from the assessments as they are stored now, and stores it when it is another one. May be called at any time and twice at once.
 * @param {object} run db: db_ops; points: gives the points or throws
 * @returns {Promise<'recorded'|'unchanged'|'no_assessment'|'seller_missing'>} rejects with a code when nothing could be stored
 */
export async function renewReviewPriority({ db, sellerId, now = Date.now, isPostgres = onPostgres, points = pointsNow }) {
  if (!isPostgres()) throw fault('not_postgres');
  const used = points();
  for (let turn = 0; turn < TRIES; turn++) {
    const seller = (await db.getById('sellers', 'seller_id', sellerId))?.data;
    if (!seller) return 'seller_missing';
    const made = reviewOf(seller, used);
    if (made === null) return 'no_assessment';
    if (!hasTimes(made.madeFrom)) throw fault('time_unreadable');
    const { at, ...held } = seller.reviewPriority ?? {};
    // made by other rules, perhaps newer ones
    if (typeof held.version === 'string' && held.version !== VERSION) throw fault('other_version');
    if (isIsoTs(at) && isDeepStrictEqual(held, made)) return 'unchanged';
    const said = await db.run(STATEMENT, [json({ ...made, at: new Date(now()).toISOString() }), sellerId, json(seller.honestAssessment), json(seller.linkAssessment), json(seller.reviewPriority)]);
    if (said?.changes === 1) return 'recorded';
  }
  throw fault('assessment_changed');
}

/**
 * The same beside a process: never rejects, and nobody waits for it. A failure logs a code and leaves everything as it was.
 * @param {object} run after: what has to end first, well or badly: the storing of the two assessments
 */
export async function recordReviewPriority({ db, sellerId, after = [], limitMs = LIMIT_MS, ...run } = {}) {
  let over = false;
  try {
    await Promise.allSettled(after);
    await new Promise(resolve => { setImmediate(resolve); });
    await withLimit(() => renewReviewPriority({ ...run, db: guarded(db, () => over), sellerId }), limitMs);
  } catch (error) {
    over = true;
    console.warn('[ReviewPriority] not recorded:', codeOf(error));
  }
}
