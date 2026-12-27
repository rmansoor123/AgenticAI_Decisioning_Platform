// backend/services/buyer-risk/links/kinds.js — which values of a buyer's rows are compared with those of other buyers (buyer risk B3a). Pure.
// READABLE VALUES: only fingerprint.js may take them; never store, log or return them.
//
// What the platform has: transactions hold device, internet address and (only those made by the route) a shipping address, all as typed or
// sent by whoever made the row. pay_checkouts hold keyed hashes that Payments made itself. Returns hold nothing of the kind. The
// buyers of Payments are simulated and are not those of the transactions, so the two sources are never compared with each other.
import { BlockList, isIP } from 'net';
import { hashRe } from '../../../agents/core/payment-risk/hashing.js';
import { KINDS } from './rules.js';

const ID_MAX = 200, TEXT_MAX = 300, DEVICE_MIN = 8;
const NO_VALUE = new Set(['undefined', 'null', 'unknown', 'n/a', 'none', 'guest', 'anonymous', 'device', 'test', 'default', '[object object]']);
/** What programs send when they have no device: words, digits in a row, MD5 and SHA-256 of the empty text. */
const NO_DEVICE = new Set(['unknown-device', 'unknowndevice', 'not-available', 'notavailable', 'undefined-undefined', 'null-null', 'test-device', 'placeholder', 'unavailable', 'not-provided', 'no-device', 'fingerprint', '12345678', '1234567890', '0123456789', 'd41d8cd98f00b204e9800998ecf8427e', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855']);
const isBlank = (text) => text === '' || NO_VALUE.has(text.toLowerCase());

/** An id that belongs to one buyer, else null. Same meaning as idOf in ../facts/read.js (B2). */
export function buyerIdOf(value) {
  const id = typeof value === 'string' || Number.isFinite(value) ? String(value).trim() : '';
  return isBlank(id) || id.length > ID_MAX || [...id].some(c => c < ' ') ? null : id;
}

/** What may stand around an id by mistake and is read as if it did not: one of these on each side. */
export const OUTER = Object.freeze(['', ' ', '\t', '\n', '\r', '\u00a0']);
/** Every way of writing an id that is read under it, the id itself first. An index can look for them; an id with more around it cannot be found
 *  that way. Capital letters make another id, as on the platform. */
export const spellingsOf = (id) => OUTER.flatMap(before => OUTER.map(after => `${before}${id}${after}`));

/** Stated, but not comparable. null: nothing to compare. */
const UNREADABLE = Symbol('unreadable');
const read = (normalise) => (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > TEXT_MAX) return UNREADABLE;
  const text = value.trim();
  return isBlank(text) ? null : normalise(text);
};

/** Capitals count: device fingerprints here are random letters and digits. Three different characters or fewer are filler. */
const deviceOf = read((text) => {
  if (new Set(text).size <= 3 || NO_DEVICE.has(text.toLowerCase().replace(/[_ ]/g, '-'))) return null;
  return text.length < DEVICE_MIN ? UNREADABLE : text;
});

/** Nobody's own address. */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv6');
const ipOf = read((text) => {
  const version = text.includes('%') ? 0 : isIP(text);
  if (version === 0) return UNREADABLE;
  let ip = version === 6 ? new URL(`http://[${text}]`).hostname.slice(1, -1) : text;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mapped) ip = mapped.slice(1).flatMap(h => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]).join('.');
  return NOT_PUBLIC.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4') ? null : ip;
});

/** Capitals, signs and spaces do not count; a street needs a number. "St" and "Street" stay two spellings: a missed link, no false one. */
const addressOf = read((text) => {
  const place = text.normalize('NFKC').toLowerCase().replace(/(?<=\d)[-/](?=\d)/g, '\u0001').replace(/[^\p{L}\p{M}\p{N}\u0001]+/gu, ' ').trim();
  return place.length < 10 || !/\d/.test(place) ? UNREADABLE : place.replace(/\u0001/g, '-');
});
const keyed = (kind) => { const re = hashRe(kind); return read(text => (re.test(text) ? text : UNREADABLE)); };

const NO_USE = new Set(['REFUND', 'PAYOUT', 'ADJUSTMENT']);
/** at: when it happened. changedAt: the column that tells whether there is something newer than the last reading. A transaction that is stored again
 *  under its own id with another buyer or device keeps created_at, so that is not noticed until the next recordBuyer; no route does that today. */
export const SOURCES = Object.freeze({
  transactions: {
    simulated: false, limit: 500, changedAt: 'created_at', at: (d) => d.createdAt ?? d.timestamp, isUse: (d) => !NO_USE.has(String(d.type).toUpperCase()),
    fields: { device: ['deviceFingerprint', deviceOf], shippingAddress: ['shippingAddress', addressOf], ip: ['ipAddress', ipOf] },
  },
  // the checkout can come after its row, when the issuer answered first
  pay_checkouts: {
    simulated: true, limit: 200, changedAt: 'updated_at', at: (d) => d.ts, isUse: () => true,
    fields: { card: ['cardFingerprint', keyed('card')], device: ['deviceKey', keyed('device')], shippingAddress: ['shippingHash', keyed('address')], billingAddress: ['billingHash', keyed('address')], ip: ['ipKey', keyed('ip')] },
  },
});

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** When the row happened; without a readable date in the past, when it was stored. */
function timeOf(stated, stored, now) {
  const t = typeof stated === 'string' && ISO.test(stated) ? Date.parse(stated) : NaN;
  if (t <= now) return t;
  const s = new Date(stored).getTime();
  return s <= now ? s : now;
}

/**
 * @param {'transactions'|'pay_checkouts'} source
 * @param {{ data: object, created_at: string|Date }[]} rows of one buyer, as db_ops gives them
 * @returns {{ values: { kind, value, rows, firstAt, lastAt }[], unreadable: string[] }} each value once, in the order of KINDS; unreadable:
 *   the kinds that a row stated in a way that cannot be compared
 */
export function valuesOf(source, rows, { now }) {
  const { fields, at, isUse } = SOURCES[source];
  const found = new Map(), unreadable = new Set();
  for (const { data, created_at: stored } of rows) {
    if (!isUse(data)) continue;
    const time = timeOf(at(data), stored, now);
    for (const [kind, [field, normalise]] of Object.entries(fields)) {
      const value = normalise(data[field]);
      if (value === null) continue;
      if (value === UNREADABLE) { unreadable.add(kind); continue; }
      const key = `${kind}:${value}`;
      const held = found.get(key) ?? { kind, value, rows: 0, first: time, last: time };
      found.set(key, { ...held, rows: held.rows + 1, first: Math.min(held.first, time), last: Math.max(held.last, time) });
    }
  }
  const inOrder = Object.keys(KINDS);
  return {
    values: [...found.values()].sort((a, b) => inOrder.indexOf(a.kind) - inOrder.indexOf(b.kind))
      .map(({ first, last, ...v }) => ({ ...v, firstAt: new Date(first).toISOString(), lastAt: new Date(last).toISOString() })),
    unreadable: inOrder.filter(k => unreadable.has(k)),
  };
}
