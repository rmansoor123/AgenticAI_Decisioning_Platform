// backend/agents/core/safety/governance/canonical-json.js
/**
 * Canonical JSON for hash chains (plan e ruling 3). Object keys sorted by UTF-16 code units (Array.prototype.sort
 * default), undefined object members dropped (undefined array items become null, like JSON.stringify), no whitespace,
 * strings and numbers serialised by JSON.stringify (ECMAScript), non-finite numbers rejected. For the value domain the
 * audit log stores (strings, integers, booleans, null, arrays, plain objects) this equals RFC 8785 (JCS).
 */
import { createHash } from 'crypto';

export function canonicalJson(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(value);
    case 'string': return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v === undefined ? null : v)).join(',')}]`;
      const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
      return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    default: throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
  }
}

export const sha256Hex = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
