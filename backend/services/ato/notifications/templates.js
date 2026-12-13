// backend/services/ato/notifications/templates.js
/** Seller security notification templates (plan ATO-3 rulings 13, 21; spec §8). Plain text only: no URL or link, no
 *  secret, no IP or device detail. Contact values arrive already masked (mask.js). Every message ends with the same advice
 *  to review the account in the dashboard (never a link that acts on the account). Versioned: ato-notify-v1. */
export const NOTIFY_TEMPLATE_VERSION = 'ato-notify-v1';
export const NOTIFICATION_KINDS = Object.freeze(['new_device_sign_in', 'email_changed', 'phone_changed', 'mfa_changed', 'bank_changed', 'step_up_issued', 'account_locked', 'recovery_step', 'recovery_complete']);
const STEP_TEXT = Object.freeze({
  reverify_passed: 'Your identity was verified.',
  reverify_failed: 'An identity verification attempt for your account did not succeed. Your account stays protected.',
  reset: 'Your password and two-step verification were reset. You will set new ones at your next sign-in.',
  rollback: 'Changes made to your account during the incident were reviewed and reversed where needed.',
  release: 'Held payouts were released to the payout account on file.'
});
export const RECOVERY_STEP_KEYS = Object.freeze(Object.keys(STEP_TEXT));
const FIELD_TEXT = Object.freeze({ email_changed: 'email address', phone_changed: 'phone number', mfa_changed: 'two-step verification method', bank_changed: 'payout bank account' });
const FOOTER = 'If you did not expect this message, review your account security in your seller dashboard. We will never ask for your password or a verification code by email.';
const when = (iso) => (typeof iso === 'string' && iso.length >= 16 ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : 'an unknown time');
const KNOWN_MFA = Object.freeze(['totp', 'sms', 'push']);
const bad = (code) => Object.assign(new Error(code), { code });

export function renderNotification(kind, ctx = {}) {
  switch (kind) {
    case 'new_device_sign_in':
      return { subject: 'Security alert: new sign-in to your seller account', text: `We noticed a sign-in to your seller account from a device we had not seen before, at ${when(ctx.at)}.\n\nIf this was you, no action is needed.\n\n${FOOTER}` };
    case 'email_changed': case 'phone_changed': case 'mfa_changed': case 'bank_changed': {
      const what = FIELD_TEXT[kind];
      const shown = kind === 'mfa_changed' && ctx.maskedAfter ? (KNOWN_MFA.includes(ctx.maskedAfter) ? ctx.maskedAfter : 'other') : ctx.maskedAfter;
      const now = shown ? ` It is now ${shown}.` : '';
      const previous = ctx.recipientRole === 'previous' ? ' You are receiving this at the previous address on file.' : '';
      return { subject: `Security alert: your ${what} was changed`, text: `The ${what} on your seller account was changed at ${when(ctx.at)}.${now}${previous}\n\n${FOOTER}` };
    }
    case 'step_up_issued':
      return { subject: 'Security check requested on your seller account', text: `We asked for an extra verification step on your seller account at ${when(ctx.at)} to keep it safe.\n\n${FOOTER}` };
    case 'account_locked':
      return { subject: 'Your seller account is temporarily locked', text: `We temporarily locked your seller account at ${when(ctx.at)} while our team secures it. Payouts are held and account changes are paused until the review is complete.${ctx.caseRef ? ` Case reference: ${ctx.caseRef}.` : ''}\n\n${FOOTER}` };
    case 'recovery_step': {
      const t = STEP_TEXT[ctx.step];
      if (!t) throw bad('unknown_recovery_step');
      return { subject: 'Update on the security review of your seller account', text: `${t} (${when(ctx.at)})\n\n${FOOTER}` };
    }
    case 'recovery_complete':
      return { subject: 'Your seller account is restored', text: `The security review of your seller account is complete and the account is unlocked (${when(ctx.at)}).${ctx.watch ? ' For the next 14 days we will ask for extra verification on sensitive changes.' : ''}\n\n${FOOTER}` };
    default:
      throw bad('unknown_notification_kind');
  }
}
