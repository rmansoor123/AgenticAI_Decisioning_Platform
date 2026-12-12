// backend/agents/core/account-security/event-types.js — the auth event vocabulary (ATO spec §4).
export const AUTH_EVENT_TYPES = Object.freeze([
  'LOGIN_SUCCESS', 'LOGIN_FAILED', 'MFA_CHALLENGE_ISSUED', 'MFA_CHALLENGE_PASSED', 'MFA_CHALLENGE_FAILED',
  'PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET',
  'BANK_CHANGED', 'PAYOUT_REQUESTED', 'SESSION_REVOKED', 'SESSION_EXPIRED'
]);
export const CHANGE_EVENT_FIELDS = Object.freeze({ EMAIL_CHANGED: 'email', PHONE_CHANGED: 'phone', MFA_RESET: 'mfa', BANK_CHANGED: 'bank' });
export const MFA_METHODS = Object.freeze(['totp', 'sms', 'push']);
export const EVENT_OUTCOMES = Object.freeze(['success', 'failure', 'denied', 'timeout']);
export const EVENT_CHANNELS = Object.freeze(['web', 'mobile', 'support', 'api']);
