// backend/services/trust-safety/appeals/appeal-service.js
/**
 * Seller appeals (spec §8; plan e rulings 9-14). Filing: the seller must own the enforced target; one OPEN appeal per target
 * (re-filing after a decision is allowed); at most maxPerSellerPerDay per seller; text 10-2000 chars stored PII-redacted. Decision: the reviewer (from the
 * per-reviewer token) must be active and NOT among the target's earlier reviewers, recomputed now; the outcome becomes a
 * label (source 'appeal'; the original label is kept). Applying the outcome to a live hold happens only for a held message,
 * only on request, through the existing safety:label:recorded path (MessagingService.onLabel). Nothing here changes a
 * policy or containment mode, and AutoDemoter ignores appeal labels.
 */
import { isUncalibrated } from '../../../agents/core/safety/verdict-facts.js';
import { randomBytes } from 'crypto';
import { redactPII } from '../../../agents/core/safety/layers/rules-layer.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { normalizeReviewer } from '../../../agents/core/safety/governance/reviewer-store.js';
import { APPEAL_LABEL_SOURCE } from '../../../agents/core/safety/label-store.js';
import { ACCOUNT_SECURITY_CASE_TYPE } from '../../ato/constants.js';
import { RecoveryCaseStore } from '../../ato/recovery/case-store.js';
import { resolveTarget, TARGET_TYPES } from './appeal-targets.js';

export const APPEALS_TABLE = 'safety_appeals';
const PK = 'appeal_id';
export const APPEAL_ID_RE = /^APL-[0-9A-Za-z]{12}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OUTCOMES = { overturned: 'benign', upheld: 'violation' };
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const clean = (text, max) => redactPII(String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''), { contact: true }).trim().slice(0, max);
const envInt = (name, dflt) => { const n = Number(process.env[name]); return Number.isInteger(n) && n > 0 ? n : dflt; };

export class AppealError extends Error {
  constructor(code, status, message = code) { super(message); this.name = 'AppealError'; this.code = code; this.status = status; }
}

export const sellerView = (a) => ({ appealId: a.appealId, targetType: a.targetType, targetId: a.targetId, status: a.status, filedAt: a.filedAt, decidedAt: a.decidedAt ?? null, outcome: a.decision?.outcome ?? null });

const PRIOR_APPEALS_CAP = 200;
const PRIOR_LABELS_CAP = 500;
const PRIOR_CASES_CAP = 20;

export class AppealService {
  constructor({ getDb, labelStore, getVerdict, audit = null, eventBus = null, clock = () => Date.now(),
    idFn = () => `APL-${randomBytes(6).toString('hex').toUpperCase()}`, maxPerSellerPerDay = envInt('SAFETY_APPEALS_PER_SELLER_PER_DAY', 5) }) {
    Object.assign(this, { getDb, labelStore, getVerdict, audit, eventBus, clock, idFn, maxPerSellerPerDay });
    this._locks = new Map();
  }

  _now() { return new Date(this.clock()).toISOString(); }

  file(args) {
    const { targetType, targetId } = args || {};
    // Serialise filings per target (in-process): the one-OPEN-appeal check-then-insert is not atomic otherwise.
    return this._lock(targetType === 'ato_lock' ? `file:ato_lock:${args.sellerId}` : `file:${targetType}:${targetId}`, () => this._file(args));
  }

  async _file({ sellerId, targetType, targetId, text }) {
    if (!ID_RE.test(String(sellerId ?? '')) || !ID_RE.test(String(targetId ?? '')) || !TARGET_TYPES.includes(targetType)) {
      throw new AppealError('invalid_request', 400, `sellerId and targetId must be ids; targetType one of ${TARGET_TYPES.join(', ')}`);
    }
    const raw = typeof text === 'string' ? text.trim() : '';
    if (raw.length < 10 || raw.length > 2000) throw new AppealError('invalid_text', 400, 'text must be 10-2000 characters');
    const resolved = await resolveTarget(this.getDb, { targetType, targetId, sellerId });
    if (!resolved.ok) throw new AppealError(resolved.code, resolved.status);
    // ato_lock appeals are keyed per account: the lock case and the recovery case are one account's lock (one open appeal).
    const targetKey = targetType === 'ato_lock' ? `ato_lock:${sellerId}` : `${targetType}:${targetId}`;
    // One OPEN appeal per target at a time (controller ruling F4); re-filing is allowed once the previous one is decided.
    // Enforced here, not by a unique index; spam is bounded by the IP limit and maxPerSellerPerDay.
    const existing = (await this.getDb().query(APPEALS_TABLE, "data->>'targetKey' = ?", [targetKey], 50)).map(data).filter(a => a?.targetKey === targetKey && a.status === 'open');
    if (existing.length) throw new AppealError('already_appealed', 409, 'this content already has an open appeal');
    const since = new Date(this.clock() - 86_400_000).toISOString();
    const recent = (await this.getDb().query(APPEALS_TABLE, "data->>'sellerId' = ?", [sellerId], 200)).map(data).filter(a => a?.sellerId === sellerId && String(a.filedAt) >= since);
    if (recent.length >= this.maxPerSellerPerDay) throw new AppealError('appeal_limit', 429, `at most ${this.maxPerSellerPerDay} appeals per seller per day`);
    const verdict = resolved.target.verdictId ? await this.getVerdict(resolved.target.verdictId) : null;
    const prior = await this.priorReviewers({ verdictId: resolved.target.verdictId, targetId, targetKey, extraCaseIds: targetType === 'ato_lock' ? [resolved.target.caseId, targetId] : [] });
    const appeal = {
      appealId: this.idFn(), ...resolved.target, targetKey,
      policyId: resolved.target.policyId ?? verdict?.triggeredPolicyId ?? null,
      checkpoint: verdict?.checkpoint ?? resolved.target.checkpoint ?? null,
      text: clean(raw, 2000), priorReviewersAtFiling: prior.reviewers, caseId: prior.caseId,
      status: 'open', filedAt: this._now(), decision: null, decidedAt: null
    };
    await this.getDb().insert(APPEALS_TABLE, PK, appeal.appealId, appeal);
    return appeal;
  }

  async listForSeller(sellerId) {
    if (!ID_RE.test(String(sellerId ?? ''))) throw new AppealError('invalid_request', 400, 'sellerId is required');
    const rows = await this.getDb().query(APPEALS_TABLE, "data->>'sellerId' = ?", [sellerId], 200);
    return rows.map(data).filter(a => a?.sellerId === sellerId).sort((a, b) => String(b.filedAt).localeCompare(String(a.filedAt))).map(sellerView);
  }

  async list({ status = null, limit = 200 } = {}) {
    const rows = status
      ? await this.getDb().query(APPEALS_TABLE, "data->>'status' = ?", [status], 2000)
      : await this.getDb().getAll(APPEALS_TABLE, 2000, 0);
    return rows.map(data).filter(a => a && (!status || a.status === status))
      .sort((a, b) => String(b.filedAt).localeCompare(String(a.filedAt))).slice(0, Math.max(1, Math.min(limit, 500)));
  }

  async get(appealId) {
    if (!APPEAL_ID_RE.test(String(appealId))) return null;
    return data(await this.getDb().getById(APPEALS_TABLE, PK, appealId));
  }

  /** Every human who already reviewed this content: non-appeal label reviewers (verdict and case) + case resolution/lastReview. */
  async priorReviewers({ verdictId, targetId, targetKey = null, extraCaseIds = [] }) {
    const set = new Set();
    let capped = false;   // any lookup returned exactly its limit: the history may be truncated (decide fails closed)
    // Deciders of earlier appeals on the same target are prior reviewers too (re-filing, F4/M3).
    if (targetKey) {
      const rows = await this.getDb().query(APPEALS_TABLE, "data->>'targetKey' = ?", [targetKey], PRIOR_APPEALS_CAP);
      if (rows.length >= PRIOR_APPEALS_CAP) capped = true;
      for (const a of rows.map(data)) {
        if (a?.targetKey === targetKey && a.status === 'decided' && a.decision?.reviewerId) set.add(normalizeReviewer(a.decision.reviewerId));
      }
    }
    const labels = verdictId ? await this.labelStore.list({ verdictId, limit: PRIOR_LABELS_CAP }) : [];
    if (labels.length >= PRIOR_LABELS_CAP) capped = true;
    const caseRows = await this.getDb().query('cases', "data->>'entityId' = ?", [targetId], PRIOR_CASES_CAP);
    if (caseRows.length >= PRIOR_CASES_CAP) capped = true;
    const cases = caseRows.map(data).filter(c => c?.type === 'trust_safety' && c.entityId === targetId);
    for (const c of cases) {
      const caseLabels = await this.labelStore.list({ caseId: c.caseId, limit: PRIOR_LABELS_CAP });
      if (caseLabels.length >= PRIOR_LABELS_CAP) capped = true;
      labels.push(...caseLabels);
      for (const r of [c.resolution?.reviewer, c.lastReview?.reviewer, ...(Array.isArray(c.reviewers) ? c.reviewers : [])]) if (r) set.add(normalizeReviewer(r));
    }
    for (const l of labels) {
      if (l.source !== APPEAL_LABEL_SOURCE && l.reviewer) set.add(normalizeReviewer(l.reviewer));
      for (const r of Array.isArray(l.supersededReviewers) ? l.supersededReviewers : []) if (r) set.add(normalizeReviewer(r));
    }
    // ATO-3 (ruling 18): an ato_lock appeal's routed recovery case and lock case — everyone who worked them is a prior reviewer.
    let accountCaseId = null;
    for (const id of [...new Set(extraCaseIds.filter(Boolean))]) {
      const ec = data(await this.getDb().getById('cases', 'case_id', id));
      if (ec?.type !== ACCOUNT_SECURITY_CASE_TYPE) continue;
      accountCaseId = accountCaseId ?? ec.caseId;
      for (const r of [ec.firstReviewer, ec.resolution?.reviewer, ...(Array.isArray(ec.reviewers) ? ec.reviewers : [])]) if (r) set.add(normalizeReviewer(r));
    }
    return { reviewers: [...set].sort(), caseId: cases[0]?.caseId ?? accountCaseId ?? null, capped };
  }

  /** Per-appeal promise lock: one decision per appeal in this process (single gateway; documented limit). */
  _lock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    this._locks.set(key, tail);
    tail.then(() => { if (this._locks.get(key) === tail) this._locks.delete(key); });
    return run;
  }

  decide(appealId, { reviewer, outcome, note = '', applyToHold = false }) {
    return this._lock(appealId, () => this._decide(appealId, { reviewer, outcome, note, applyToHold }));
  }

  async _decide(appealId, { reviewer, outcome, note, applyToHold }) {
    if (!Object.hasOwn(OUTCOMES, outcome)) throw new AppealError('invalid_outcome', 400, 'outcome must be overturned or upheld');
    if (!reviewer?.reviewerId || reviewer.active !== true) throw new AppealError('reviewer_inactive', 403, 'an active reviewer identity is required');
    const appeal = await this.get(appealId);
    if (!appeal) throw new AppealError('appeal_not_found', 404);
    if (appeal.status !== 'open') throw new AppealError('already_decided', 409, 'this appeal has already been decided');
    const prior = await this.priorReviewers({ verdictId: appeal.verdictId, targetId: appeal.targetId, targetKey: appeal.targetKey, extraCaseIds: appeal.targetType === 'ato_lock' ? [appeal.caseId, appeal.targetId, (await new RecoveryCaseStore({ getDb: this.getDb }).openForSeller(appeal.sellerId))?.caseId] : [] });
    // E5 must never be evaluated on a truncated history: a capped lookup refuses the decision (fail closed).
    if (prior.capped) throw new AppealError('second_reviewer_unverifiable', 403, 'the review history for this content is too long to verify a second reviewer');
    // Union of reviewers now and at filing: a later relabel or label deletion cannot remove someone from the blocked set (plan e F1).
    const blocked = new Set([...prior.reviewers, ...(appeal.priorReviewersAtFiling || []).map(normalizeReviewer)]);
    if (blocked.has(normalizeReviewer(reviewer.reviewerId))) {
      throw new AppealError('second_reviewer_required', 403, 'a reviewer who already reviewed this content cannot decide its appeal');
    }
    const verdict = appeal.verdictId ? await this.getVerdict(appeal.verdictId) : null;
    const pr = verdict?.policyResults?.find(r => r.policyId === appeal.policyId) ?? null;
    let label = null;
    if (appeal.policyId) {
      // Final fix Minor 6: an ato_lock label of a simulated identity carries its run tag, so the run's cleanup removes it.
      const idt = appeal.targetType === 'ato_lock' ? data(await this.getDb().getById('seller_identities', 'seller_id', appeal.sellerId)) : null;
      const runTag = idt?.simulated === true ? { runId: idt.runId ?? null, simulated: true } : {};
      label = await this.labelStore.add({
        verdictId: appeal.verdictId ?? null, caseId: prior.caseId ?? appeal.caseId ?? null, policyId: appeal.policyId, policyVersion: pr?.version ?? null,
        label: OUTCOMES[outcome], predicted: pr ? pr.wouldBe !== 'allow' : true, uncalibrated: isUncalibrated(verdict, pr), checkpoint: appeal.checkpoint ?? null,
        reviewer: reviewer.reviewerId, source: APPEAL_LABEL_SOURCE, note: `appeal ${appealId}`, ...runTag
      });
    }
    let applied = { kind: 'none', reason: applyToHold ? 'no_existing_automatic_path' : 'not_requested' };
    let nextStep = null;
    if (appeal.targetType === 'message' && applyToHold) {
      const msg = data(await this.getDb().getById('messages', 'message_id', appeal.targetId));
      if (!label) applied = { kind: 'none', reason: 'no_label' };
      else if (msg?.deliveryState !== 'held') applied = { kind: 'none', reason: 'not_held' };
      else {
        // Same payload shape as POST /review/cases/:caseId/label: ids only (the event bus is broadcast to WS clients).
        this.eventBus?.publish('safety:label:recorded', { labelId: label.labelId, caseId: label.caseId, verdictId: label.verdictId, policyId: label.policyId, label: label.label, entityType: 'message', entityId: appeal.targetId });
        applied = { kind: 'message_hold', via: 'safety:label:recorded' };
      }
    }
    if (appeal.targetType === 'listing' && outcome === 'overturned') nextStep = { kind: 'human_route', route: 'PATCH /api/listing/listings/:listingId/status', caveat: 'the scanner safety record stays; later system writes re-suspend the listing (no route clears it)' };
    if (appeal.targetType === 'seller_image' && outcome === 'overturned') nextStep = { kind: 'none', reason: 'no existing restore path for seller images; outcome recorded' };
    if (appeal.targetType === 'ato_lock' && outcome === 'overturned') nextStep = { kind: 'human_route', route: 'POST /api/ato/security/recovery/cases/:caseId/close (false_positive) or /unlock', caseId: appeal.caseId ?? null, caveat: 'lock, rollback and unlock are analyst-only: nothing is unlocked automatically' };
    const at = this._now();
    const decided = {
      ...appeal, status: 'decided', decidedAt: at,
      decision: { outcome, reviewerId: reviewer.reviewerId, at, labelId: label?.labelId ?? null, labelSkipped: label ? null : 'no_policy', note: clean(note || '', 1000), applied, nextStep }
    };
    await this.getDb().insert(APPEALS_TABLE, PK, appealId, decided);
    notifyAudit(this.audit, {
      type: 'appeal.decided', actor: reviewer.reviewerId, subject: { kind: 'appeal', id: appealId },
      summary: { outcome, targetType: appeal.targetType, policyId: appeal.policyId, labelled: Boolean(label), appliedToHold: applied.kind === 'message_hold' },
      refs: [appealId, label?.labelId, appeal.verdictId].filter(Boolean)
    });
    return decided;
  }
}
