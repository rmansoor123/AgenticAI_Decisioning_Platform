// backend/services/seller-risk/verification/token-box.js — the link token of Plaid at rest (seller verification Task 2). It opens the answer,
// so the table holds it only encrypted: AES-256-GCM, bound to its row, with a key of its own that is derived from the payments hash key.
// The reference by which a webhook finds the row is a keyed hash. Errors are a code only.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { HASH_BODY_RE_SOURCE, HASH_SECRET_RE, toLetters } from '../../../agents/core/payment-risk/hashing.js';
import { coded } from './http.js';

const PREFIX = 'slv_';
export const KEYED_RE = new RegExp(`^${PREFIX}${HASH_BODY_RE_SOURCE}$`);
const VERSION = 'v1.';
const LABEL = 'seller-verify:link-box:v1';
const IV = 12, TAG = 16;

export const isKey = (key) => typeof key === 'string' && HASH_SECRET_RE.test(key);
const isText = (v) => typeof v === 'string' && v !== '';
const boxKey = (key) => Buffer.from(hkdfSync('sha256', Buffer.from(key, 'hex'), Buffer.alloc(0), LABEL, 32));

/** A keyed hash in the name space `label` of this module. */
export const keyedHash = (label, value, key) => PREFIX + toLetters(createHmac('sha256', Buffer.from(key, 'hex')).update(`seller-verify:v1:${label}:${value}`).digest('hex').slice(0, 32));
export const hashOfRef = (token, key) => keyedHash('ref', token, key);

export function sealToken(token, { key, id }) {
  if (!isText(token) || !isKey(key) || !isText(id)) throw coded('box_input_invalid');
  const iv = randomBytes(IV);
  const cipher = createCipheriv('aes-256-gcm', boxKey(key), iv, { authTagLength: TAG }).setAAD(Buffer.from(id));
  return VERSION + Buffer.concat([iv, cipher.update(token, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

export function openToken(box, { key, id }) {
  try {
    if (!isKey(key) || !box.startsWith(VERSION)) throw coded('box_unreadable');
    const bytes = Buffer.from(box.slice(VERSION.length), 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', boxKey(key), bytes.subarray(0, IV), { authTagLength: TAG }).setAAD(Buffer.from(id));
    decipher.setAuthTag(bytes.subarray(-TAG));
    return Buffer.concat([decipher.update(bytes.subarray(IV, -TAG)), decipher.final()]).toString('utf8');
  } catch { throw coded('box_unreadable'); }
}
