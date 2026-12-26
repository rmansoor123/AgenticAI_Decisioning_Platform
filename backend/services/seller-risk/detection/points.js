// backend/services/seller-risk/detection/points.js — the frozen points of the review priority (plan S3 Task 3), checked when they are read: a file that is
// missing, damaged or not the measured one gives an error with a code and never a priority. The hash is that of the file, as it stands in the reports of
// both measurements. The hashes of the code inside the file belong to the measurement and are not looked at here.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertPoints, VERSION } from './priority.js';

const FILE = new URL('./points-v1.json', import.meta.url);
export const POINTS_HASH = '08983fb0a8da5d7d44d4b97884bed899c67b3084ed5e0bad4946d39da1ceb4ba';

const fault = (code) => Object.assign(new Error(code), { code });

/** @returns {{ version: string, points: object, limits: { high: number, low: number|null } }} throws `points_unreadable`, `points_changed` or `points_invalid` */
export function readPoints({ file = FILE, hash = POINTS_HASH } = {}) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { throw fault('points_unreadable'); }
  if (createHash('sha256').update(text).digest('hex') !== hash) throw fault('points_changed');
  let read;
  try { read = JSON.parse(text); } catch { throw fault('points_unreadable'); }
  if (read?.version !== VERSION) throw fault('points_invalid');
  assertPoints(read);
  return Object.freeze({ version: read.version, points: Object.freeze({ ...read.points }), limits: Object.freeze({ ...read.limits }) });
}

let held = null;
/** Read once. After a failure the next one asks again. */
export const pointsNow = () => (held ??= readPoints());
