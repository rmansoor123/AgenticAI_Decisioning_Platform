// backend/evaluation/safety/golden/media-ref.js
/** Golden media cases keep their bytes out of golden.jsonl: context.mediaRef names a committed fixture and the
 *  eval runner attaches it as context.media (the scan preparers' shape) for the vision judge. */
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const MEDIA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'media');
let fixtures = null;

export function loadMediaFixtures() {
  fixtures ??= JSON.parse(readFileSync(path.join(MEDIA_DIR, 'fixtures.json'), 'utf8'));
  return fixtures;
}

export function resolveMediaRef(context = {}) {
  if (!context || typeof context.mediaRef !== 'string') return context;
  const f = loadMediaFixtures()[context.mediaRef];
  if (!f) throw new Error(`unknown media fixture ${context.mediaRef}`);
  const bytes = readFileSync(path.join(MEDIA_DIR, 'files', f.file));
  const { mediaRef: _ref, ...rest } = context;
  return { ...rest, media: [{ mimeType: f.mimeType, dataUrl: `data:${f.mimeType};base64,${bytes.toString('base64')}` }] };
}
