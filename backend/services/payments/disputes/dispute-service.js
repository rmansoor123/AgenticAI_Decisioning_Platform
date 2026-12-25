// backend/services/payments/disputes/dispute-service.js
/**
 * The dispute service (spec §7; plan P3 R2, R5, rulings 3, 4, 7, 11, 12, 14; amendments A1, A5, A11-A14, A16, A17).
 * Intake: a normalized payments.disputes event becomes one pay_disputes row (id from the network's dispute reference:
 * a redelivery is a duplicate, another event for the same reference a conflict). An event whose response window
 * (dueAt - openedAt) is shorter than its category's response days is refused (response_window, A11). With its checkout
 * stored, the chargeback is checked against it (same run, authorised, network = card brand, amount <= checkout amount, no
 * other non-refused dispute on the checkout (final review M2); any failure is refused with a code and never moves money) and opened; without it, it waits as `received` and the sweep opens
 * it once the checkout arrives. Opening posts the amount to SUSPENSE, writes the gated case and assembles the deterministic
 * evidence (injected EvidenceBuilder): opened -> evidence_due.
 * Transitions go through the core machine with their only allowed actor. Every money step is a follow-up run under the
 * dispute's lock (A12: every PaymentsLedger posting happens inside it) and is idempotent: postings are write-ahead (a
 * pending record is stored before the ledger call; the adapter adopts a pair that already landed), the loss row and the
 * risk events have deterministic ids, the case is synced by value. A step that throws ends the pass (A1): the row is
 * re-read and returned, followUpsDone stays false and the sweep retries; no later step runs on a stale row, so DISPUTE_LOST,
 * the label and the case resolution never precede the terminal posting. Refused (key_conflict included, A14) or imbalanced
 * postings are final and flag the dispute (`attention`) for an analyst. Every chargeback loss (lost / accepted /
 * deadline-missed) is posted ONLY through the injected LossService.postChargebackLoss (A16, A17: one shared instance, whose
 * per-checkout lock makes the capacity check and the ledger write one step; over_amount is refused there before any
 * write); its amount must equal the posted opened amount (A13, else loss_amount_mismatch) so SUSPENSE nets to zero.
 * The sweep (every SERVICE_DEFAULTS.sweepMs, single-flight) reads the open and the unfinished disputes exhaustively (A5),
 * takes at most maxScan per pass (unfinished first, then the earliest deadline, received rows last; truncated is flagged), relinks received
 * disputes, escalates the case to CRITICAL once when the deadline is near (escalateDays before due), loses a missed deadline
 * (deadline_missed -> lost, decidedBy deadline_missed), applies the injected issuer decision once the decision delay passed
 * (decide_won / decide_lost, decidedBy simulated_issuer; without a decider the dispute waits, counted) and re-runs unfinished
 * follow-ups. Every terminal outcome stores a training label. Single gateway: the lock is in-process.
 * Agent purchases (plan K4 Task 3): a dispute on a checkout with an agentRequestRef carries `agentPurchase: true`; the last
 * assembly attempt goes on without the agent facts (U4); a packet whose agent facts have changed is not submitted, but reassembled.
 * An adverse fact that such a submit saw is stored (`adverseSeen`) and holds the packet until a reassembly (U27); when that write fails
 * it is kept in memory for the same purpose, until a reassembly or a restart.
 * The same holds for an agent purchase whose stored evidence has no agent facts at all (assembled before they existed).
 */
import { transition, isTerminal, deadlineStatus, instantPlusDays } from '../../../agents/core/payment-risk/disputes.js';
import { centsOf } from '../../../agents/core/payment-risk/actions.js';
import { ISSUER_DECISIONS } from '../../../agents/core/payment-risk/vocabulary.js';
import { errorCode, DISPUTE_RISK_EVENT_TYPES } from '../constants.js';
import { CheckoutStore } from '../stores.js';
import { DisputeStore, EvidenceStore } from './stores.js';
import { REASONS } from './reasons.js';
import { disputeIdFor, evidenceIdFor, postingKeyFor, createKeyedLock, reviewerIdOf } from './ids.js';
import { PostingRefused, FINAL_POSTING_STATUSES } from './ledger-adapter.js';
import { syncCase } from './case-sync.js';
import { buildDraftPrompt, DRAFTER_VERSION } from './drafter-prompt.js';
import { checkPacket, citedFactIds, evidenceStrength, isAgentFact, hasAgentFacts, agentFactsWorse, approvedPacket, isAdverse, keepKnownAdverse } from '../../../agents/core/payment-risk/representment.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { phrasesFor, EVIDENCE_WEIGHTS } from './evidence-config.js';
import { AGENT_EVIDENCE_PAUSED } from './evidence.js';

export const SERVICE_DEFAULTS = Object.freeze({ sweepMs: 15000, maxScan: 5000, maxAssembleAttempts: 5 });
export const LABEL_VERSION = 'pay-dispute-label-v1';
export const OPEN_SCAN_STATES = Object.freeze(['received', 'opened', 'evidence_due', 'submitted']);
/** Why an analyst declines to fight (accept): codes only, stored on the outcome, the loss row and the audit entry. */
export const ACCEPT_REASONS = Object.freeze(['not_worth_contesting', 'confirmed_fraud', 'evidence_insufficient']);
const LOSS_KINDS = Object.freeze(['lost', 'accepted']);
const DRAFT_RESULT_STATUSES = Object.freeze(['passed', 'rejected', 'failed', 'timeout', 'skipped']);

export class DisputeError extends Error {
  constructor(code, status = 409, extra = {}) { super(code); this.name = 'DisputeError'; this.code = code; this.status = status; Object.assign(this, extra); }
}

export const MAX_ATTENTION_CODES = 10;
/** Review fix I2: `attention` keeps the FIRST code (the root cause) and is never overwritten; every code is appended to
 *  `attentionCodes` (deduplicated, at most MAX_ATTENTION_CODES). */
export function withAttention(row, code) {
  const codes = Array.isArray(row.attentionCodes) ? row.attentionCodes : (row.attention ? [row.attention] : []);
  const next = codes.includes(code) || codes.length >= MAX_ATTENTION_CODES ? codes : [...codes, code];
  return { ...row, attention: row.attention ?? code, attentionCodes: next };
}
/** Review fix I3: an issuer result is final once its decision is one of the issuer vocabulary's decisions; before that the
 *  checkout is not linkable yet (the dispute waits as `received`). */
const issuerFinal = (checkout) => ISSUER_DECISIONS.includes(checkout?.issuer?.decision);
const linkable = (checkout) => Boolean(checkout?.ts) && issuerFinal(checkout);
const finalPosting = (p) => Boolean(p) && FINAL_POSTING_STATUSES.includes(p.status);
const categoryIn = (reasons, network, code) => (typeof network === 'string' && typeof code === 'string' && Object.hasOwn(reasons.networks, network) && Object.hasOwn(reasons.networks[network], code) ? reasons.networks[network][code] : null);
const responseDaysIn = (reasons, category) => (Object.hasOwn(reasons.responseDays, category) ? reasons.responseDays[category] : null);
/** Sweep priority: unfinished follow-ups of linked disputes first, then the other open disputes by earliest deadline, and
 *  `received` rows (waiting for their checkout; they never time out) LAST, so stale received rows cannot take the whole
 *  maxScan budget from real deadlines and issuer decisions (final review M5). */
const sweepRank = (d) => (d.state === 'received' ? 2 : d.followUpsDone === false ? 0 : 1);
export const sweepOrder = (a, b) => sweepRank(a) - sweepRank(b)
  || String(a.dueAt ?? '').localeCompare(String(b.dueAt ?? '')) || String(a.disputeId).localeCompare(String(b.disputeId));

export class DisputeService {
  constructor({ getDb, ledger, losses, riskEvents = null, evidence = null, decider = null, drafter = null, getAudit = () => null, reasons = REASONS, weights = EVIDENCE_WEIGHTS, clock = Date.now, log = (m) => console.warn(m), config = {} }) {
    // A17: the ONE LossService instance boot constructs (its per-checkout lock is per instance); never a private one.
    if (!losses || typeof losses.postChargebackLoss !== 'function' || typeof losses.recordChargebackLoss !== 'function') {
      throw new Error('DisputeService needs the shared LossService instance (losses)');
    }
    Object.assign(this, { getDb, ledger, losses, riskEvents, evidence, decider, drafter, getAudit, reasons, weights, clock, log });
    this.config = { ...SERVICE_DEFAULTS, ...config };
    this.checkouts = new CheckoutStore({ getDb });
    this.disputes = new DisputeStore({ getDb });
    this.evidenceStore = new EvidenceStore({ getDb });
    this.withLock = createKeyedLock();
    this.adverseUnstored = new Map();   // disputeId -> the `adverseSeen` that could not be stored
    this.timer = null;
    this._sweeping = null;
    this.stats = {
      received: 0, opened: 0, intakeReceived: 0, duplicates: 0, rejected: 0, rejectedBy: {}, relinked: 0, assembled: 0, assembleFailed: 0,
      escalated: 0, deadlineMissed: 0, decided: 0, awaitingIssuer: 0, submitted: 0, won: 0, lost: 0, accepted: 0,
      postingsPosted: 0, postingsRefused: 0, postingsImbalanced: 0, attention: 0, lossesRecorded: 0, riskEvents: 0, riskEventsCapped: 0, labels: 0,
      draftsQueued: 0, draftsSkipped: 0, draftsApplied: 0, draftsStored: 0, draftsLateDiscarded: 0,
      followUpFailed: 0, sweeps: 0, sweepFailed: 0, sweepTruncated: 0, lastSweepAt: null, lastFailureCode: null
    };
  }

  _nowIso() { return new Date(this.clock()).toISOString(); }
  _fail(step, err) { this.stats.followUpFailed++; this.stats.lastFailureCode = `${step}:${errorCode(err)}`.slice(0, 80); this.log(`[payments] dispute ${step} failed: ${errorCode(err)}`); }
  _reject(code) { this.stats.rejected++; this.stats.rejectedBy[code] = (this.stats.rejectedBy[code] || 0) + 1; return { status: 'rejected', code }; }
  _moved(row, t, actor, extra = {}) {
    return { ...row, ...extra, state: t.to, stateHistory: [...(row.stateHistory || []), { from: t.from, to: t.to, action: t.action, actor, at: this._nowIso() }], followUpsDone: false };
  }

  get(disputeId) { return this.disputes.get(disputeId); }

  _checkoutRefusal(d, checkout) {
    if (checkout.runId !== d.runId) return 'run_mismatch';
    if (issuerFinal(checkout) && checkout.issuer.decision !== 'approved') return 'checkout_not_authorized';
    if (checkout.cardBrand !== d.network) return 'network_mismatch';
    const cents = centsOf(checkout.amount);
    if (cents === null || d.amountCents > cents) return 'amount_exceeds_checkout';
    return null;
  }

  /** This service's own per-checkout key (on its keyed lock; never LossService's checkout lock, which postings take). */
  _withCheckoutKey(checkoutId, fn) { return this.withLock(`checkout:${checkoutId}`, fn); }

  /** Final review M2: another stored, non-refused dispute on the same checkout (any state: a second chargeback of one
   *  checkout is refused at intake and on relink, so it never moves money). */
  async _otherDispute(d) {
    return (await this.disputes.listByCheckout(d.checkoutId)).some(x => x.disputeId !== d.disputeId && !x.refused);
  }

  /** A11: the response window must cover the category's response days (an instant-loss window never moves money). */
  _windowOk(event, category) {
    const days = responseDaysIn(this.reasons, category);
    const span = Date.parse(event.dueAt) - Date.parse(event.openedAt);
    return Number.isInteger(days) && Number.isInteger(event.dayMs) && Number.isFinite(span) && span >= days * event.dayMs;
  }

  async intake(event) {
    const disputeId = disputeIdFor(event.disputeRef);
    return this.withLock(disputeId, async () => {
      const existing = await this.disputes.get(disputeId);
      if (existing) {
        if (existing.eventId === event.eventId) { this.stats.duplicates++; return { status: 'duplicate', disputeId }; }
        return this._reject('dispute_conflict');
      }
      const reasonCategory = categoryIn(this.reasons, event.network, event.reasonCode);
      if (!reasonCategory) return this._reject('reason_code');
      if (!this._windowOk(event, reasonCategory)) return this._reject('response_window');
      const now = this._nowIso();
      const row = {
        disputeId, disputeRef: event.disputeRef, eventId: event.eventId, checkoutId: event.checkoutId, runId: event.runId, simulated: event.simulated === true,
        merchantId: null, network: event.network, reasonCode: event.reasonCode, reasonCategory, amount: event.amount, amountCents: event.amountCents, currency: event.currency,
        openedAt: event.openedAt, dueAt: event.dueAt, dayMs: event.dayMs, receivedAt: now, state: 'received',
        stateHistory: [{ from: null, to: 'received', action: 'receive', actor: 'system', at: now }],
        caseId: null, caseResolved: false, escalatedAt: null, reviewedAt: null, submission: null, outcome: null, label: null, postings: {},
        lossId: null, riskEvent: null, followUpsDone: false, assembleAttempts: 0, attention: null, attentionCodes: [], refused: null, lastFailureCode: null
      };
      const checkout = await this.checkouts.get(event.checkoutId);
      if (checkout?.ts) { const code = this._checkoutRefusal(row, checkout); if (code) return this._reject(code); }
      // Final review M2: one chargeback per checkout. The check and the write run under the checkout key (lock order:
      // dispute -> checkout), so two references for one checkout arriving together cannot both be stored.
      const duplicate = await this._withCheckoutKey(row.checkoutId, async () => {
        if (await this._otherDispute(row)) return true;
        await this.disputes.put(row);
        return false;
      });
      if (duplicate) return this._reject('duplicate_checkout_dispute');
      this.stats.received++;
      if (!linkable(checkout)) { this.stats.intakeReceived++; return { status: 'received', disputeId }; }
      await this._open(row, checkout);
      return { status: 'opened', disputeId };
    });
  }

  /** Caller holds the dispute lock. */
  async _open(row, checkout) {
    const t = transition(row.state, 'open', { actor: 'system' });
    if (!t.ok) return row;
    const opened = this._moved(row, t, 'system', { merchantId: checkout.merchantId ?? null, ...(checkout.agentRequestRef ? { agentPurchase: true } : {}) });
    await this.disputes.update(opened);
    this.stats.opened++;
    return this._followUps(opened);
  }

  /** After a failed step (A1): the stored row (never the in-memory one a later step would write back). */
  async _reread(cur) {
    try { return (await this.disputes.get(cur.disputeId)) ?? cur; } catch { return cur; }
  }

  /** Idempotent follow-ups of the dispute's current state (caller holds the dispute lock). A step that throws ends the pass
   *  (A1): the row is re-read and returned with followUpsDone false; the sweep retries from the stored row. */
  async _followUps(d) {
    if (d.state === 'received' || d.refused) return d;
    let cur = d;
    const run = async (name, fn) => {
      try { const next = await fn(cur); if (next) cur = next; return true; } catch (err) { this._fail(name, err); return false; }
    };
    if (!(await run('posting_opened', (x) => this._ensurePosting(x, 'opened')))) return this._reread(cur);
    if (!isTerminal(cur.state)) {
      if (!(await run('case', (x) => this._syncCase(x)))) return this._reread(cur);
      if (cur.state === 'opened' && !(await run('assemble', (x) => this._assemble(x)))) return this._reread(cur);
    } else {
      const kind = cur.state;
      if (!(await run(`posting_${kind}`, (x) => this._ensurePosting(x, kind)))) return this._reread(cur);
      if (kind !== 'won' && cur.postings?.[kind]?.status === 'posted' && !(await run('loss', (x) => this._ensureLoss(x)))) return this._reread(cur);
      if (kind === 'lost' && !(await run('risk_event', (x) => this._ensureRiskEvent(x)))) return this._reread(cur);
      if (!(await run('label', (x) => this._ensureLabel(x)))) return this._reread(cur);
      if (!(await run('case_resolve', (x) => this._syncCase(x)))) return this._reread(cur);
    }
    const done = this._complete(cur);
    if (cur.followUpsDone !== done) { cur = { ...cur, followUpsDone: done }; await this.disputes.update(cur); }
    return cur;
  }

  _complete(d) {
    if (!finalPosting(d.postings?.opened) || !d.caseId) return false;
    if (d.state === 'opened') return !this.evidence || (d.assembleAttempts || 0) >= this.config.maxAssembleAttempts;
    if (!isTerminal(d.state)) return true;
    const p = d.postings?.[d.state];
    if (!finalPosting(p)) return false;
    if (d.state !== 'won' && p.status === 'posted' && !d.lossId) return false;
    if (d.state === 'lost' && !d.riskEvent) return false;
    // Review fix I1: a final refused / imbalanced terminal posting keeps the case open (CRITICAL, attention) on purpose.
    return Boolean(d.label) && d.caseResolved === (p.status === 'posted');
  }

  /** One posting of the dispute (caller holds the dispute lock, A12). Write-ahead: the pending intent is stored before the
   *  ledger call; a ledger error keeps it pending (thrown: the sweep retries); a refusal is final and flags the dispute. */
  async _ensurePosting(d, kind) {
    const cur = d.postings?.[kind];
    if (finalPosting(cur)) return d;
    const opened = d.postings?.opened;
    const isLoss = LOSS_KINDS.includes(kind);
    const amountCents = cur?.amountCents ?? (kind === 'won' ? opened?.amountCents : d.amountCents);
    const intent = cur ?? { kind, postingKey: postingKeyFor(kind, d.disputeId), status: 'pending', amountCents, at: this._nowIso() };
    let row = cur ? d : { ...d, postings: { ...(d.postings || {}), [kind]: intent } };
    const refuse = (code) => {
      row = withAttention({ ...row, postings: { ...row.postings, [kind]: { ...intent, status: 'refused', code } } }, `posting_refused:${code}`);
      this.stats.postingsRefused++;
      this.stats.attention++;
    };
    if (!cur) await this.disputes.update(row);   // write-ahead intent
    if (isLoss && opened?.status === 'posted' && opened.amountCents !== amountCents) {
      refuse('loss_amount_mismatch');   // A13: SUSPENSE must net to zero per dispute
    } else {
      try {
        // A16/A17: a chargeback loss only through the shared LossService (capacity check + ledger write under its
        // per-checkout lock); the opening and the reversal through the ledger adapter directly.
        const r = isLoss
          ? await this.losses.postChargebackLoss({ dispute: row, kind, amountCents, prior: row.postings })
          : await this.ledger.post({ kind, ref: d.disputeId, amountCents, maxCents: d.amountCents, prior: row.postings, simulated: d.simulated });
        row = { ...row, postings: { ...row.postings, [kind]: r.record } };
        if (r.status === 'imbalanced') { row = withAttention(row, 'ledger_imbalanced'); this.stats.postingsImbalanced++; this.stats.attention++; }
        else if (r.status === 'posted') this.stats.postingsPosted++;
      } catch (err) {
        if (!(err instanceof PostingRefused)) throw err;   // a ledger error: the intent stays pending, the sweep retries
        refuse(err.code);   // A14: key_conflict included — final, never retried
      }
    }
    await this.disputes.update(row);
    return row;
  }

  async _syncCase(d) {
    const r = await syncCase({ getDb: this.getDb, dispute: d, now: this._nowIso() });
    if (d.caseId === r.caseId && d.caseResolved === r.resolved) return d;
    const row = { ...d, caseId: r.caseId, caseResolved: r.resolved };
    await this.disputes.update(row);
    return row;
  }

  async _assemble(d) {
    if (!this.evidence) return d;
    const attempts = (d.assembleAttempts || 0) + 1;
    let row = { ...d, assembleAttempts: attempts };
    let evidence;
    try {
      evidence = await this.evidence.assemble({ dispute: row, lastAttempt: attempts >= this.config.maxAssembleAttempts });
    } catch (err) {
      if (err?.code === AGENT_EVIDENCE_PAUSED) {   // nothing was tried: not an attempt, not a failure
        row = { ...d, assembleAttempts: attempts - 1, lastFailureCode: `assemble:${err.code}` };
        await this.disputes.update(row);
        return row;
      }
      this.stats.assembleFailed++;
      row = { ...row, lastFailureCode: `assemble:${errorCode(err)}`.slice(0, 80) };
      if (attempts >= this.config.maxAssembleAttempts) row = withAttention(row, 'assemble_failed');
      await this.disputes.update(row);
      return row;
    }
    const t = transition(row.state, 'assemble', { actor: 'system' });
    if (!t.ok) return row;
    row = this._moved(row, t, 'system');
    await this.disputes.update(row);
    this.stats.assembled++;
    // The draft request is optional (R3): a failure to queue it is counted and never fails the follow-ups.
    try { await this._afterAssemble(row, evidence); } catch (err) { this._fail('draft_queue', err); }
    return row;
  }

  /** Plan P3 R3/R5: one draft request per dispute, decided once at assembly. Without a drafter the manual packet stands.
   *  The prompt is built from the stored facts and the category only (drafter-prompt.js: no id, hash or reason code). */
  async _afterAssemble(d, ev) {
    if (!ev || ev.draft?.status !== 'not_requested') return;
    const now = this._nowIso();
    if (!this.drafter) {
      await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'skipped', reason: 'drafter_off', at: now } });
      this.stats.draftsSkipped++;
      return;
    }
    const prompt = buildDraftPrompt({ category: d.reasonCategory, facts: ev.facts });
    await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'queued', at: now } });
    this.stats.draftsQueued++;
    this.drafter.enqueue({ disputeId: d.disputeId, runId: d.runId, prompt, facts: ev.facts }, {
      onStart: (attemptId) => this.withLock(d.disputeId, () => this._markDraftPending(d.disputeId, attemptId)),
      onSettled: (r) => this.withLock(d.disputeId, () => this.applyDraftResult(d.disputeId, r)).catch((err) => this._fail('draft_apply', err))
    });
  }

  /** R5: the attempt id is written BEFORE the call; false (the call is not made) once the manual packet moved on. */
  async _markDraftPending(disputeId, attemptId) {
    if (typeof attemptId !== 'string' || !attemptId) return false;
    const [d, ev] = await Promise.all([this.disputes.get(disputeId), this.evidenceStore.get(evidenceIdFor(disputeId))]);
    if (!d || !ev || d.state !== 'evidence_due' || ev.packet?.version !== 1 || ev.packet?.approvedBy || ev.draft?.status !== 'queued') return false;
    await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'pending', attemptId, at: this._nowIso() } });
    return true;
  }

  /** Stores what the drafter produced (R3: passed or rejected, with its codes) and applies a passing draft as packet v2
   *  (source draft) only while packet v1 is the untouched manual packet and the dispute is evidence_due. A result whose
   *  attempt is not the pending one (a timeout already settled it, or it was never started) is discarded (R5). Caller: the
   *  dispute lock. Returns 'applied' | 'stored' | 'skipped' | 'stale' | 'missing'. */
  async applyDraftResult(disputeId, r) {
    const [d, ev] = await Promise.all([this.disputes.get(disputeId), this.evidenceStore.get(evidenceIdFor(disputeId))]);
    if (!d || !ev) return 'missing';
    const now = this._nowIso();
    if (!r?.attemptId) {
      if (ev.draft?.status !== 'queued') { this.stats.draftsLateDiscarded++; return 'stale'; }
      await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'skipped', reason: typeof r?.reason === 'string' ? r.reason.slice(0, 64) : 'skipped', at: now } });
      this.stats.draftsSkipped++;
      return 'skipped';
    }
    if (ev.draft?.status !== 'pending' || ev.draft?.attemptId !== r.attemptId) { this.stats.draftsLateDiscarded++; return 'stale'; }
    const status = DRAFT_RESULT_STATUSES.includes(r.status) ? r.status : 'failed';
    const draft = {
      status, reason: typeof r.reason === 'string' ? r.reason.slice(0, 64) : null, codes: Array.isArray(r.codes) ? r.codes.filter(c => typeof c === 'string').slice(0, 32) : [],
      output: r.output ?? null, attemptId: r.attemptId, version: DRAFTER_VERSION, costUsd: Number.isFinite(r.costUsd) ? r.costUsd : null, applied: false, at: now
    };
    let packet = ev.packet;
    if (status === 'passed' && r.output) {
      const recheck = checkPacket(r.output, ev.facts, { phrases: phrasesFor(ev.facts) });
      if (recheck.ok) draft.output = approvedPacket(r.output, ev.facts, { phrases: phrasesFor(ev.facts) });
      if (recheck.ok && d.state === 'evidence_due' && packet?.version === 1 && packet?.source === 'manual' && !packet?.approvedBy && !packet?.editedBy) {
        packet = { version: 2, source: 'draft', sections: draft.output.sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt: now };
        draft.applied = true;
      } else draft.notAppliedReason = recheck.ok ? 'analyst_already_acted' : 'checks_failed_after_sanitize';
    }
    await this.evidenceStore.update({ ...ev, draft, packet });
    this.stats[draft.applied ? 'draftsApplied' : 'draftsStored']++;
    return draft.applied ? 'applied' : 'stored';
  }

  /** A terminal move (caller holds the dispute lock): the core machine with its only allowed actor, then the follow-ups. */
  async _terminal(d, action, { actor, outcome, extra = {} }) {
    const t = transition(d.state, action, { actor });
    if (!t.ok) throw new DisputeError(t.code, 409);
    const row = this._moved(d, t, actor, { ...extra, outcome });
    await this.disputes.update(row);
    this.stats[t.to]++;
    return this._followUps(row);
  }

  async _ensureLoss(d) {
    if (d.lossId) return d;
    const r = await this.losses.recordChargebackLoss({ dispute: d });
    if (r.status === 'recorded') this.stats.lossesRecorded++;
    const row = { ...d, lossId: r.loss.lossId };
    await this.disputes.update(row);
    return row;
  }

  async _ensureRiskEvent(d) {
    if (d.riskEvent) return d;
    let r = 'disabled';
    if (this.riskEvents) {
      r = await this.riskEvents.write(DISPUTE_RISK_EVENT_TYPES.DISPUTE_LOST, { ref: d.disputeId, merchantId: d.merchantId, at: d.outcome?.at ?? this._nowIso(), runId: d.runId, simulated: d.simulated, metadata: { disputeId: d.disputeId, reasonCategory: d.reasonCategory, amountUsd: d.amount, decidedBy: d.outcome?.decidedBy ?? null } });
      if (r === 'written') this.stats.riskEvents++;
      else if (r === 'capped') this.stats.riskEventsCapped++;
    }
    const row = { ...d, riskEvent: r };
    await this.disputes.update(row);
    return row;
  }

  async _ensureLabel(d) {
    if (d.label) return d;
    const row = { ...d, label: { version: LABEL_VERSION, outcome: d.state, reasonCategory: d.reasonCategory, fraudReason: d.reasonCategory === 'fraud', decidedBy: d.outcome?.decidedBy ?? null, labeledAt: this._nowIso() } };
    await this.disputes.update(row);
    this.stats.labels++;
    return row;
  }

  // ---- Analyst actions (plan P3 Task 9; R2, rulings 6, 15; amendments A3, A12, A14, A16, A18) ----------------------------
  // Each action is analyst-initiated only (nothing automatic submits or accepts). The reviewer and the reason are checked
  // before the lock is taken (a refusal reads, writes and audits nothing); everything else runs under withLock(disputeId)
  // (A18: _terminal, _ensurePosting and _followUps assume the caller holds it), so parallel actions on one dispute give one
  // outcome and one posting. Postings go only through _ensurePosting -> LossService.postChargebackLoss (A16); a refused
  // posting (key_conflict included, A14) is final and flags the dispute. Audit entries carry codes, counts and payments ids.

  /** The reviewer id comes from the per-reviewer token (the route passes req.reviewer); anything else is refused (R2). */
  _reviewer(reviewer) {
    const id = reviewerIdOf(reviewer);   // A3: the one definition, shared with the loss service
    if (!id) throw new DisputeError('reviewer_required', 401);
    return id;
  }

  async _forAction(disputeId) {
    const d = await this.disputes.get(disputeId);
    if (!d) throw new DisputeError('dispute_not_found', 404);
    const ev = await this.evidenceStore.get(evidenceIdFor(disputeId));
    const adverseSeen = this.adverseUnstored.get(disputeId);
    return { d, ev: ev && adverseSeen ? { ...ev, adverseSeen } : ev };
  }

  _packetAction(d, ev, packetVersion) {
    if (d.state !== 'evidence_due') throw new DisputeError('invalid_state', 409);
    if (!ev) throw new DisputeError('evidence_missing', 409);
    if (ev.packet?.version !== packetVersion) throw new DisputeError('packet_version_mismatch', 409);
  }

  /** Ruling 6: an analyst's packet passes the same no-invented-facts check as a draft (a submitted packet is fully cited). */
  _checked(sections, facts) {
    const r = checkPacket({ sections }, facts, { phrases: phrasesFor(facts) });
    if (!r.ok) throw new DisputeError('packet_check_failed', 422, { codes: r.codes });
  }

  /** By the stored checkout; without that row by the flag set at opening. */
  async _isAgentPurchase(d) {
    let checkout;
    try { checkout = await this.checkouts.get(d.checkoutId); } catch (err) {
      this.log(`[payments] checkout read failed: ${errorCode(err)}`);
      throw new DisputeError('checkout_unavailable', 503);
    }
    return checkout ? Boolean(checkout.agentRequestRef) : d.agentPurchase === true;
  }
  /** What an analyst does with a packet needs up-to-date agent facts. An agent purchase without any would be judged by the rules of
   *  ordinary disputes; one with an adverse fact seen by a refused submit is out of date (U27). Both: reassemble first. */
  async _agentFactsStored(d, ev) {
    if (ev.adverseSeen?.length) throw new DisputeError('agent_evidence_changed', 409, { codes: ev.adverseSeen.map(f => f.kind).sort() });
    if (!hasAgentFacts(ev.facts) && await this._isAgentPurchase(d)) throw new DisputeError('agent_evidence_missing', 409);
  }
  /** The evidence row is a snapshot. Its packet is sent only while every agent fact it cites still holds (plan K4 ruling 18) and no
   *  agent fact, cited or not, has become worse (U22); the number of logged requests alone never stops it, nor does an adverse fact
   *  that is no longer readable (U27). The analyst then reassembles the evidence. Only new adverse facts are written here. Without
   *  an answer nothing worse is known: only a packet that cites agent facts has to wait. */
  async _agentFactsHold(d, ev) {
    if (!hasAgentFacts(ev.facts)) return;
    const cited = new Set(citedFactIds(ev.packet));
    const claimed = ev.facts.filter(f => isAgentFact(f) && cited.has(f.id));
    const at = this._nowIso();
    let present;
    try { present = keepKnownAdverse(ev.facts, await this.evidence.agentFactsNow({ dispute: d }), at); } catch (err) {
      this.log(`[payments] agent evidence check failed: ${errorCode(err.cause ?? err)}`);
      if (err.code === 'checkout_unavailable') throw new DisputeError('checkout_unavailable', 503);
      if (claimed.length) throw new DisputeError('agent_evidence_unavailable', 503);
      return;
    }
    const now = new Map(present.map(f => [f.id, f]));
    const changed = claimed.filter(f => f.kind !== 'agent_requests' && (now.get(f.id).value !== f.value || now.get(f.id).available !== f.available)).map(f => f.kind);
    const codes = [...new Set([...changed, ...agentFactsWorse(ev.facts, present)])].sort();
    if (!codes.length) return;
    const stored = new Map(ev.facts.map(f => [f.kind, f.value]));
    const adverseSeen = present.filter(f => isAdverse(f) && stored.get(f.kind) !== f.value).map(f => ({ kind: f.kind, value: f.value, available: true, at }));
    if (adverseSeen.length) {
      try { await this.evidenceStore.update({ ...ev, adverseSeen }); } catch (err) {
        this.adverseUnstored.set(d.disputeId, adverseSeen);   // a silent port must not let the packet out after this
        this.log(`[payments] adverse agent fact not stored, kept in memory: ${errorCode(err)}`);
      }
    }
    throw new DisputeError('agent_evidence_changed', 409, { codes });
  }

  _audit(type, reviewerId, d, summary) {
    notifyAudit(this.getAudit(), { type, actor: reviewerId, subject: { kind: 'dispute', id: d.disputeId }, summary, refs: [d.disputeId, d.checkoutId] });
  }

  /** The first analyst action moves the case to IN_REVIEW (caller holds the dispute lock). */
  async _reviewed(d) {
    if (d.reviewedAt) return d;
    const row = { ...d, reviewedAt: this._nowIso() };
    await this.disputes.update(row);
    return this._syncCase(row);
  }

  async approvePacket({ disputeId, packetVersion, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      if (ev.packet.approvedBy) throw new DisputeError('packet_already_approved', 409);
      await this._agentFactsStored(d, ev);
      this._checked(ev.packet.sections, ev.facts);
      const now = this._nowIso();
      await this.evidenceStore.update({ ...ev, packet: { ...ev.packet, approvedBy: reviewerId, approvedAt: now }, reviews: [...(ev.reviews || []), { reviewerId, action: 'approve', packetVersion, at: now }] });
      await this._reviewed(d);
      this._audit('payments.dispute_packet_reviewed', reviewerId, d, { action: 'approve', packetVersion, source: ev.packet.source });
      return { packetVersion, approvedBy: reviewerId };
    });
  }

  async editPacket({ disputeId, packetVersion, sections, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      await this._agentFactsStored(d, ev);
      this._checked(sections, ev.facts);   // an edit passes the same check as a draft (ruling 6)
      const now = this._nowIso();
      const packet = { version: ev.packet.version + 1, source: 'edit', sections: JSON.parse(JSON.stringify(approvedPacket({ sections }, ev.facts, { phrases: phrasesFor(ev.facts) }).sections)), approvedBy: null, approvedAt: null, editedBy: reviewerId, updatedAt: now };
      await this.evidenceStore.update({ ...ev, packet, reviews: [...(ev.reviews || []), { reviewerId, action: 'edit', packetVersion: packet.version, at: now }] });
      await this._reviewed(d);
      this._audit('payments.dispute_packet_reviewed', reviewerId, d, { action: 'edit', packetVersion: packet.version, source: 'edit' });
      return { packetVersion: packet.version };
    });
  }

  async declineDraft({ disputeId, packetVersion, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      if (ev.packet.source !== 'draft') throw new DisputeError('not_a_draft', 409);
      const now = this._nowIso();
      const packet = { version: ev.packet.version + 1, source: 'manual', sections: ev.manualPacket.sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt: now };
      await this.evidenceStore.update({ ...ev, packet, draft: { ...ev.draft, declinedBy: reviewerId, declinedAt: now }, reviews: [...(ev.reviews || []), { reviewerId, action: 'decline', packetVersion: packet.version, at: now }] });
      await this._reviewed(d);
      this._audit('payments.dispute_packet_reviewed', reviewerId, d, { action: 'decline', packetVersion: packet.version, source: 'manual' });
      return { packetVersion: packet.version };
    });
  }

  /** U22: the facts of an agent dispute are read again and the manual packet is written anew (next version, not approved). Without
   *  an answer about the agent nothing changes. A draft that is still running cannot replace the new packet (version 1 only). */
  async reassemble({ disputeId, packetVersion, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      if (!await this._isAgentPurchase(d)) throw new DisputeError('not_an_agent_dispute', 409);
      let next;
      try { next = await this.evidence.reassembled({ dispute: d, evidence: ev }); } catch (err) {
        this.log(`[payments] reassembly failed: ${errorCode(err)}`);
        throw new DisputeError('agent_evidence_unavailable', 503);
      }
      const { version } = next.packet;
      const before = new Map((ev.facts || []).map(f => [f.kind, f.value]));
      const changed = next.facts.map(f => ({ kind: f.kind, from: before.get(f.kind) ?? null, to: f.value ?? null })).filter(c => c.from !== c.to);
      await this.evidenceStore.update({ ...next, reviews: [...(ev.reviews || []), { reviewerId, action: 'reassemble', packetVersion: version, changed, at: this._nowIso() }] });
      this.adverseUnstored.delete(disputeId);
      await this._reviewed(d);
      this._audit('payments.dispute_packet_reviewed', reviewerId, d, { action: 'reassemble', packetVersion: version, source: 'manual', changed: changed.map(c => `${c.kind}: ${c.from ?? 'unknown'} -> ${c.to ?? 'unknown'}`) });   // the audit log keeps no objects
      return { packetVersion: version };
    });
  }

  /** Analyst-initiated only (R2): an approved, passing packet of the exact version, before the deadline. The strength is
   *  recomputed here from the stored facts and the packet's cited fact ids (ruling 7: never a value the analyst sends). */
  async submit({ disputeId, packetVersion, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      if (!ev.packet.approvedBy) throw new DisputeError('packet_not_approved', 409);
      const inTime = () => {
        const deadline = deadlineStatus({ state: d.state, nowMs: this.clock(), dueAt: d.dueAt, dayMs: d.dayMs, escalateDays: this.reasons.escalateDays });
        if (deadline === 'missed' || deadline === 'invalid') throw new DisputeError('deadline_passed', 409);
      };
      inTime();
      await this._agentFactsStored(d, ev);
      this._checked(ev.packet.sections, ev.facts);
      await this._agentFactsHold(d, ev);
      inTime();   // the answer about the agent took time
      const t = transition(d.state, 'submit', { actor: 'analyst' });
      if (!t.ok) throw new DisputeError(t.code, 409);
      const now = this._nowIso();
      const decisionDueAt = instantPlusDays(now, this.reasons.decisionDays, d.dayMs);
      if (!decisionDueAt) throw new DisputeError('deadline_passed', 409);
      const cited = citedFactIds(ev.packet);
      const submission = {
        reviewerId, at: now, packetVersion, packetSource: ev.packet.source, approvedBy: ev.packet.approvedBy, citedFactIds: cited,
        strength: evidenceStrength({ facts: ev.facts, citedIds: cited, category: d.reasonCategory, weights: this.weights }), decisionDueAt
      };
      const row = this._moved(d, t, 'analyst', { submission, reviewedAt: d.reviewedAt ?? now });
      await this.disputes.update(row);
      this.stats.submitted++;
      await this._followUps(row);
      this._audit('payments.dispute_submitted', reviewerId, d, { packetVersion, source: ev.packet.source, strength: submission.strength, citedFacts: cited.length });
      return { state: 'submitted', decisionDueAt };
    });
  }

  /** Decline to fight (analyst-only): the chargeback amount moves from SUSPENSE to FRAUD_LOSS through the shared
   *  LossService (A16); a refused posting is final and flags the dispute (A14). */
  async accept({ disputeId, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    if (!ACCEPT_REASONS.includes(reasonCode)) throw new DisputeError('invalid_reason', 400);
    return this.withLock(disputeId, async () => {
      const d = await this.disputes.get(disputeId);
      if (!d) throw new DisputeError('dispute_not_found', 404);
      const now = this._nowIso();
      const row = await this._terminal(d, 'accept', { actor: 'analyst', outcome: { state: 'accepted', decidedBy: 'analyst_accepted', at: now, reviewerId, analystReason: reasonCode }, extra: { reviewedAt: d.reviewedAt ?? now } });
      const postingStatus = row.postings?.accepted?.status ?? null;
      this._audit('payments.dispute_accepted', reviewerId, d, { reason: reasonCode, amountUsd: d.amount, postingStatus });
      return { state: row.state, postingStatus, lossId: row.lossId ?? null };
    });
  }

  sweep() {
    if (!this._sweeping) this._sweeping = this._sweep().finally(() => { this._sweeping = null; });
    return this._sweeping;
  }

  async _sweep() {
    const out = { scanned: 0, relinked: 0, escalated: 0, missed: 0, decided: 0, followUps: 0, failed: 0, truncated: false };
    try {
      // A5: both reads are exhaustive (never a newest-first window); maxScan bounds the work of one pass instead.
      const open = await this.disputes.listAllByStates(OPEN_SCAN_STATES);
      const pending = await this.disputes.listAllPendingFollowUps();
      const byId = new Map();
      for (const r of [...pending, ...open]) if (!byId.has(r.disputeId)) byId.set(r.disputeId, r);
      const all = [...byId.values()].sort(sweepOrder);
      out.truncated = all.length > this.config.maxScan;
      for (const { disputeId: id } of all.slice(0, this.config.maxScan)) {
        out.scanned++;
        try { await this.withLock(id, () => this._sweepOne(id, out)); } catch (err) { out.failed++; this._fail('sweep_one', err); }
      }
      this.stats.sweeps++;
      if (out.truncated) this.stats.sweepTruncated++;
    } catch (err) {
      this.stats.sweepFailed++;
      this._fail('sweep', err);
    }
    this.stats.lastSweepAt = this._nowIso();
    return out;
  }

  async _sweepOne(id, out) {
    let d = await this.disputes.get(id);   // re-read under the lock
    if (!d || d.refused) return;
    if (d.state === 'received') {
      const checkout = await this.checkouts.get(d.checkoutId);
      if (!checkout?.ts) return;
      let code = this._checkoutRefusal(d, checkout);
      if (!code && !issuerFinal(checkout)) return;   // I3: wait for the issuer result
      if (!code && await this._withCheckoutKey(d.checkoutId, () => this._otherDispute(d))) code = 'duplicate_checkout_dispute';   // M2
      if (code) { await this.disputes.update({ ...d, refused: code, followUpsDone: true }); this._reject(code); return; }
      out.relinked++;
      this.stats.relinked++;
      await this._open(d, checkout);
      return;
    }
    if (!d.followUpsDone) { d = await this._followUps(d); out.followUps++; }
    const deadline = deadlineStatus({ state: d.state, nowMs: this.clock(), dueAt: d.dueAt, dayMs: d.dayMs, escalateDays: this.reasons.escalateDays });
    if (deadline === 'missed') {
      out.missed++;
      this.stats.deadlineMissed++;
      await this._terminal(d, 'deadline_missed', { actor: 'system', outcome: { state: 'lost', decidedBy: 'deadline_missed', at: this._nowIso() } });
      return;
    }
    if (deadline === 'near' && !d.escalatedAt) {
      out.escalated++;
      this.stats.escalated++;
      // The case first: if its write fails, escalatedAt is not stored and the next sweep escalates again (idempotent).
      const row = await this._syncCase({ ...d, escalatedAt: this._nowIso() });
      await this.disputes.update(row);
      return;
    }
    if (d.state === 'submitted' && typeof d.submission?.decisionDueAt === 'string' && this.clock() >= Date.parse(d.submission.decisionDueAt)) {
      if (!this.decider) { this.stats.awaitingIssuer++; return; }
      const evidence = await this.evidenceStore.get(evidenceIdFor(d.disputeId));
      const decision = await this.decider.decide({ dispute: d, evidence });
      if (!decision || (decision.outcome !== 'won' && decision.outcome !== 'lost')) { this.stats.awaitingIssuer++; return; }
      out.decided++;
      this.stats.decided++;
      await this._terminal(d, decision.outcome === 'won' ? 'decide_won' : 'decide_lost', {
        actor: 'system', outcome: { state: decision.outcome, decidedBy: 'simulated_issuer', at: this._nowIso(), strength: decision.strength, roll: decision.roll, model: decision.model }
      });
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.sweep().catch(() => {}); }, this.config.sweepMs);
    this.timer.unref?.();
  }

  async stop({ timeoutMs = 5000 } = {}) {
    clearInterval(this.timer);
    this.timer = null;
    const running = this._sweeping;
    if (!running) return;
    let t;
    await Promise.race([running.catch(() => {}), new Promise(r => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
    clearTimeout(t);
  }

  status() { return { ...this.stats, rejectedBy: { ...this.stats.rejectedBy } }; }
}
