// backend/services/seller-risk/record.js — stores the honest assessment beside the present decision (plan S1 Task 3). Best effort: it
// never rejects and nobody waits for it. One statement sets this one field, and only while the row still carries the decision of this
// run. So it cannot bring back an older status, also when it finishes after the limit. `updated_at` stays: the seller did not change.
//
// renewHonestAssessment makes it again after the answer of an outside check (seller verification Task 3). It does reject, so that the
// answer is told again later.
import { isDeepStrictEqual } from 'node:util';
import { isIsoTs } from '../../agents/core/account-security/fields.js';
import { assessSeller, onPostgres, withLimit, LIMIT_MS } from './assess.js';
import { checkResult } from './checks/result.js';
import { honestDecision, honestDecisionV2, linkAnswerOf, LINKS_BEFORE } from './decision.js';
import { recordReviewPriority } from './detection/record.js';
import { coded } from './verification/http.js';
import { assessedWith } from './verification/outside.js';

const STATEMENT = `UPDATE sellers SET data = jsonb_set(data, '{honestAssessment}', ?::jsonb, true)
  WHERE seller_id = ? AND data->'onboardingRiskAssessment'->>'evaluatedAt' = ?`;

/**
 * @param {object} run db: db_ops; evaluatedAt: that of the onboardingRiskAssessment this run stored; the row of a newer run carries
 *   another one. The rest goes to assessSeller.
 */
export async function recordHonestAssessment({ db, sellerId, evaluatedAt, isPostgres = onPostgres, limitMs = LIMIT_MS, ...run } = {}) {
  try {
    await new Promise(resolve => { setImmediate(resolve); });
    if (!evaluatedAt) return;
    if (!isPostgres()) {
      console.warn('[HonestAssessment] not recorded: the database is not Postgres');
      return;
    }
    const honestAssessment = await assessSeller({ ...run, limitMs });
    await withLimit(() => db.run(STATEMENT, [JSON.stringify(honestAssessment), sellerId, evaluatedAt]), limitMs);
  } catch (error) {
    // a database message can carry values of the seller: only the code or the kind is logged
    console.warn('[HonestAssessment] not recorded:', error?.code ?? error?.name ?? 'error');
  }
}

/** Only while the row still has the assessment that was read: of two renewals at once the later one reads again. */
const RENEW = `UPDATE sellers SET data = jsonb_set(data, '{honestAssessment}', ?::jsonb, true)
  WHERE seller_id = ? AND data->'honestAssessment' = ?::jsonb`;
const RENEW_TRIES = 5;
/** The review priority after a renewal gets this long, far less than the service gives the whole renewal: a slow one must not make it fail. */
export const PRIORITY_LIMIT_MS = 2_000;
/** So long after the decision of a run its honest assessment can still be on its way to the row. */
const ON_ITS_WAY_MS = 60_000;

/** The links as the row has them now. While they could not be read or the comparison is off, the answer stored with the decision stays, with
 *  its own time, so that a known link is not lost; undefined for a decision without links. */
function linksNow(seller, stored) {
  const current = linkAnswerOf(seller.linkAssessment);
  if (!['unavailable', 'off'].includes(current.blocked)) return current;
  return stored.links === undefined ? undefined : { ...LINKS_BEFORE, ...stored.links };
}

function madeAgain(seller, stored, answers, key) {
  const { isCompany } = stored.claims;
  if (typeof isCompany !== 'boolean') throw coded('assessment_unreadable');
  const { checks, verification, verificationSetAside } = assessedWith(seller, (stored.verification?.checksBefore ?? stored.checks).map(c => checkResult(c)), answers, key);
  const now = linksNow(seller, stored);
  const { version, action, reasons, missing, contradicted, notes, simulated, links } = now === undefined ? honestDecision({ checks, isCompany }) : honestDecisionV2({ checks, isCompany, links: now });
  // as the database gives it back
  return JSON.parse(JSON.stringify({ version, at: stored.at, action, reasons, missing, contradicted, notes, simulated, claims: stored.claims, checks, duplicates: stored.duplicates, links, verification, verificationSetAside }));
}

/** Whether the new assessment has an answer, or a word about one that was set aside, that the stored one lacks. */
function hasMore(next, held) {
  const isNew = (list, known) => (list ?? []).some(item => !(known ?? []).some(k => isDeepStrictEqual(k, item)));
  return isNew(next.verification?.results, held.verification?.results) || isNew(next.verificationSetAside, held.verificationSetAside);
}

/**
 * Makes the stored honest decision again, with the results of the outside checks and the links as they are now. `at` stays: it is the time
 * of the other checks. Beside this field only the review priority is made again, which
 * is waited for, because the command ends its process afterwards; when that fails the renewal stands. May be called twice, also at the same moment.
 * @param {object} run db: db_ops of the factory; answersFor: of the verification service, rejects when it could not read them; onlyMissing: writes only when
 *   the stored assessment lacks an answer; isLook: writes nothing and says 'lacking' instead of 'renewed'; key: `secret` of resolvePaymentsHashKey
 * @returns {Promise<'renewed'|'lacking'|'unchanged'|'no_assessment'|'seller_missing'>} rejects with a code when it has to be tried again
 */
export async function renewHonestAssessment({ db, sellerId, answersFor, key, onlyMissing = false, isLook = false, now = Date.now, isPostgres = onPostgres, priorityLimitMs = PRIORITY_LIMIT_MS }) {
  if (!isPostgres()) throw coded('not_postgres');
  for (let turn = 0; turn < RENEW_TRIES; turn++) {
    const seller = (await db.getById('sellers', 'seller_id', sellerId))?.data;
    if (!seller) return 'seller_missing';
    const stored = seller.honestAssessment ?? null;
    if (stored === null) {
      const age = now() - Date.parse(seller.onboardingRiskAssessment?.evaluatedAt);
      if (age >= 0 && age < ON_ITS_WAY_MS) throw coded('assessment_running');
      return 'no_assessment';
    }
    const next = madeAgain(seller, stored, await answersFor({ ...seller, sellerId }), key);
    const { renewedAt, ...held } = stored;
    if (onlyMissing ? !hasMore(next, held) : isIsoTs(renewedAt) && isDeepStrictEqual(next, held)) return 'unchanged';
    if (isLook) return 'lacking';
    const said = await db.run(RENEW, [JSON.stringify({ ...next, renewedAt: new Date(now()).toISOString() }), sellerId, JSON.stringify(stored)]);
    if (said?.changes === 1) {
      await recordReviewPriority({ db, sellerId, now, isPostgres, limitMs: priorityLimitMs });
      return 'renewed';
    }
  }
  throw coded('assessment_changed');
}
