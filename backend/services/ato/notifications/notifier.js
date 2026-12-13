// backend/services/ato/notifications/notifier.js
/**
 * Seller security notifications (spec §8; plan ATO-3 rulings 13, 14, 21). Every hook is synchronous and never throws: the
 * security action that triggered it continues at once. Messages go through the core DeliveryQueue (bounded, retries with
 * backoff, attempt timeout) to the SMTP transport. Every message is recorded in seller_notifications (QUEUED -> SENT |
 * FAILED; REJECTED for a recipient outside @example.test; DROPPED when the queue is full). A SENT row is never sent again
 * (ids are deterministic per kind, source and recipient). Bodies are not stored. Logs carry codes only.
 * Shadow (ruling 13): only identity events that happened and real recovery steps notify; step_up_issued is sent only for
 * a challenge that was actually issued (onStepUpIssued); there is no path for would-have actions.
 */
import { DeliveryQueue } from '../../../agents/core/account-security/delivery-queue.js';
import { CHANGE_EVENT_FIELDS } from '../../../agents/core/account-security/event-types.js';
import { errorCode } from '../constants.js';
import { maskEmail, maskPhone, maskBank } from '../mask.js';
import { NotificationStore, notificationIdFor } from './store.js';
import { renderNotification, NOTIFY_TEMPLATE_VERSION } from './templates.js';
import { isAllowedRecipient } from './recipients.js';
import { createSmtpTransport, smtpConfigFromEnv } from './transport.js';

export const NOTIFY_MAX_EVENT_AGE_MS = 3600000;
const FUTURE_SLACK_MS = 300000;
const CHANGE_KIND = Object.freeze({ email: 'email_changed', phone: 'phone_changed', mfa: 'mfa_changed', bank: 'bank_changed' });
/** Mailpit tag of a run's messages (X-Tags header; cleanup deletes by it). */
export const runTagFor = (runId) => `ato-run-${String(runId).toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`;
const maskedText = (field, after) => (field === 'email' ? maskEmail(after) : field === 'phone' ? maskPhone(after) : field === 'bank' ? maskBank(after) : (after?.method ?? null));

export class SellerNotifier {
  constructor({ store, transport, from, queueConfig = {}, clock = Date.now, log = (m) => console.warn(m), maxEventAgeMs = NOTIFY_MAX_EVENT_AGE_MS }) {
    Object.assign(this, { store, transport, from, clock, log, maxEventAgeMs });
    this.stats = { requested: 0, sent: 0, failed: 0, rejected: 0, skipped: 0, persistFailed: 0, lastFailureCode: null };
    this.queue = new DeliveryQueue({ deliver: (job, { attempt }) => this._deliver(job, attempt), onSettled: (job, r) => this._settled(job, r), config: queueConfig });
  }

  _now() { return new Date(this.clock()).toISOString(); }

  _fail(err) {
    this.stats.lastFailureCode = errorCode(err);
    this.log(`[ato] notification failed: ${errorCode(err)}`);
  }

  _persist(row) {
    return Promise.resolve().then(() => this.store.save(row)).catch((err) => { this.stats.persistFailed++; this._fail(err); });
  }

  /** recipients: [{ address, role: 'current' | 'previous' }]. Never throws, never awaits. */
  notify({ kind, sellerId, recipients, ctx = {}, sourceRef, caseId = null, runId = null, simulated = false }) {
    try {
      const createdAt = this._now();
      const seen = new Set();
      for (const entry of recipients || []) {
        const role = entry?.role;
        const address = typeof entry?.address === 'string' ? entry.address.trim().toLowerCase() : entry?.address;
        if (!address || seen.has(address)) continue;
        seen.add(address);
        this.stats.requested++;
        let rendered;
        try { rendered = renderNotification(kind, { ...ctx, recipientRole: role }); } catch (err) { this._fail(err); continue; }
        const id = notificationIdFor(kind, sourceRef, address);
        const row = {
          notificationId: id, sellerId, kind, templateVersion: NOTIFY_TEMPLATE_VERSION, recipient: address, recipientRole: role,
          subject: rendered.subject, status: 'QUEUED', attempts: 0, lastErrorCode: null, smtpMessageId: null, sourceRef, caseId,
          createdAt, updatedAt: createdAt, sentAt: null, runId: runId ?? null, simulated: simulated === true
        };
        if (!isAllowedRecipient(address)) {
          this.stats.rejected++;
          void this._persist({ ...row, recipient: maskEmail(address), status: 'REJECTED', lastErrorCode: 'recipient_domain_rejected' });   // never persist a raw foreign address
          continue;
        }
        this.queue.enqueue({ id, row, text: rendered.text });   // false: duplicate (ignored) or dropped (onSettled records DROPPED)
      }
    } catch (err) {
      this._fail(err);
    }
  }

  async _deliver(job, attempt) {
    const existing = await this.store.get(job.id);
    if (existing?.status === 'SENT') { this.stats.skipped++; return { skipped: true }; }
    const row = { ...job.row, createdAt: existing?.createdAt ?? job.row.createdAt, status: 'QUEUED', attempts: attempt, updatedAt: this._now() };
    await this.store.save(row);
    const headers = { 'X-ATO-Notification': job.id, 'X-Tags': ['ato-notify', ...(row.runId ? [runTagFor(row.runId)] : [])].join(',') };
    const info = await this.transport.send({ from: this.from, to: row.recipient, subject: row.subject, text: job.text, headers });
    this.stats.sent++;
    // The message is out: a failed status write must not trigger a retry (that would send it twice); it is counted.
    await this._persist({ ...row, status: 'SENT', sentAt: this._now(), updatedAt: this._now(), smtpMessageId: info?.messageId ?? null, lastErrorCode: null });
    return { sent: true };
  }

  async _settled(job, r) {
    if (r.ok) return;
    const status = r.attempts === 0 ? 'DROPPED' : 'FAILED';
    if (status === 'FAILED') this.stats.failed++;
    this.stats.lastFailureCode = r.code;
    this.log(`[ato] notification ${status.toLowerCase()}: ${r.code}`);
    const existing = await this.store.get(job.id).catch(() => null);
    await this._persist({ ...(existing ?? job.row), status, attempts: r.attempts, lastErrorCode: r.code, updatedAt: this._now() });
  }

  /** Ingestion hook (ruling 13): `identityBefore` is the identity as read before the event applied. */
  onAuthEvent(event, { identityBefore = null, deviceNew = false } = {}) {
    try {
      if (!event || !identityBefore || event.blocked) return;
      const age = this.clock() - Date.parse(event.ts);
      if (!(age <= this.maxEventAgeMs && age >= -FUTURE_SLACK_MS)) return;
      const base = { sellerId: event.sellerId, sourceRef: event.eventId, runId: event.runId ?? null, simulated: event.simulated === true };
      const current = identityBefore.email ?? null;
      // Final fix Minor 4: while the account is RECOVERING the address on file can still be the attacker's (until rollback),
      // so an identity event is recorded as recipient_missing and never sent (the recovery steps notify the windowStart contact).
      const recovering = identityBefore.state === 'RECOVERING';
      const missing = (kind) => this._recordMissing({ kind, sourceRef: event.eventId, caseId: identityBefore.recoveryCaseId ?? null, identity: { ...identityBefore, sellerId: identityBefore.sellerId ?? event.sellerId }, at: event.ts });
      if (event.type === 'LOGIN_SUCCESS') {
        if (deviceNew) {
          if (recovering) missing('new_device_sign_in');
          else this.notify({ ...base, kind: 'new_device_sign_in', recipients: [{ address: current, role: 'current' }], ctx: { at: event.ts } });
        }
        return;
      }
      const field = CHANGE_EVENT_FIELDS[event.type];
      if (!field) return;
      if (recovering) { missing(CHANGE_KIND[field]); return; }
      const after = field === 'mfa' ? { enabled: true, method: event.change?.after?.method ?? null } : (event.change?.after ?? null);
      const recipients = field === 'email' ? [{ address: after, role: 'current' }, { address: current, role: 'previous' }] : [{ address: current, role: 'current' }];
      this.notify({ ...base, kind: CHANGE_KIND[field], recipients, ctx: { at: event.ts, maskedAfter: maskedText(field, after) } });
    } catch (err) {
      this._fail(err);
    }
  }

  /** Executor hook: a step-up challenge that was actually issued (block mode). Never called for would-have records. */
  onStepUpIssued({ challenge, identity }) {
    try {
      if (!challenge || !identity) return;
      this.notify({ kind: 'step_up_issued', sellerId: identity.sellerId, recipients: [{ address: identity.email, role: 'current' }], ctx: { at: challenge.issuedAt }, sourceRef: challenge.challengeId, runId: challenge.runId ?? null, simulated: challenge.simulated === true });
    } catch (err) {
      this._fail(err);
    }
  }

  /** A recovery notification whose supplied recipient snapshot is missing: recorded and counted so it is observable. */
  _recordMissing({ kind, step, sourceRef, caseId, identity, at, caseRef, watch }) {
    this.stats.requested++;
    this.stats.rejected++;
    this._fail(Object.assign(new Error('recipient_missing'), { code: 'recipient_missing' }));
    let subject = null;
    try { subject = renderNotification(kind, { at, step, caseRef, watch }).subject; } catch { /* kind invalid: recorded without subject */ }
    const createdAt = this._now();
    void this._persist({
      notificationId: notificationIdFor(kind, sourceRef, 'recipient_missing'), sellerId: identity.sellerId, kind, templateVersion: NOTIFY_TEMPLATE_VERSION, recipient: null, recipientRole: 'current',
      subject, status: 'REJECTED', attempts: 0, lastErrorCode: 'recipient_missing', smtpMessageId: null, sourceRef, caseId, createdAt, updatedAt: createdAt, sentAt: null, runId: identity.runId ?? null, simulated: identity.simulated === true
    });
  }

  /** Recovery hook. Recipient rule (F-S3): when the caller supplies `recipient` (address) or `contact` ({ email }) it is the
   *  ONLY recipient, even if unusable (then nothing is sent and recipient_missing is counted); it never falls back to
   *  identity.email, which is the attacker's address until rollback. Pre-rollback events (freeze, re-verify, reset) must pass
   *  the contact on file at the case's windowStart. Without a supplied recipient, identity.email is used (post-rollback). */
  onRecovery({ kind, step = null, sourceRef, caseId = null, identity, at, caseRef = null, watch = false, recipient, contact }) {
    try {
      if (!identity) return;
      const supplied = recipient !== undefined || contact !== undefined;
      const address = supplied ? (recipient !== undefined ? recipient : contact?.email) : identity.email;
      if (supplied && (typeof address !== 'string' || !address.trim())) { this._recordMissing({ kind, step, sourceRef, caseId, identity, at, caseRef, watch }); return; }
      this.notify({ kind, sellerId: identity.sellerId, recipients: [{ address, role: 'current' }], ctx: { at, step, caseRef, watch }, sourceRef, caseId, runId: identity.runId ?? null, simulated: identity.simulated === true });
    } catch (err) {
      this._fail(err);
    }
  }

  drain(opts) { return this.queue.drain(opts); }

  stop() {
    this.queue.stop();
    try { this.transport?.close?.(); } catch { /* best effort */ }
  }

  status() {
    const q = this.queue.status();
    return { ...this.stats, queued: q.queued, inFlight: q.inFlight, waitingRetry: q.waitingRetry, retried: q.retried, dropped: q.dropped, duplicates: q.duplicates, timeouts: q.timeouts };
  }
}

/** Production wiring: SMTP from env (Mailpit by default), the seller_notifications store. */
export async function createSellerNotifier({ getDb, env = process.env, transport = null, clock, log } = {}) {
  const cfg = smtpConfigFromEnv(env);
  const t = transport ?? await createSmtpTransport({ host: cfg.host, port: cfg.port });
  const notifier = new SellerNotifier({ store: new NotificationStore({ getDb }), transport: t, from: cfg.from, ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
  notifier.smtp = { host: cfg.host, port: cfg.port };
  return notifier;
}
