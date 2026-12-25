// backend/services/kya/shapes.js — what a stored value may look like (plan K3 Task 1): small predicates a store puts together
// per field, so that a value is allowed by its shape and never merely not recognised as a raw one.
import { REASON_CODE_RE } from '../../agents/core/agent-identity/reason-codes.js';
import { isIsoTs } from '../../agents/core/account-security/fields.js';

const VERSION_RE = /^(?=.{1,48}$)[a-z][a-z0-9]*(-[a-z0-9]+)*-v\d{1,3}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const matches = (re) => (v) => typeof v === 'string' && re.test(v);
export const oneOf = (list) => (v) => list.includes(v);
export const isBool = (v) => typeof v === 'boolean';
export const numberIn = (min, max) => (v) => Number.isFinite(v) && v >= min && v <= max;
export const wholeUpTo = (max) => (v) => Number.isSafeInteger(v) && v >= 0 && v <= max;
export const isCode = matches(REASON_CODE_RE);
export const isVersion = matches(VERSION_RE);
export const isTime = (v) => isIsoTs(v);
export const listOf = (item) => (v) => Array.isArray(v) && v.every(x => item(x));
/** An object with no other keys than these; a sub-field may be absent or null. */
export const objectOf = (shape) => (v) => isObject(v)
  && Object.entries(v).every(([k, x]) => Object.hasOwn(shape, k) && (x === null || shape[k](x)));
/** The same, with every sub-field of one shape. */
export const recordOf = (keys, item) => objectOf(Object.fromEntries(keys.map(k => [k, item])));
