// backend/services/trust-safety/messaging/errors.js
/** Typed messaging errors. The message text is safe to show to API callers. */
export class MessagingError extends Error {
  constructor(code, status, message = code) {
    super(message);
    this.name = 'MessagingError';
    this.code = code;
    this.status = status;
  }
}
