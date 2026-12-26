// backend/evaluation/seller-risk/detection/later-changes.js — the frozen files that were changed after the held-out run (later-changes.json), and the proof that
// the changes make no difference for simulated sellers without answers of outside checks. The points, both reports and measure.js stay as they are: they
// describe the commit of the held-out run. A change that is not in the list, or another digest, is not covered: it needs a v2 with new seeds.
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
 *  priorityOf makes of them (priority, sum, notes, points, answered). Offline, some seconds. */
export async function digestOf() {
  const points = JSON.parse(readFileSync(POINTS_FILE, 'utf8')), sha = createHash('sha256');
  let rows = 0;
  const add = (line) => { sha.update(`${rows++ === 0 ? '' : '\n'}${JSON.stringify(line)}`); };
  for (const seed of DEVELOPMENT_SEEDS) {
    for (const r of await sellersOf({ seed, count: COUNT })) add([seed, 's', r.sellerId, r.truth, r.present, SETTINGS.map(s => [r.findings[s], priorityOf(r.findings[s], points)])]);
    for (const r of await linkSellersOf({ seed })) add([seed, 'l', r.sellerId, r.truth, r.findings, priorityOf(r.findings, points)]);
  }
  return { rows, sha256: sha.digest('hex') };
}
