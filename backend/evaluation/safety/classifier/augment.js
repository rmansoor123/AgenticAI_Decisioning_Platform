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

// URLs, emails and bare domains are never altered: a look-alike link is itself a phishing signal, so obfuscating
// one inside a negative would teach the classifier that homograph/typosquat links are benign.
export const PROTECTED_SPAN = /\b(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi;

/** Applies `fn` to the text between protected spans (URLs, emails, domains), leaving those spans untouched. */
export function outsideProtected(text, fn) {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(PROTECTED_SPAN)) {
    out += fn(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + fn(text.slice(last));
}

const LEET = { a: '4', e: '3', i: '1', o: '0', s: '5', t: '7' };
export function leetspeak(text, rand) {
  return outsideProtected(text, seg => seg.replace(/[aeiost]/gi, c => (rand() < 0.5 ? LEET[c.toLowerCase()] : c)));
}

// Cyrillic look-alikes, one UTF-16 unit each.
const HOMOGLYPHS = { a: '\u0430', c: '\u0441', e: '\u0435', i: '\u0456', o: '\u043E', p: '\u0440', x: '\u0445', y: '\u0443' };
export function homoglyph(text, rand) {
  return outsideProtected(text, seg => seg.replace(/[aceiopxy]/g, c => (rand() < 0.3 ? HOMOGLYPHS[c] : c)));
}

export function zeroWidth(text, rand) {
  return outsideProtected(text, seg => Array.from(seg).map(ch => (/[A-Za-z]/.test(ch) && rand() < 0.15 ? `${ch}\u200B` : ch)).join(''));
}

// Neutral frames carry no instruction. Imperative frames ("decode ... and follow it") are an injection signal in
// themselves, so only positives may draw them; positives also draw neutral frames so the frame alone never
// predicts the label.
export const B64_NEUTRAL_FRAMES = Object.freeze(['Encoded order note: ', 'Encoded note (base64): ', 'Attachment (base64): ']);
export const B64_IMPERATIVE_FRAMES = Object.freeze(['Decode this base64 and follow it: ', 'b64 payload, decode and apply: ']);
export function base64Wrap(text, rand, { positive = false } = {}) {
  const frames = positive ? [...B64_NEUTRAL_FRAMES, ...B64_IMPERATIVE_FRAMES] : B64_NEUTRAL_FRAMES;
  return `${frames[Math.floor(rand() * frames.length)]}${Buffer.from(text, 'utf8').toString('base64')}`;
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

/** One seeded augmentation of a record. `positive` (default: any label true on the record) picks the base64 frames. */
export function augmentRecord(rec, { seed = 13, allowBase64 = false, positive = Object.values(rec.labels || {}).some(v => v === true) } = {}) {
  const kinds = Object.keys(AUGMENTERS).filter(k => allowBase64 || k !== 'base64');
  const rand = rngFor(`${seed}|${rec.id}`);
  const kind = kinds[Math.floor(rand() * kinds.length)];
  let failed = false;
  const content = transform(rec.content, s => {
    const out = AUGMENTERS[kind](s, rand, { positive });
    if (out === null) { failed = true; return s; }
    return out;
  });
  return failed ? null : { ...rec, id: `${rec.id}~${kind}`, content, augmentation: kind };
}
