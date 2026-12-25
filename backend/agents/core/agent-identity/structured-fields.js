// backend/agents/core/agent-identity/structured-fields.js
/** The strict RFC 8941 subset the K1 headers use (plan K1 ruling 3). Each parser returns { ok, code, value }: a code from
 *  reason-codes.js on any deviation, never an exception, never a partial value. Only canonical serialisations parse. */
import { SIGNATURE_LABEL, PARAM_ORDER } from './signature-base.js';

const LABEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MEMBER_RE = /^([a-z][a-z0-9_-]{0,31})=(.*)$/s;
const INNER_LIST_RE = /^\(((?:"[^"\\\s]+"(?: "[^"\\\s]+")*)?)\)((?:;[a-z][a-z0-9_-]*=(?:0|[1-9][0-9]{0,14}|"[^"\\]*"))*)$/;   // no zero-padded integers
const PARAM_RE = /;([a-z][a-z0-9_-]*)=(0|[1-9][0-9]{0,14}|"[^"\\]*")/g;
const BYTES_RE = /^:([A-Za-z0-9+/]+={0,2}):$/;

/** Split a dictionary value on top-level commas (outside strings and parentheses). */
export function splitTopLevel(value) {
  const out = [];
  let depth = 0; let quoted = false; let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted) { if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { out.push(value.slice(start, i).trim()); start = i + 1; }
  }
  out.push(value.slice(start).trim());
  return out;
}

const fail = (code) => ({ ok: false, code, value: null });

/** `sig1=("@method" ...);created=..;expires=..;nonce="..";keyid="..";alg=".."` -> { label, components, params, paramsValue }. */
export function parseSignatureInput(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return fail('signature_input_malformed');
  const members = splitTopLevel(value);
  if (members.length !== 1) return fail('multiple_signatures');
  const m = MEMBER_RE.exec(members[0]);
  if (!m || members[0] !== value || !LABEL_RE.test(m[1])) return fail('signature_input_malformed');   // no padding
  if (m[1] !== SIGNATURE_LABEL) return fail('signature_label_mismatch');
  const inner = INNER_LIST_RE.exec(m[2]);
  if (!inner) return fail('signature_input_malformed');
  const components = inner[1] ? inner[1].split(' ').map(s => s.slice(1, -1)) : [];
  const params = {};
  const order = [];
  for (const [, name, raw] of inner[2].matchAll(PARAM_RE)) {
    if (Object.hasOwn(params, name)) return fail('signature_params_duplicate');
    params[name] = raw.startsWith('"') ? raw.slice(1, -1) : Number(raw);
    order.push(name);
  }
  if (order.some(n => !PARAM_ORDER.includes(n))) return fail('signature_params_unknown');
  if (PARAM_ORDER.some(n => !Object.hasOwn(params, n))) return fail('signature_params_missing');
  if (order.join(',') !== PARAM_ORDER.join(',')) return fail('signature_input_malformed');
  if (!Number.isSafeInteger(params.created) || !Number.isSafeInteger(params.expires)) return fail('signature_input_malformed');
  if (typeof params.nonce !== 'string' || typeof params.keyid !== 'string' || typeof params.alg !== 'string') return fail('signature_input_malformed');
  return { ok: true, code: null, value: { label: m[1], components, params, paramsValue: m[2] } };
}

/** `sig1=:<base64 of 64 bytes>:` -> Buffer. */
export function parseSignatureHeader(value, expectedLabel = SIGNATURE_LABEL) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return fail('signature_malformed');
  const members = splitTopLevel(value);
  if (members.length !== 1) return fail('multiple_signatures');
  const m = MEMBER_RE.exec(members[0]);
  if (!m || members[0] !== value) return fail('signature_malformed');
  if (m[1] !== expectedLabel) return fail('signature_label_mismatch');
  const b = BYTES_RE.exec(m[2]);
  if (!b) return fail('signature_malformed');
  const bytes = Buffer.from(b[1], 'base64');
  if (bytes.length !== 64 || bytes.toString('base64') !== b[1]) return fail('signature_malformed');
  return { ok: true, code: null, value: bytes };
}

/** `sha-256=:<base64 of 32 bytes>:` only (RFC 9530); any other or additional algorithm is refused. */
export function parseContentDigest(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return fail('content_digest_unsupported');
  const members = splitTopLevel(value);
  if (members.length !== 1) return fail('content_digest_unsupported');
  const m = /^sha-256=(.*)$/.exec(members[0]);
  if (!m || members[0] !== value) return fail('content_digest_unsupported');
  const b = BYTES_RE.exec(m[1]);
  if (!b) return fail('content_digest_unsupported');
  const bytes = Buffer.from(b[1], 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== b[1]) return fail('content_digest_unsupported');
  return { ok: true, code: null, value: bytes };
}
