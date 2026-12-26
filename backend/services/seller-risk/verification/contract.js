// backend/services/seller-risk/verification/contract.js — what an adapter for outside verification gives back (seller verification
// Task 1), and the small checks that every adapter shares.
//
//   { name, check, live,
//     start(request) -> { providerRef, url, expiresAt }       rejects with an error that has a code only
//     verifyWebhook({ headers, rawBody, now }) -> { providerRef, eventId } | null
//                                                              null: not signed by the provider. providerRef null: signed, but about something else.
//                                                              Rejects with key_unavailable when the signature could not be checked now.
//     fetchResult(providerRef, stated) -> answer               never rejects
//     close(providerRef), forget(providerRef) -> { ok, code }  never reject; close: the seller can no longer try, forget: the provider deletes }
//
// answer: { state: 'pending'|'done'|'failed', outcome, reason, facts, live, code, retry, cleanup }
//   code     why it failed; retry: whether asking again can help
//   cleanup  null, or the code of what could not be deleted at the provider; it stands beside the answer and does not change it
import { checkResult, unknownResult } from '../checks/result.js';
import { coded } from './http.js';

/** One whole fetchResult, removal included: shorter than the two minutes for which a request is claimed. */
export const READ_LIMIT_MS = 90_000;

const CHECKED_AT = '2000-01-01T00:00:00.000Z';   // only for the trial in answered()
const isCode = (v) => typeof v === 'string' && /^[a-z_]{3,40}$/.test(v);
const make = (fields) => Object.freeze({ state: 'done', outcome: null, reason: null, facts: Object.freeze({}), live: false, code: null, retry: false, cleanup: null, ...fields });

const resultOf = ({ outcome, reason, facts, live }, { check, source, checkedAt }) => (outcome === 'unknown'
  ? unknownResult(check, reason, { source, checkedAt, facts, simulated: !live })
  : checkResult({ check, outcome, reason, basis: 'provider', source, simulated: !live, checkedAt, facts }));
/** A test answer is about nobody: it neither confirms nor contradicts, and what it said is not kept. */
const asTold = (answer) => (answer.live === true ? answer : { ...answer, outcome: 'unknown', reason: 'simulated_source', facts: {}, live: false });

/** A final answer. Throws check_result_invalid for whatever checks/result.js would refuse. */
export function answered(check, { outcome, reason, facts = {}, live, cleanup = null }) {
  const trial = { check, source: 'trial', checkedAt: CHECKED_AT };
  resultOf({ outcome, reason, facts, live: true }, trial);
  const told = asTold({ outcome, reason, facts, live });
  return make({ ...told, facts: Object.freeze({ ...told.facts }), cleanup });
}
export const pending = ({ live }) => make({ state: 'pending', live: live === true });
/** Nothing was learned about the seller. */
export const failed = (code, { live, retry = true, cleanup = null }) => make({ state: 'failed', outcome: 'unknown', reason: 'unavailable', live: live === true, code: isCode(code) ? code : 'failed', retry, cleanup });

/** The check result of an answer, null while it is pending. */
export function toCheckResult(answer, { check, source, checkedAt }) {
  if (answer.state === 'pending') return null;
  return resultOf(answer.state === 'done' ? asTold(answer) : answer, { check, source, checkedAt });
}

/** Runs a deletion; the outcome is a code, never an error. */
export async function attempt(run) {
  try { await run(); return { ok: true, code: null }; } catch (error) { return { ok: false, code: isCode(error?.code) ? error.code : 'failed' }; }
}

/** https, and with `domain` on it or below it. */
export function isHttps(value, domain = null) {
  let url;
  try { url = new URL(value); } catch { return false; }
  return typeof value === 'string' && url.protocol === 'https:' && !url.username && !url.password && (domain === null || url.hostname === domain || url.hostname.endsWith(`.${domain}`));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** What leaves the platform at the start: a random UUID (never a seller id) and an address to return to. A simulated seller is never sent;
 *  `simulated` has to say false, so that a forgotten field does not send one. */
export function checkedRequest(request) {
  const { reference, simulated, returnUrl = null } = request ?? {};
  if (simulated !== false) throw coded('simulated_seller');
  if (typeof reference !== 'string' || !UUID.test(reference)) throw coded('reference_invalid');
  if (returnUrl !== null && !isHttps(returnUrl)) throw coded('return_url_invalid');
  return { reference, returnUrl };
}

/** Signed at most 5 minutes ago; one minute ahead for clocks that differ. */
export const isFresh = (seconds, nowMs) => Number.isSafeInteger(seconds) && nowMs - seconds * 1000 <= 300_000 && seconds * 1000 - nowMs <= 60_000;
/** The body as it was sent; one that was parsed already cannot be checked. */
export const bytesOf = (rawBody) => (Buffer.isBuffer(rawBody) ? rawBody : typeof rawBody === 'string' ? Buffer.from(rawBody) : null);
export function parseObject(bytes) {
  try { const v = JSON.parse(bytes.toString('utf8')); return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}
