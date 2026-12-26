// backend/evaluation/seller-risk/detection/later-changes.js — the frozen files that were changed after the held-out run (later-changes.json), and the proof that
// the changes make no difference to the findings, points and priorities of simulated sellers without answers of outside checks. The points, both reports and
// measure.js stay as they are: they describe the commit of the held-out run. A frozen file changed outside the list, or other findings, points or priorities,
// need a v2 with new seeds. A change of the present score alone, which is only a comparison, is listed with its cause (presentScoreChanges).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { priorityOf } from '../../../services/seller-risk/detection/priority.js';
import { COUNT, DEVELOPMENT_SEEDS, POINTS_FILE } from './measure.js';
import { SETTINGS, linkSellersOf, sellersOf } from './population.js';

const BACKEND = fileURLToPath(new URL('../../../', import.meta.url));
export const LATER = JSON.parse(readFileSync(new URL('./later-changes.json', import.meta.url), 'utf8'));
export const hashOf = (file) => createHash('sha256').update(readFileSync(path.join(BACKEND, file))).digest('hex');

/** @param {object} now, frozen: file -> hash
 *  @returns {string[]} the files that are neither as they were measured nor as the list has them, those of the added imports included */
export function unlisted(now, frozen, { list = LATER, hash = hashOf } = {}) {
  const isKnown = (file) => now[file] === frozen[file] || list.changes.some(c => c.file === file && c.measured === frozen[file] && c.now === now[file]);
  return [...Object.keys({ ...frozen, ...now }).filter(file => !isKnown(file)), ...list.imports.filter(i => hash(i.file) !== i.now).map(i => i.file)];
}

/** Everything that the figures are made of, one line for each seller of the development seeds: truth, present score, and in each setting the findings and what
 *  priorityOf makes of them (priority, sum, notes, points, answered). `withoutPresentScore`: the same lines without that score. Offline, some seconds. */
export async function digestOf() {
  const points = JSON.parse(readFileSync(POINTS_FILE, 'utf8')), sha = createHash('sha256'), shaWithout = createHash('sha256');
  let rows = 0;
  const add = (before, present, after) => {
    const start = rows++ === 0 ? '' : '\n';
    sha.update(`${start}${JSON.stringify([...before, ...present, ...after])}`);
    shaWithout.update(`${start}${JSON.stringify([...before, ...after])}`);
  };
  for (const seed of DEVELOPMENT_SEEDS) {
    for (const r of await sellersOf({ seed, count: COUNT })) add([seed, 's', r.sellerId, r.truth], [r.present], [SETTINGS.map(s => [r.findings[s], priorityOf(r.findings[s], points)])]);
    for (const r of await linkSellersOf({ seed })) add([seed, 'l', r.sellerId, r.truth], [], [r.findings, priorityOf(r.findings, points)]);
  }
  return { rows, sha256: sha.digest('hex'), withoutPresentScore: shaWithout.digest('hex') };
}
