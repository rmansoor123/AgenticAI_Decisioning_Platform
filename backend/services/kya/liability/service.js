// backend/services/kya/liability/service.js
/** One case per disputed agent purchase: who might carry the loss, who a person decided it is, and the money that moved for it (plan K4
 *  Task 4). The rules propose; only a person confirms, and only a person moves money. Two people wherever K4's ruling 6 asks for them:
 *  another party than the proposed one, the account holder (review-rule.js, U32), or anything after a reopening, needs two different reviewers within 24 hours; nobody who
 *  confirmed takes the money, and nobody who took it gives it back. Who a reviewer is comes from the caller's token.
 *  Money: the intent is stored before the ledger is written, the ledger's ids come from the case and the number of the recovery, and
 *  the row is finished last. So whatever fails in between, the same click finishes the same posting once. Until the debit is in the
 *  ledger nothing has moved, and everything is checked again; once it is, the pair is finished with the stored amount whatever has changed
 *  since, and another reviewer gives it back if it was wrong.
 *  Lock order, everywhere: case -> reserve; never the reverse, and never a lock of Payments. In one process only: KYA assumes one gateway
 *  (U29). Two cannot post one recovery twice, but two different recoveries at the same moment could overdraw a reserve; the sweep flags that.
 *  The sweep proposes, follows the evidence, finishes the bookkeeping of a pair that landed, and flags. It never writes the ledger,
 *  and never a case of a run that is older than this process (U8). */
import { createHash } from 'crypto';
import { canonicalJson } from '../../../agents/core/safety/governance/canonical-json.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { LIABILITY_PARTIES, proposeLiability } from '../../../agents/core/agent-identity/liability.js';
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { reviewerIdOf } from '../approvals.js';
import { createKeyedLock } from '../keyed-lock.js';
import { KyaError } from '../registry.js';
import { CLIENT_REF_RE } from '../ids.js';
import { LIABILITY_ID_PREFIX, LIABILITY_STATUSES } from '../k4-tables.js';
import { KYA_AUDIT_TYPES, OPERATOR_ID_RE, SECOND_REVIEW_TTL_MS, safeErrorCode } from '../constants.js';
import { centsOf, postingKeyFor } from './reserve-ledger.js';
import { loadLiabilityReview } from './review-rule.js';

export const SWEEP_EVERY_MS = 60000;
export const FIRST_SWEEP_MS = 30000;
/** How many of the confirmed cases that no money can move for (another party than the operator) one sweep looks at, in turn. */
export const SLOW_PER_SWEEP = 50;
export const CONFIRM_REASONS = Object.freeze(['evidence_reviewed', 'override_documented']);
export const REVERSAL_REASONS = Object.freeze(['dispute_reopened', 'assigned_in_error', 'appeal_upheld', 'loss_basis_gone']);
export const REOPEN_REASONS = Object.freeze(['new_evidence', 'assigned_in_error', 'recovery_reversed']);
const HISTORY_MAX = 50;
const EPOCH = new Date(0).toISOString();
const refuse = (code, status = 409) => { throw new KyaError(code, status); };
export const liabilityIdFor = (disputeId) => letterIdFor(LIABILITY_ID_PREFIX, `liability:${disputeId}`);

const digestOf = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 32);
/** A held amount that settles is the same purchase (U18). */
const comparable = (facts) => ({ ...facts, ...(['held', 'settled'].includes(facts.reservation) ? { reservation: 'reserved' } : {}) });
const refsOf = (refs) => Object.fromEntries(['requestId', 'mandateId', 'agentId', 'operatorId', 'keyRef'].map(k => [k, refs[k] ?? null]));
/** The row without these flags. */
function without(row, ...codes) {
  const attentionCodes = (row.attentionCodes ?? []).filter(c => !codes.includes(c));
  return { ...row, attention: attentionCodes[0] ?? null, attentionCodes };
}
/** Money is taken, or may be: the reserve of its operator is looked at. */
const holdsMoney = (row) => row.status === 'recovered' || (row.status === 'confirmed' && row.recovery?.status === 'pending');
/** Recoveries before the last one that were given up: the write of one can still arrive. */
const gaveUpEarlier = (row) => (row.recovery?.earlier ?? []).some(e => e.outcome === 'abandoned');
/** The loss a dispute really caused: terminal, settled, posted and equal to the disputed amount; else null: nothing to recover. */
function settledLossOf(d) {
  const ok = d && ['lost', 'accepted'].includes(d.state) && d.settled === true && !d.attention && d.loss?.posted === true
    && Number.isSafeInteger(d.loss.amountCents) && d.loss.amountCents === d.amountCents && d.currency === 'USD';
  return ok ? { ...d.loss, dispute: d } : null;
}

export class LiabilityService {
  /** evidence.forLiability(dispute) -> { facts, refs }; disputes.get(id) / .listAgentDisputes(): the injected Payments reader;
   *  requests: KYA's request log, which knows every run there was; without it no case of a run is swept. */
  constructor({ store, operators, requests = null, evidence, disputes, ledger, riskEvents = null, reviewRule = loadLiabilityReview(), getAudit = () => null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { store, operators, requests, evidence, disputes, ledger, riskEvents, reviewRule, getAudit, clock, log });
    this.withLock = createKeyedLock();
    this.stats = { proposed: 0, refreshed: 0, confirmed: 0, recovered: 0, reversed: 0, reopened: 0, adopted: 0, attention: 0, reserveNegative: 0, riskEventsFailed: 0, riskEventsCapped: 0, sweeps: 0, sweepFailed: 0, lastFailureCode: null };
    this.earlierRuns = null;   // the runs there were when this process began; null: not known yet
    this.logged = new Set();
    this.slowAfter = '';       // the last case the slow turn looked at
    this.timer = null; this.running = false; this.stopping = false;
  }

  _now() { return new Date(this.clock()).toISOString(); }
  _reviewer(reviewer, reasonCode, allowed) {
    const id = reviewerIdOf(reviewer);
    if (!id) refuse('reviewer_required', 401);
    if (allowed && !allowed.includes(reasonCode)) refuse('invalid_reason', 400);
    return id;
  }
  async _row(liabilityId, version) {
    const row = await this.store.get(liabilityId);
    if (!row) refuse('liability_not_found', 404);
    if (row.version !== version) refuse('version_conflict');   // the reviewer acts on what the reviewer saw
    return row;
  }
  /** No money moves for a service that is stopping: nobody would wait for the end of it. */
  _mayPost() { if (this.stopping) refuse('stopped', 503); }
  _save(row, action, by = 'system', extra = {}) {
    const at = this._now();
    return this.store.update({ ...row, updatedAt: at, history: [...(row.history ?? []), { action, by, at, ...extra }].slice(-HISTORY_MAX) });
  }
  _audit(type, actor, row, summary) {
    notifyAudit(this.getAudit(), { type, actor, subject: { kind: 'kya_liability', id: row.liabilityId }, summary, refs: [row.liabilityId, row.disputeId, ...(row.operatorId ? [row.operatorId] : [])] });
  }
  async _flag(row, code) {
    if ((row.attentionCodes ?? []).includes(code)) return row;
    this.stats.attention++;
    return this._save({ ...row, attention: row.attention ?? code, attentionCodes: [...(row.attentionCodes ?? []), code] }, 'attention', 'system', { code });
  }

  async _unflag(row, code) {
    return (row.attentionCodes ?? []).includes(code) ? this._save(without(row, code), 'attention_cleared', 'system', { code }) : row;
  }

  /** The finding on the evidence as it is now. `factsDigest` changes with the evidence only, `digest` with the rules too: a new version
   *  re-opens what nobody has confirmed and leaves the rest alone. Both are free of the order of keys, which a database does not keep. */
  async evaluate(dispute) {
    const { facts, refs } = await this.evidence.forLiability(dispute);
    const finding = proposeLiability(facts);
    const factsDigest = digestOf(comparable(facts));
    return { missing: facts.missing ?? null, refs, proposal: { ...finding, factsDigest, digest: digestOf([finding.version, factsDigest]) } };
  }
  async _refresh(row, { proposal, refs }) {
    this.stats.refreshed++;
    return this._save({ ...row, ...refsOf(refs), version: row.version + 1, proposal: { ...proposal, at: this._now() }, pendingApproval: null }, 'proposal_changed');
  }

  /** Creates the proposal of one agent dispute, or refreshes it while nobody has confirmed it. -> the row, or null: a dispute of a
   *  run whose request is gone gets no case (the run's KYA rows were cleaned up before its Payments rows). */
  propose(dispute) {
    const liabilityId = liabilityIdFor(dispute.disputeId);
    return this.withLock(`liability:${liabilityId}`, async () => {
      const row = await this.store.get(liabilityId);
      if (row && row.status !== 'proposed') return row;
      const found = await this.evaluate(dispute);
      if (row) return row.proposal.digest === found.proposal.digest ? row : this._refresh(row, found);
      if (dispute.runId && found.missing === 'request') return null;
      const at = this._now();
      const saved = await this.store.put({
        liabilityId, disputeId: dispute.disputeId, checkoutId: dispute.checkoutId, ...refsOf(found.refs), status: 'proposed', version: 1, proposal: { ...found.proposal, at },
        pendingApproval: null, confirmed: null, reopened: false, recovery: null, attention: null, attentionCodes: [], history: [{ action: 'proposed', by: 'system', at }], createdAt: at, updatedAt: at,
        runId: dispute.runId ?? null, simulated: dispute.simulated === true
      });
      this.stats.proposed++;
      return saved;
    });
  }

  async confirm({ liabilityId, version, party, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode, CONFIRM_REASONS);
    if (!LIABILITY_PARTIES.includes(party)) refuse('invalid_party', 400);
    return this.withLock(`liability:${liabilityId}`, async () => {
      let row = await this._row(liabilityId, version);
      if (row.status !== 'proposed') refuse('not_proposed');
      const dispute = await this.disputes.get(row.disputeId);
      // without its dispute there is nothing to compare; only a debit that landed after the reopening leaves something to decide
      if (!dispute && !(row.reopened && await this._debitLanded(row))) refuse('dispute_not_found', 404);
      const found = dispute ? await this.evaluate(dispute) : null;
      if (found && found.proposal.digest !== row.proposal.digest) {   // a key was revoked as compromised, ... since the reviewer looked
        await this._refresh(row, found);
        refuse('proposal_changed');
      }
      if (party === 'operator' && !row.operatorId) refuse('operator_unknown');
      const override = party !== row.proposal.party;
      if (override && reasonCode !== 'override_documented') refuse('override_reason_required', 400);
      const said = { party, proposed: row.proposal.party, rule: row.proposal.rule, reasonCode };
      let first = null;
      if (override || row.reopened || this.reviewRule.twoReviewersFor.includes(party)) {
        first = this._firstApproval(row, party);
        if (!first) {
          // a new version: a screen from before it says that one more approval confirms nothing, so it must not be the one that confirms
          const version = row.version + 1;
          row = await this._save({ ...row, version, pendingApproval: { party, version, reviewerId, reasonCode, at: this._now() } }, 'first_approval', reviewerId, { party });
          this._audit(KYA_AUDIT_TYPES.liabilityApprovalRecorded, reviewerId, row, said);
          return { status: 'proposed', pendingSecondReview: true, version };
        }
        if (first.reviewerId === reviewerId) refuse('second_reviewer_required');
      }
      row = await this._save({
        ...row, status: 'confirmed', version: row.version + 1, pendingApproval: null,
        confirmed: { party, override, reviewerId, firstReviewerId: first?.reviewerId ?? null, reasonCode, at: this._now(), factsDigest: row.proposal.factsDigest, lossCents: settledLossOf(dispute)?.amountCents ?? null }
      }, 'confirmed', reviewerId, { party });
      this.stats.confirmed++;
      this._audit(KYA_AUDIT_TYPES.liabilityConfirmed, reviewerId, row, { ...said, override, firstReviewer: first?.reviewerId ?? null });
      try { if (await this.riskEvents?.liabilityAssigned(row) === 'capped') this.stats.riskEventsCapped++; } catch { this.stats.riskEventsFailed++; }   // the decision stands without it
      return { status: 'confirmed', pendingSecondReview: false, version: row.version };
    });
  }
  /** The first of two approvals while it counts: for this party, this proposal, and not older than a day. */
  _firstApproval(row, party) {
    const p = row.pendingApproval;
    const age = p ? this.clock() - Date.parse(p.at) : NaN;
    return p && p.party === party && p.version === row.version && age >= 0 && age < SECOND_REVIEW_TTL_MS ? p : null;
  }

  async _settledLoss(row) { return settledLossOf(await this.disputes.get(row.disputeId)); }
  /** `r`: the recovery of the case, or one of its earlier ones. */
  _posting(row, kind, r = row.recovery) {
    return { kind, postingKey: postingKeyFor(kind, row.liabilityId, String(r.seq)), operatorId: r.operatorId, amountCents: r.amountCents, simulated: row.simulated === true, runId: r.runId ?? null, reviewerId: (kind === 'reversal' ? r.reversal : r)?.reviewerId ?? null };
  }
  /** Whether the debit of a recovery that is not finished is in the ledger; also of one that was given up before its write arrived. */
  async _debitLanded(row) {
    return ['pending', 'abandoned'].includes(row.recovery?.status) && Boolean((await this.ledger.legs(this._posting(row, 'recovery'))).debit);
  }
  /** The recovery before this one must be out of the way: given up without a posting, or given back in full. */
  async _previousIsClosed(row) {
    const { status } = row.recovery;
    const { debit, credit } = await this.ledger.legs(this._posting(row, status === 'abandoned' ? 'recovery' : 'reversal'));
    if (status === 'abandoned' ? debit || credit : !debit || !credit) { await this._flag(row, 'recovery_posting_unexpected'); refuse('recovery_posting_unexpected'); }
  }
  /** Reads the earlier recoveries that were given up again: `late` says that the write of one arrived after all ('taken'), or that its
   *  reversal is whole in the ledger too ('given_back'). While one is taken the case is flagged. Nothing here gives it back: that is a
   *  step by hand (CLAUDE.md, K4). -> the row as stored. */
  async _followEarlier(row) {
    if (!gaveUpEarlier(row)) return row;
    const earlier = [];
    for (const { late: _late, ...e } of row.recovery.earlier) {
      const pair = e.outcome === 'abandoned' ? await this.ledger.legs(this._posting(row, 'recovery', e)) : {};
      const back = pair.debit && pair.credit ? await this.ledger.legs(this._posting(row, 'reversal', e)) : {};
      earlier.push({ ...e, ...(pair.debit || pair.credit ? { late: back.debit && back.credit ? 'given_back' : 'taken' } : {}) });
    }
    const code = 'earlier_recovery_posted';
    const taken = earlier.some(e => e.late === 'taken');
    const isFlagged = (row.attentionCodes ?? []).includes(code);
    if (taken === isFlagged && earlier.every((e, i) => e.late === row.recovery.earlier[i].late)) return row;
    const next = { ...without(row, code), recovery: { ...row.recovery, earlier } };
    if (!taken) return this._save(next, 'attention_cleared', 'system', { code });
    if (!isFlagged) this.stats.attention++;
    return this._save({ ...next, attention: row.attention ?? code, attentionCodes: isFlagged ? row.attentionCodes : [...(row.attentionCodes ?? []), code] }, 'attention', 'system', { code });
  }

  /** Takes the whole settled loss from the operator's reserve, or nothing. One whose debit landed is finished instead. */
  async recover({ liabilityId, version, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    this._mayPost();
    return this.withLock(`liability:${liabilityId}`, async () => {
      const row = await this._row(liabilityId, version);
      if (row.status === 'recovered') return { status: 'exists', version: row.version, amountCents: row.recovery.amountCents };
      if (row.status !== 'confirmed') refuse('not_recoverable');
      const landed = await this._debitLanded(row);
      if (!landed && row.confirmed.party !== 'operator') refuse('not_recoverable');
      if ([row.confirmed.reviewerId, row.confirmed.firstReviewerId].includes(reviewerId)) refuse('second_reviewer_required');
      const done = await (landed ? this._finishLanded(row, reviewerId) : this._takeLoss(row, reviewerId));
      return { status: 'recovered', version: done.version, amountCents: done.recovery.amountCents };
    });
  }
  /** The reserve is debited already, so nothing is asked any more: the stored amount, on the reserve it was taken from. Whether it was right
   *  is for the sweep to flag and for another reviewer to reverse. */
  _finishLanded(row, reviewerId) {
    return this.withLock(`reserve:${row.recovery.operatorId}`, async () => {
      this._mayPost();
      const resumed = row.recovery.status === 'pending' ? row : await this._save({ ...row, recovery: { ...row.recovery, status: 'pending' } }, 'recovery_resumed', reviewerId);
      const posted = await this.ledger.post(this._posting(resumed, 'recovery'));
      return this._recovered(resumed, posted.entryIds, reviewerId);
    });
  }
  async _takeLoss(seen, reviewerId) {
    const operator = await this.operators.get(seen.operatorId);
    if (!operator) refuse('operator_not_found', 404);
    if ((operator.simulated === true) !== (seen.simulated === true)) refuse('simulated_mismatch');
    return this.withLock(`reserve:${seen.operatorId}`, async () => {
      this._mayPost();
      let row = seen;
      const loss = await this._settledLoss(row);
      if (!loss) refuse('no_settled_loss');
      const pending = row.recovery?.status === 'pending';
      // the amount the reviewers saw; null: the loss was not settled when they confirmed
      const agreed = pending ? row.recovery.amountCents : row.confirmed.lossCents ?? loss.amountCents;
      if (agreed !== loss.amountCents) { await this._flag(row, 'recovery_amount_changed'); refuse('recovery_amount_changed'); }
      // money never moves on evidence that changed after the confirmation, an intent stored before that included: reopen and confirm again
      if ((await this.evaluate(loss.dispute)).proposal.factsDigest !== row.confirmed.factsDigest) { await this._flag(row, 'inputs_changed'); refuse('inputs_changed'); }
      if (row.recovery && !pending) await this._previousIsClosed(row);
      row = await this._followEarlier(row);
      if (row.recovery?.earlier?.some(e => e.late === 'taken')) refuse('earlier_recovery_posted');   // this loss would be taken twice
      const recovery = pending ? row.recovery : this._newRecovery(row, loss, reviewerId, operator);
      if ((await this.ledger.balanceCents(row.operatorId)) < recovery.amountCents) refuse('reserve_insufficient', 422);   // nothing is written
      row = without({ ...row, recovery }, 'inputs_changed', 'recovery_amount_changed');
      if (!pending) row = await this._save(row, 'recovery_started', reviewerId);   // before the ledger
      const posted = await this.ledger.post(this._posting(row, 'recovery'));   // throws: the intent stays, and the same call resumes it
      return this._recovered(row, posted.entryIds, reviewerId);
    });
  }
  /** `seq` is never used twice, so neither is a posting key. */
  _newRecovery(row, loss, reviewerId, operator) {
    const last = row.recovery;
    const earlier = last ? [...(last.earlier ?? []), { seq: last.seq, operatorId: last.operatorId, runId: last.runId ?? null, amountCents: last.amountCents, outcome: last.status === 'abandoned' ? 'abandoned' : 'reversed' }] : [];
    return { seq: (last?.seq ?? 0) + 1, status: 'pending', operatorId: row.operatorId, runId: operator.runId ?? null, amountCents: loss.amountCents, lossId: loss.lossId, reviewerId, at: this._now(), entryIds: [], completedBy: null, reversal: null, earlier };
  }
  /** The only place a recovery becomes final, so one that the sweep adopts is audited too (`completedBy: 'system'`). */
  async _recovered(row, entryIds, by) {
    const answered = without(row, 'recovery_half_posted', 'recovery_amount_changed', 'recovery_posting_unexpected');
    const saved = await this._save({ ...answered, status: 'recovered', recovery: { ...row.recovery, status: 'posted', entryIds, completedBy: by } }, 'recovered', by);
    this.stats.recovered++;
    this._audit(KYA_AUDIT_TYPES.liabilityRecovered, saved.recovery.reviewerId, saved, { amountUsd: saved.recovery.amountCents / 100, completedBy: by, confirmedBy: saved.confirmed.reviewerId, postingRef: this._posting(saved, 'recovery').postingKey });
    return saved;
  }

  /** Gives a recovery back, all of it and only one that is in the ledger. */
  async reverse({ liabilityId, version, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode, REVERSAL_REASONS);
    this._mayPost();
    return this.withLock(`liability:${liabilityId}`, async () => {
      const seen = await this._row(liabilityId, version);
      if (seen.status === 'reversed') return { status: 'exists', version: seen.version };
      if (seen.status !== 'recovered') refuse('not_reversible');
      if ([seen.recovery.reviewerId, seen.recovery.completedBy].includes(reviewerId)) refuse('second_reviewer_required');
      return this.withLock(`reserve:${seen.recovery.operatorId}`, async () => {
        this._mayPost();
        let row = seen;
        const { debit, credit } = await this.ledger.legs(this._posting(row, 'recovery'));
        if (!debit || !credit) { await this._flag(row, 'recovery_posting_missing'); refuse('recovery_posting_missing'); }
        if (!row.recovery.reversal) row = await this._save({ ...row, recovery: { ...row.recovery, reversal: { status: 'pending', reviewerId, reasonCode, at: this._now(), entryIds: [], completedBy: null } } }, 'reversal_started', reviewerId);
        const posted = await this.ledger.post(this._posting(row, 'reversal'));
        row = await this._reversed(row, posted.entryIds, reviewerId);
        return { status: 'reversed', version: row.version };
      });
    });
  }
  /** A reversal answers whatever was flagged. */
  async _reversed(row, entryIds, by) {
    const reversal = { ...row.recovery.reversal, status: 'posted', entryIds, completedBy: by };
    const saved = await this._save({ ...row, status: 'reversed', attention: null, attentionCodes: [], recovery: { ...row.recovery, reversal } }, 'reversed', by);
    this.stats.reversed++;
    this._audit(KYA_AUDIT_TYPES.recoveryReversed, reversal.reviewerId, saved, { amountUsd: saved.recovery.amountCents / 100, reasonCode: reversal.reasonCode, completedBy: by, postingRef: this._posting(saved, 'reversal').postingKey });
    return saved;
  }

  /** Back to `proposed`, only while no recovery is outstanding; the next confirmation then always needs two reviewers. */
  async reopen({ liabilityId, version, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode, REOPEN_REASONS);
    return this.withLock(`liability:${liabilityId}`, async () => {
      let row = await this._row(liabilityId, version);
      if (!['confirmed', 'reversed'].includes(row.status)) refuse('not_reopenable');
      let { recovery } = row;
      if (row.status === 'confirmed' && recovery?.status === 'pending') {
        const { debit, credit } = await this.ledger.legs(this._posting(row, 'recovery'));
        if (debit || credit) refuse('recovery_in_progress');
        recovery = { ...recovery, status: 'abandoned' };
      }
      row = await this._save({ ...row, status: 'proposed', version: row.version + 1, reopened: true, confirmed: null, pendingApproval: null, attention: null, attentionCodes: [], recovery }, 'reopened', reviewerId, { reasonCode });
      this.stats.reopened++;
      this._audit(KYA_AUDIT_TYPES.liabilityReopened, reviewerId, row, { reasonCode });
      return { status: 'proposed', version: row.version };
    });
  }

  async deposit({ operatorId, amountUsd, depositRef, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    const amountCents = centsOf(amountUsd);
    if (amountCents === null) refuse('amount_invalid', 422);
    if (typeof depositRef !== 'string' || !CLIENT_REF_RE.test(depositRef)) refuse('deposit_ref_invalid', 400);
    const op = OPERATOR_ID_RE.test(String(operatorId)) ? await this.operators.get(operatorId) : null;
    if (!op) refuse('operator_not_found', 404);
    if (op.status === 'pending') refuse('operator_not_active');
    this._mayPost();
    return this.withLock(`reserve:${operatorId}`, async () => {
      this._mayPost();
      const posting = { kind: 'deposit', postingKey: postingKeyFor('deposit', operatorId, depositRef), operatorId, amountCents, simulated: op.simulated === true, runId: op.runId ?? null, reviewerId };
      const { status, reviewerId: depositedBy } = await this.ledger.post(posting);   // the ledger pair is the record: there is no second row to disagree with it
      // also when it was there already: the call that made it may have failed after its write, and then nobody was told
      notifyAudit(this.getAudit(), { type: KYA_AUDIT_TYPES.reserveDeposited, actor: reviewerId, subject: { kind: 'kya_operator', id: operatorId }, summary: { amountUsd: amountCents / 100, postingRef: posting.postingKey, ...(status === 'exists' ? { repeated: true, depositedBy } : {}) }, refs: [operatorId] });
      return { status: status === 'exists' ? 'exists' : 'posted', balanceCents: await this.reserveOf(operatorId) };
    });
  }
  /** What the reserve holds, in cents; null when it cannot be said (never 0 for that). */
  async reserveOf(operatorId) {
    try { return await this.ledger.balanceCents(operatorId); } catch (err) { if (err?.code === 'reserve_unreadable') return null; throw err; }
  }

  // ---- the sweep -------------------------------------------------------------------------------------------------------

  /** The runs that exist now are not this process's to change: a kept run stays as it was made, whatever a later start finds in it
   *  or its disputes do later. Asked once, before the first sweep. A run that is under way while the gateway restarts counts as
   *  earlier too: its open cases still take a reviewer's actions, but no new ones are made. */
  noteEarlierRuns() {
    return (this._noting ??= this._listRuns().then((runs) => { this.earlierRuns = runs; }).finally(() => { if (this.earlierRuns === null) this._noting = null; }));
  }
  async _listRuns() {
    if (!this.requests) return null;
    const [asked, disputes, ...cases] = await Promise.all([this.requests.runIdsSince(EPOCH), this.disputes.listAgentDisputes(), ...LIABILITY_STATUSES.map(s => this.store.listWhere('status', s))]);
    return new Set([...asked, ...[disputes, ...cases].flat().map(r => r.runId).filter(Boolean)]);
  }
  /** Live rows, and those of runs that began after this process. While it is not known which those are: live rows only. */
  _maySweep({ runId }) { return !runId || (this.earlierRuns !== null && !this.earlierRuns.has(runId)); }

  /** Never throws; calls that overlap share one run. */
  sweep() { return (this._sweeping ??= this._sweep().finally(() => { this._sweeping = null; })); }
  async _sweep() {
    const failedBefore = this.stats.sweepFailed;
    await this._guard(() => this.noteEarlierRuns());
    await this._guard(async () => { for (const d of await this.disputes.listAgentDisputes()) if (this._maySweep(d)) await this._guard(() => this.propose(d)); });
    const reserves = new Map();   // operatorId -> its cases with money taken
    for (const status of ['proposed', 'confirmed', 'recovered', 'reversed']) {
      await this._guard(async () => {
        for (const found of this._due(status, (await this.store.listWhere('status', status)).filter(r => this._maySweep(r)))) {
          if (holdsMoney(found)) reserves.set(found.recovery.operatorId, [...(reserves.get(found.recovery.operatorId) ?? []), found]);
          await this._guard(() => this.withLock(`liability:${found.liabilityId}`, async () => { const row = await this.store.get(found.liabilityId); if (row?.status === status) await this._settle(row); }));
          if (gaveUpEarlier(found)) await this._guard(() => this.withLock(`liability:${found.liabilityId}`, async () => { const row = await this.store.get(found.liabilityId); if (row) await this._followEarlier(row); }));
        }
      });
    }
    await this._followReserves(reserves);
    this.stats.sweeps++;
    if (this.stats.sweepFailed === failedBefore) this.logged.clear();
  }
  /** The cases of a status this sweep looks at: those with money to follow every time; those confirmed for another party, which can only be
   *  flagged, a few in turn; proposals (propose() follows those) and reversed cases only when a recovery was given up before. */
  _due(status, rows) {
    if (status === 'recovered') return rows;
    if (['proposed', 'reversed'].includes(status)) return rows.filter(r => r.recovery?.status === 'abandoned' || gaveUpEarlier(r));
    const isSlow = (r) => r.confirmed.party !== 'operator' && !['pending', 'abandoned'].includes(r.recovery?.status) && !gaveUpEarlier(r);
    const slow = rows.filter(isSlow).sort((a, b) => (a.liabilityId < b.liabilityId ? -1 : 1));
    const at = slow.findIndex(r => r.liabilityId > this.slowAfter);
    const turn = [...slow.slice(Math.max(at, 0)), ...slow.slice(0, Math.max(at, 0))].slice(0, SLOW_PER_SWEEP);
    this.slowAfter = turn.at(-1)?.liabilityId ?? '';
    return [...rows.filter(r => !isSlow(r)), ...turn];
  }
  /** A reserve below zero (U29) is flagged on every case that took from it, until it is at zero or above again. */
  async _followReserves(reserves) {
    let below = 0;
    for (const [operatorId, cases] of reserves) {
      await this._guard(async () => {
        const negative = (await this.ledger.balanceCents(operatorId)) < 0;
        if (negative) below++;
        for (const { liabilityId } of cases.filter(c => (c.attentionCodes ?? []).includes('reserve_negative') !== negative)) {
          await this._guard(() => this.withLock(`liability:${liabilityId}`, async () => {
            const row = await this.store.get(liabilityId);
            if (row && holdsMoney(row)) await (negative ? this._flag(row, 'reserve_negative') : this._unflag(row, 'reserve_negative'));
          }));
        }
      });
    }
    if (!this.stopping) this.stats.reserveNegative = below;
  }
  /** One failure stops nothing else. Logged once per code until a sweep without a failure. A case that was deleted meanwhile (a cleanup) is
   *  no failure: there is nothing left to follow. */
  async _guard(work) {
    if (this.stopping) return;
    try { await work(); } catch (err) {
      const code = safeErrorCode(err);
      if (code === 'kya_row_missing') return;
      this.stats.sweepFailed++;
      this.stats.lastFailureCode = code;
      if (this.logged.has(code)) return;
      this.logged.add(code);
      try { this.log(`[kya] liability sweep failed: code=${code}`); } catch { /* logging never stops the sweep */ }
    }
  }
  async _settle(row) {
    if (row.recovery?.status === 'abandoned') {   // given up, and its write arrived after all
      const { debit, credit } = await this.ledger.legs(this._posting(row, 'recovery'));
      if (debit || credit) row = await this._flag(row, 'recovery_posting_unexpected');
    }
    if (['proposed', 'reversed'].includes(row.status)) return;
    if (row.status === 'confirmed' && row.recovery?.status === 'pending') {
      const { debit, credit } = await this.ledger.legs(this._posting(row, 'recovery'));
      if (debit && credit) { this.stats.adopted++; row = await this._recovered(row, [debit.entryId, credit.entryId], 'system'); }
      else if (debit || credit) return void await this._flag(row, 'recovery_half_posted');
    }
    if (row.status === 'recovered' && row.recovery.reversal?.status === 'pending') {
      const { debit, credit } = await this.ledger.legs(this._posting(row, 'reversal'));
      if (debit && credit) { this.stats.adopted++; return void await this._reversed(row, [debit.entryId, credit.entryId], 'system'); }
      if (debit || credit) row = await this._flag(row, 'reversal_half_posted');
    }
    if (row.status === 'recovered' && !(row.confirmed.party === 'operator' && (await this._settledLoss(row))?.amountCents === row.recovery.amountCents)) return void await this._flag(row, 'recovery_basis_gone');
    const dispute = await this.disputes.get(row.disputeId);
    if (!dispute) return;
    const same = (await this.evaluate(dispute)).proposal.factsDigest === row.confirmed.factsDigest;
    await (same ? this._unflag(row, 'inputs_changed') : this._flag(row, 'inputs_changed'));
  }

  start() {
    if (this.running || this.stopping) return;
    this.running = true;
    this._guard(() => this.noteEarlierRuns());   // at once: a run that begins before the first sweep is a new one
    this._schedule(FIRST_SWEEP_MS);
  }
  _schedule(ms) {
    if (!this.running) return;
    this.timer = setTimeout(() => { this.sweep().finally(() => this._schedule(SWEEP_EVERY_MS)); }, ms);
    this.timer.unref?.();
  }
  /** Settles when the case in progress is done. Never rejects. */
  async stop() {
    this.running = false; this.stopping = true;
    clearTimeout(this.timer);
    await this._sweeping;
  }
  status() { return { ...this.stats }; }
}
