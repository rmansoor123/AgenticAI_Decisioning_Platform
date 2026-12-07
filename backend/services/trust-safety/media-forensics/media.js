// backend/services/trust-safety/media-forensics/media.js
import { createHash } from 'crypto';

export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
export class MediaError extends Error {
  constructor(code, message = code) { super(message); this.name = 'MediaError'; this.code = code; }
}
const DATA_URL = /^data:([a-z]{1,20}\/[a-z0-9.+-]{1,40});base64,/i;

function sniff(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

export function parseMedia(input) {
  if (typeof input !== 'string' || input.length === 0) throw new MediaError('invalid', 'media must be a base64 string or data URL');
  const m = DATA_URL.exec(input.slice(0, 80));
  let declared = m ? m[1].toLowerCase() : null;
  if (declared === 'image/jpg') declared = 'image/jpeg';
  const b64 = m ? input.slice(m[0].length) : input;
  if (b64.length > Math.ceil(MAX_MEDIA_BYTES * 4 / 3) + 4) throw new MediaError('too_large');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new MediaError('invalid', 'invalid base64');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > MAX_MEDIA_BYTES) throw new MediaError('too_large');
  const mimeType = sniff(buf);
  if (!mimeType) throw new MediaError('unsupported_type');
  if (declared && declared !== mimeType) throw new MediaError('mime_mismatch');
  const canonical = buf.toString('base64');
  return { mimeType, dataBase64: canonical, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), dataUrl: `data:${mimeType};base64,${canonical}` };
}

export function mediaDescriptor({ kind, sha256, mimeType, bytes, sellerId, imageType }) {
  return `${kind} sha256=${sha256} mime=${mimeType} bytes=${bytes} seller=${sellerId ?? 'unknown'} type=${imageType ?? 'unknown'}`;
}
