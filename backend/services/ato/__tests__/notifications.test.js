// Plan ATO-3 rulings 13, 14 / R7, R8: templates carry no secrets or links; only @example.test recipients; every message is
// recorded; sends go through the retry queue and never block the caller (hung and failing transports); previous contact.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { renderNotification, NOTIFICATION_KINDS, RECOVERY_STEP_KEYS } from '../notifications/templates.js';
import { isAllowedRecipient } from '../notifications/recipients.js';
import { NotificationStore, notificationIdFor } from '../notifications/store.js';
import { smtpConfigFromEnv, createSmtpTransport } from '../notifications/transport.js';
import { SellerNotifier, runTagFor, NOTIFY_MAX_EVENT_AGE_MS } from '../notifications/notifier.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const at = (minAgo) => new Date(NOW - minAgo * 60e3).toISOString();
const identity = { sellerId: 'SLR-N1', email: 'slr-n1@example.test', phone: '+1-555-0101', bank: { token: 'btok_n1_00000001', last4: '4242' }, mfa: { enabled: true, method: 'sms' }, runId: 'SIM-3-N', simulated: true };
const LINKISH = /https?:|www\.|:\/\/|href|<a\b/i;
const SECRETISH = /btok_|password:|code:\s*\d|\b\d{6}\b/i;

function setup({ transport, queueConfig } = {}) {
  const db = fakeQueryDb();
  const sent = [];
  const t = transport ?? { send: vi.fn(async (m) => { sent.push(m); return { messageId: `<m${sent.length}@local>` }; }) };
  const notifier = new SellerNotifier({ store: new NotificationStore({ getDb: () => db }), transport: t, from: 'security@marketplace.example.test', clock: () => NOW, log: () => {}, queueConfig: { backoffMs: [5], attemptTimeoutMs: 50, ...queueConfig } });
  const rows = () => [...db.tables.get('seller_notifications')?.values() ?? []].map(r => r.data);
  return { db, sent, t, notifier, rows };
}

describe('templates', () => {
  it('every kind renders plain text with no link, URL or secret, and ends with the dashboard advice', () => {
    const ctx = { at: at(1), maskedAfter: 'x***@example.test', caseRef: 'CASE-ATO-0123456789AB', watch: true };
    for (const kind of NOTIFICATION_KINDS) {
      const steps = kind === 'recovery_step' ? RECOVERY_STEP_KEYS : [null];
      for (const step of steps) {
        const { subject, text } = renderNotification(kind, { ...ctx, step });
        expect(subject.length).toBeGreaterThan(5);
        expect(`${subject}\n${text}`).not.toMatch(LINKISH);
        expect(`${subject}\n${text}`).not.toMatch(SECRETISH);
        expect(text).toContain('seller dashboard');
      }
    }
    expect(() => renderNotification('recovery_step', { at: at(1), step: 'nope' })).toThrow();
    expect(() => renderNotification('wire_money', {})).toThrow();
  });
});

describe('recipients and config', () => {
  it('only @example.test addresses are allowed', () => {
    expect(isAllowedRecipient('slr-n1@example.test')).toBe(true);
    for (const bad of ['a@example.com', 'a@example.test.evil.com', 'a@sub.example.test', 'example.test', null, '', 'a b@example.test']) expect(isAllowedRecipient(bad)).toBe(false);
  });
  it('SMTP config defaults to 127.0.0.1:1025 and respects env', () => {
    expect(smtpConfigFromEnv({})).toEqual({ host: '127.0.0.1', port: 1025, from: 'security@marketplace.example.test' });
    expect(smtpConfigFromEnv({ SMTP_HOST: 'mailpit', SMTP_PORT: '2525', ATO_NOTIFY_FROM: 'sec@example.test' })).toEqual({ host: 'mailpit', port: 2525, from: 'sec@example.test' });
    expect(smtpConfigFromEnv({ SMTP_PORT: 'abc' }).port).toBe(1025);
  });
  it('the transport is nodemailer, created lazily without TLS for the local catcher', async () => {
    const sendMail = vi.fn(async () => ({ messageId: '<x@y>' }));
    const createTransport = vi.fn(() => ({ sendMail, close: () => {} }));
    const t = await createSmtpTransport({ host: '127.0.0.1', port: 1025, loadNodemailer: async () => ({ default: { createTransport } }) });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ host: '127.0.0.1', port: 1025, secure: false, ignoreTLS: true }));
    expect(await t.send({ to: 'a@example.test' })).toEqual({ messageId: '<x@y>' });
  });
});

describe('SellerNotifier', () => {
  it('identity events that happened send to the current address; an email change also to the previous one', async () => {
    const { notifier, sent, rows } = setup();
    notifier.onAuthEvent({ eventId: 'AEV-1', type: 'EMAIL_CHANGED', sellerId: 'SLR-N1', ts: at(2), change: { field: 'email', after: 'new.addr@example.test' }, runId: 'SIM-3-N', simulated: true }, { identityBefore: identity });
    expect(await notifier.drain({ timeoutMs: 1000 })).toBe('drained');
    expect(sent.map(m => m.to).sort()).toEqual(['new.addr@example.test', 'slr-n1@example.test']);
    for (const m of sent) {
      expect(m.text).not.toMatch(LINKISH);
      expect(m.text).not.toContain('new.addr@example.test');   // contact values are masked in the body
      expect(m.headers['X-Tags']).toContain(runTagFor('SIM-3-N'));
    }
    expect(rows().map(r => [r.recipientRole, r.status, r.kind]).sort()).toEqual([['current', 'SENT', 'email_changed'], ['previous', 'SENT', 'email_changed']]);
    expect(rows().every(r => !('text' in r) && r.runId === 'SIM-3-N' && r.simulated === true)).toBe(true);
  });

  it('new-device sign-in only for a device first seen; stale (> 1 h) and blocked events never send', async () => {
    const { notifier, sent } = setup();
    notifier.onAuthEvent({ eventId: 'AEV-2', type: 'LOGIN_SUCCESS', sellerId: 'SLR-N1', ts: at(1) }, { identityBefore: identity, deviceNew: false });
    notifier.onAuthEvent({ eventId: 'AEV-3', type: 'LOGIN_SUCCESS', sellerId: 'SLR-N1', ts: at(NOTIFY_MAX_EVENT_AGE_MS / 60e3 + 1) }, { identityBefore: identity, deviceNew: true });
    notifier.onAuthEvent({ eventId: 'AEV-4', type: 'BANK_CHANGED', sellerId: 'SLR-N1', ts: at(1), blocked: 'account_recovering', change: { field: 'bank', after: { token: 'btok_x_0000000', last4: '9999' } } }, { identityBefore: identity });
    notifier.onAuthEvent({ eventId: 'AEV-5', type: 'LOGIN_SUCCESS', sellerId: 'SLR-N1', ts: at(1) }, { identityBefore: identity, deviceNew: true });
    await notifier.drain({ timeoutMs: 1000 });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toMatch(/new sign-in/);
  });

  it('a recipient outside @example.test is rejected and recorded (REJECTED), never sent', async () => {
    const { notifier, t, rows } = setup();
    notifier.onRecovery({ kind: 'account_locked', sourceRef: 'CASE-ATO-0123456789AB:freeze', caseId: 'CASE-ATO-0123456789AB', identity: { ...identity, email: 'victim@gmail.com' }, at: at(0) });
    await notifier.drain({ timeoutMs: 1000 });
    await new Promise(r => setTimeout(r, 0));
    expect(t.send).not.toHaveBeenCalled();
    expect(rows()).toEqual([expect.objectContaining({ status: 'REJECTED', lastErrorCode: 'recipient_domain_rejected', caseId: 'CASE-ATO-0123456789AB' })]);
    expect(notifier.status().rejected).toBe(1);
  });

  it('a hung transport never blocks the caller; attempts time out, retry, then FAILED with the code', async () => {
    const { notifier, rows } = setup({ transport: { send: () => new Promise(() => {}) }, queueConfig: { maxAttempts: 2 } });
    const t0 = performance.now();
    notifier.onRecovery({ kind: 'account_locked', sourceRef: 'CASE-ATO-0123456789AB:freeze', caseId: 'CASE-ATO-0123456789AB', identity, at: at(0) });
    expect(performance.now() - t0).toBeLessThan(20);   // returned at once
    expect(await notifier.drain({ timeoutMs: 2000 })).toBe('drained');
    await new Promise(r => setTimeout(r, 5));
    expect(rows()).toEqual([expect.objectContaining({ status: 'FAILED', attempts: 2, lastErrorCode: 'delivery_timeout' })]);
    expect(notifier.status()).toMatchObject({ failed: 1, timeouts: 2, retried: 1 });
  });

  it('a failing transport retries and records FAILED; a later identical notification of a SENT row is never re-sent', async () => {
    let calls = 0;
    const flaky = { send: vi.fn(async () => { calls++; if (calls === 1) throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); return { messageId: '<ok@local>' }; }) };
    const { notifier, rows } = setup({ transport: flaky });
    const spec = { kind: 'recovery_step', step: 'reset', sourceRef: 'CASE-ATO-0123456789AB:reset', caseId: 'CASE-ATO-0123456789AB', identity, at: at(0) };
    notifier.onRecovery(spec);
    await notifier.drain({ timeoutMs: 1000 });
    expect(rows()).toEqual([expect.objectContaining({ status: 'SENT', attempts: 2, smtpMessageId: '<ok@local>' })]);
    notifier.onRecovery(spec);
    await notifier.drain({ timeoutMs: 1000 });
    expect(flaky.send).toHaveBeenCalledTimes(2);
    expect(notifier.status().skipped).toBe(1);
  });

  it('a full queue records DROPPED; a step-up notification is sent only through onStepUpIssued (no would-have path exists)', async () => {
    const { notifier, rows } = setup({ transport: { send: () => new Promise(() => {}) }, queueConfig: { maxQueued: 1, concurrency: 1, attemptTimeoutMs: 60000 } });
    notifier.onRecovery({ kind: 'recovery_step', step: 'reset', sourceRef: 'C:reset', caseId: null, identity, at: at(0) });
    notifier.onRecovery({ kind: 'recovery_step', step: 'release', sourceRef: 'C:release', caseId: null, identity, at: at(0) });
    await new Promise(r => setTimeout(r, 5));
    expect(rows().map(r => r.status).sort()).toEqual(['DROPPED', 'QUEUED']);
    notifier.stop();
    expect(typeof SellerNotifier.prototype.onStepUpIssued).toBe('function');
    expect(Object.getOwnPropertyNames(SellerNotifier.prototype).filter(n => /would|shadow/i.test(n))).toEqual([]);
  });

  it('notification ids are deterministic per (kind, source, recipient) and carry no address in clear', () => {
    const id = notificationIdFor('email_changed', 'AEV-1', 'slr-n1@example.test');
    expect(id).toMatch(/^NTF-[0-9a-f]{20}$/);
    expect(notificationIdFor('email_changed', 'AEV-1', 'slr-n1@example.test')).toBe(id);
  });

  it('F-S3: an explicit recipient snapshot for a recovery event wins over the current (attacker) address and never falls back', async () => {
    const { notifier, sent, rows, t } = setup();
    const attacker = { ...identity, email: 'attacker@example.test' };
    notifier.onRecovery({ kind: 'account_locked', sourceRef: 'CASE-ATO-0123456789AB:freeze', caseId: 'CASE-ATO-0123456789AB', identity: attacker, recipient: 'slr-n1@example.test', at: at(0) });
    notifier.onRecovery({ kind: 'recovery_step', step: 'reverify_failed', sourceRef: 'CASE-ATO-0123456789AB:reverify', caseId: 'CASE-ATO-0123456789AB', identity: attacker, contact: { email: 'slr-n1@example.test' }, at: at(0) });
    // a supplied but unusable snapshot must not fall back to the attacker address
    notifier.onRecovery({ kind: 'recovery_step', step: 'reset', sourceRef: 'CASE-ATO-0123456789AB:reset', caseId: 'CASE-ATO-0123456789AB', identity: attacker, recipient: null, at: at(0) });
    await notifier.drain({ timeoutMs: 1000 });
    await new Promise(r => setTimeout(r, 5));
    expect(sent.map(m => m.to)).toEqual(['slr-n1@example.test', 'slr-n1@example.test']);
    expect(t.send.mock.calls.some(([m]) => m.to === 'attacker@example.test')).toBe(false);
    expect(rows().every(r => r.recipient !== 'attacker@example.test')).toBe(true);
    expect(notifier.status().lastFailureCode).toBe('recipient_missing');
  });

  it('without a snapshot, recovery notifications still go to the identity email (post-rollback behaviour)', async () => {
    const { notifier, sent } = setup();
    notifier.onRecovery({ kind: 'recovery_complete', sourceRef: 'C:complete', caseId: null, identity, at: at(0) });
    await notifier.drain({ timeoutMs: 1000 });
    expect(sent.map(m => m.to)).toEqual(['slr-n1@example.test']);
  });
});

describe('fix round: guard, normalisation, masking, observability', () => {
  it('recipient guard rejects display names, lists, header injection, suffix domains and trailing newline', () => {
    for (const bad of ['Name <a@example.test>', 'a@example.test,b@example.test', 'a@example.test\r\nBcc: x@evil.com', 'a@example.test.evil.com', 'a@evilexample.test', 'a@example.test\n', ' a@example.test']) expect(isAllowedRecipient(bad)).toBe(false);
  });

  it('addresses are trimmed and lowercased before the guard and the id, so case cannot bypass dedup', async () => {
    const { notifier, sent } = setup();
    const spec = { kind: 'recovery_complete', sourceRef: 'C:complete', identity, at: at(0) };
    notifier.onRecovery({ ...spec, recipient: ' SLR-N1@Example.TEST ' });
    notifier.onRecovery({ ...spec, recipient: 'slr-n1@example.test' });
    await notifier.drain({ timeoutMs: 1000 });
    expect(sent.map(m => m.to)).toEqual(['slr-n1@example.test']);
    expect(notificationIdFor('email_changed', 'X', 'A@B.test')).toBe(notificationIdFor('email_changed', 'X', 'a@b.test'));
  });

  it('a REJECTED row never persists the raw foreign address', async () => {
    const { notifier, rows } = setup();
    notifier.onRecovery({ kind: 'account_locked', sourceRef: 'C:freeze', identity: { ...identity, email: 'victim@gmail.com' }, at: at(0) });
    await notifier.drain({ timeoutMs: 1000 });
    await new Promise(r => setTimeout(r, 0));
    const [row] = rows();
    expect(row.status).toBe('REJECTED');
    expect(row.recipient).toBe('v***@gmail.com');
    expect(JSON.stringify(row)).not.toContain('victim@gmail.com');
  });

  it('a missing supplied recipient is recorded (REJECTED, recipient null, recipient_missing) and counted', async () => {
    const { notifier, rows, t } = setup();
    notifier.onRecovery({ kind: 'recovery_step', step: 'reset', sourceRef: 'C:reset', caseId: 'C', identity, recipient: null, at: at(0) });
    await new Promise(r => setTimeout(r, 5));
    expect(t.send).not.toHaveBeenCalled();
    expect(rows()).toEqual([expect.objectContaining({ status: 'REJECTED', recipient: null, lastErrorCode: 'recipient_missing', caseId: 'C', sellerId: 'SLR-N1' })]);
    expect(notifier.status().rejected).toBe(1);
  });

  it('final fix Minor 4: while the identity is RECOVERING an identity event never notifies the current (possibly attacker) address', async () => {
    const { notifier, rows, t } = setup();
    const recovering = { ...identity, email: 'attacker.n1@example.test', state: 'RECOVERING', recoveryCaseId: 'CASE-ATO-0123456789AB' };
    notifier.onAuthEvent({ eventId: 'AEV-R1', type: 'LOGIN_SUCCESS', sellerId: 'SLR-N1', ts: at(1), runId: 'SIM-3-N', simulated: true }, { identityBefore: recovering, deviceNew: true });
    await notifier.drain({ timeoutMs: 1000 });
    await new Promise(r => setTimeout(r, 5));
    expect(t.send).not.toHaveBeenCalled();
    expect(rows()).toEqual([expect.objectContaining({ kind: 'new_device_sign_in', status: 'REJECTED', recipient: null, lastErrorCode: 'recipient_missing', caseId: 'CASE-ATO-0123456789AB', sellerId: 'SLR-N1', runId: 'SIM-3-N', simulated: true })]);
    expect(JSON.stringify(rows())).not.toContain('attacker.n1@');
  });

  it('templates: unknown mfa method renders as other; missing time has a fixed fallback', () => {
    const r = renderNotification('mfa_changed', { at: at(1), maskedAfter: 'evil<script>' });
    expect(r.text).toContain('other');
    expect(r.text).not.toContain('evil<script>');
    expect(renderNotification('mfa_changed', { at: at(1), maskedAfter: 'sms' }).text).toContain('sms');
    const t = renderNotification('account_locked', {}).text;
    expect(t).not.toMatch(/undefined|null/);
    expect(t).toContain('an unknown time');
  });
});
