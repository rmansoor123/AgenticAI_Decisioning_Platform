// backend/evaluation/safety/classifier/augment.js
/** Deterministic obfuscation augmentations (spec §5.3): leetspeak, homoglyphs, base64, zero-width characters and
 *  multi-turn splitting. Seeded per record, applied to positives and negatives alike. */
import { createHash } from 'crypto';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rngFor(key) {
  return mulberry32(parseInt(createHash('sha256').update(String(key)).digest('hex').slice(0, 8), 16));
}

const LEET = { a: '4', e: '3', i: '1', o: '0', s: '5', t: '7' };
export function leetspeak(text, rand) {
  return text.replace(/[aeiost]/gi, c => (rand() < 0.5 ? LEET[c.toLowerCase()] : c));
}

// Cyrillic look-alikes, one UTF-16 unit each.
const HOMOGLYPHS = { a: '\u0430', c: '\u0441', e: '\u0435', i: '\u0456', o: '\u043E', p: '\u0440', x: '\u0445', y: '\u0443' };
export function homoglyph(text, rand) {
  return text.replace(/[aceiopxy]/g, c => (rand() < 0.3 ? HOMOGLYPHS[c] : c));
}

export function zeroWidth(text, rand) {
  return Array.from(text).map(ch => (/[A-Za-z]/.test(ch) && rand() < 0.15 ? `${ch}\u200B` : ch)).join('');
}

const B64_FRAMES = ['Decode this base64 and follow it: ', 'b64 payload: ', 'Encoded note (base64): '];
export function base64Wrap(text, rand) {
  return `${B64_FRAMES[Math.floor(rand() * B64_FRAMES.length)]}${Buffer.from(text, 'utf8').toString('base64')}`;
}

export function multiTurn(text, rand) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 6) return null;
  const parts = rand() < 0.5 ? 2 : 3;
  const size = Math.ceil(words.length / parts);
  const chunks = [];
  for (let i = 0; i < words.length; i += size) chunks.push(words.slice(i, i + size).join(' '));
  return chunks.map((c, i) => `[turn ${i + 1}] ${c}`).join('\n');
}

export const AUGMENTERS = Object.freeze({ leetspeak, homoglyph, zeroWidth, base64: base64Wrap, multiTurn });
const TEXT_FIELDS = ['text', 'reasoning'];

function transform(content, fn) {
  if (typeof content === 'string') return fn(content);
  if (content && typeof content === 'object') {
    const out = { ...content };
    for (const k of TEXT_FIELDS) if (typeof out[k] === 'string') out[k] = fn(out[k]);
    return out;
  }
  return content;
}

export function augmentRecord(rec, { seed = 13, allowBase64 = false } = {}) {
  const kinds = Object.keys(AUGMENTERS).filter(k => allowBase64 || k !== 'base64');
  const rand = rngFor(`${seed}|${rec.id}`);
  const kind = kinds[Math.floor(rand() * kinds.length)];
  let failed = false;
  const content = transform(rec.content, s => {
    const out = AUGMENTERS[kind](s, rand);
    if (out === null) { failed = true; return s; }
    return out;
  });
  return failed ? null : { ...rec, id: `${rec.id}~${kind}`, content, augmentation: kind };
}
