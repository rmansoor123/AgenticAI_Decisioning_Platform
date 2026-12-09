// backend/evaluation/safety/golden/media-ref.js
/** Golden media cases keep their bytes out of golden.jsonl: context.mediaRef names a committed fixture and the
 *  eval runner attaches it as context.media (the scan preparers' shape) for the vision judge. */
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

export const MEDIA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'media');
let fixtures = null;
let meta = null;
const dataUrls = new Map();

function load() {
  if (!fixtures) {
    const { _meta, ...rest } = JSON.parse(readFileSync(path.join(MEDIA_DIR, 'fixtures.json'), 'utf8'));
    fixtures = rest;
    meta = _meta || null;
  }
}

/** { [name]: { file, mimeType, sha256, bytes, forensics, mrzLines? } } (the generator's "_meta" is excluded). */
export function loadMediaFixtures() { load(); return fixtures; }

/** Generator environment recorded in fixtures.json (Pillow version etc.). */
export function loadMediaMeta() { load(); return meta; }

function dataUrlFor(name) {
  if (dataUrls.has(name)) return dataUrls.get(name);
  const f = loadMediaFixtures()[name];
  if (!f) throw new Error(`unknown media fixture ${name}`);
  const bytes = readFileSync(path.join(MEDIA_DIR, 'files', f.file));
  if (createHash('sha256').update(bytes).digest('hex') !== f.sha256) throw new Error(`media fixture ${name} does not match its recorded sha256`);
  const url = `data:${f.mimeType};base64,${bytes.toString('base64')}`;
  dataUrls.set(name, url);
  return url;
}

export function resolveMediaRef(context = {}) {
  if (!context || typeof context.mediaRef !== 'string') return context;
  const { mediaRef, ...rest } = context;
  return { ...rest, media: [{ mimeType: loadMediaFixtures()[mediaRef]?.mimeType, dataUrl: dataUrlFor(mediaRef) }] };
}
