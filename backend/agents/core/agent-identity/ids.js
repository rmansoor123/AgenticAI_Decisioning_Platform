// backend/agents/core/agent-identity/ids.js
/** Hash-derived identifiers (plan K1 ruling 2, 15). The body is 16 upper-case letters A-P (hex nibble 0-f -> A-P), so an id
 *  never carries a digit run and never names what it identifies beyond its prefix. Domain-neutral: callers choose prefixes. */
import { createHash, randomBytes } from 'crypto';

const LETTERS = 'ABCDEFGHIJKLMNOP';
export const PREFIX_RE = /^[A-Z]{2,4}-$/;
export const LETTER_ID_BODY = '[A-P]{16}';
export const toUpperLetters = (hex) => String(hex).toLowerCase().replace(/[0-9a-f]/g, (c) => LETTERS[parseInt(c, 16)]);

function assertPrefix(prefix) {
  if (!PREFIX_RE.test(String(prefix))) throw Object.assign(new Error('id_prefix_invalid'), { code: 'id_prefix_invalid' });
}
/** Deterministic id: prefix + 16 letters of sha256(material). Same material, same id (idempotent writes).
 *  Anything but a non-empty string is refused: coercing it would give distinct things one id. */
export function letterIdFor(prefix, material) {
  assertPrefix(prefix);
  if (typeof material !== 'string' || material === '') throw Object.assign(new Error('id_seed_invalid'), { code: 'id_seed_invalid' });
  return `${prefix}${toUpperLetters(createHash('sha256').update(material, 'utf8').digest('hex')).slice(0, 16)}`;
}
/** Random id (request and event ids): prefix + 16 letters of 8 random bytes. */
export function randomLetterId(prefix, rand = randomBytes) {
  assertPrefix(prefix);
  return `${prefix}${toUpperLetters(rand(8).toString('hex'))}`;
}
export const letterIdRe = (prefix) => { assertPrefix(prefix); return new RegExp(`^${prefix}${LETTER_ID_BODY}$`); };
