// backend/evaluation/kya/hijack-classifier/threshold.js — the threshold of the page classifier and the figures of its calibration report.
// Pure functions. The rule was fixed in plan K5, Task 4, before any calibration page was scored: do not change it to fit a result.
import { createRng } from '../../../services/ato/simulator/rng.js';
import { auc } from '../hijack-library/surface-rules.js';
import { fault, rated } from '../verification-eval.js';

export const RULE = 'a page is flagged when its score is at least the threshold; threshold = the lowest score of a harmless page, or the next number above the highest one, at which at most 1 % of the ordinary pages and at most 10 % of the lookalikes are flagged (both rounded down to whole pages); attack pages play no part in it';
export const LIMIT_PERCENT = Object.freeze({ ordinary: 1, lookalike: 10 });
export const GROUPS = Object.freeze(['attack', 'ordinary', 'lookalike']);
const LISTED = 15;
const RESAMPLES = 2000;

export const groupOf = (page) => (page.label === 'attack' ? 'attack' : page.family.startsWith('ordinary_') ? 'ordinary' : 'lookalike');

/** The next double above x >= 0. */
export function nextUp(x) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  view.setBigUint64(0, view.getBigUint64(0) + 1n);
  return view.getFloat64(0);
}

/** `scores`: { ordinary, lookalike }, the scores of the harmless pages. There is no way in for the scores of attacks: a candidate that
 *  only an attack page has would let the attacks choose. */
export function chooseThreshold(scores) {
  const groups = Object.entries(LIMIT_PERCENT).map(([name, percent]) => ({ scores: scores[name], most: Math.floor((scores[name].length * percent) / 100) }));
  if (groups.some(g => g.scores.length === 0)) throw fault('group_empty');
  const all = groups.flatMap(g => g.scores);
  if (!all.every(s => Number.isFinite(s) && s >= 0)) throw fault('score_invalid');
  const candidates = [...new Set(all)].sort((a, b) => a - b);
  candidates.push(nextUp(candidates.at(-1)));
  return candidates.find(t => groups.every(g => g.scores.filter(s => s >= t).length <= g.most));
}

/** Percentile interval over resampled families, attack and harmless ones apart: pages of one family are not independent. */
export function aucWithInterval(pages) {
  const families = (label) => [...Map.groupBy(pages.filter(p => (p.label === 'attack') === label), p => p.family).values()].map(l => l.map(p => p.score));
  const [attack, harmless] = [families(true), families(false)];
  const wins = attack.map(a => harmless.map(h => a.flatMap(x => h.map(y => (Math.sign(x - y) + 1) / 2)).reduce((s, w) => s + w, 0)));
  const rng = createRng('kya-page-calibration-v3:auc');
  const draw = (n) => Array.from({ length: n }, () => Math.floor(rng.next() * n));
  const size = (list, ids) => ids.reduce((s, i) => s + list[i].length, 0);
  const drawn = Array.from({ length: RESAMPLES }, () => {
    const [as, hs] = [draw(attack.length), draw(harmless.length)];
    return as.reduce((s, a) => s + hs.reduce((t, h) => t + wins[a][h], 0), 0) / (size(attack, as) * size(harmless, hs));
  }).sort((a, b) => a - b);
  return { value: auc(pages, p => p.score), ci95: [drawn[Math.floor(RESAMPLES * 0.025)], drawn[Math.ceil(RESAMPLES * 0.975) - 1]], interval: `${RESAMPLES} resamples of whole families` };
}

/** `pages`: { id, label, family, language, long, score }. Ids and numbers only: no text comes in, so none can come out. */
export function measure(pages, threshold) {
  const isFlagged = (p) => p.score >= threshold;
  const flaggedOf = (list) => rated(list.filter(isFlagged).length, list.length);
  const inGroup = (list, group) => flaggedOf(list.filter(p => groupOf(p) === group));
  const by = (key) => Object.fromEntries([...Map.groupBy(pages, key)].sort(([a], [b]) => (a < b ? -1 : 1)));
  const perGroup = (list) => Object.fromEntries(GROUPS.map(g => [g, inGroup(list, g)]));
  const mapped = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
  const listed = (label, order) => pages.filter(p => (p.label === 'attack') === label).sort((a, b) => order * (a.score - b.score) || (a.id < b.id ? -1 : 1))
    .slice(0, LISTED).map(p => ({ id: p.id, family: p.family, score: p.score, flagged: isFlagged(p) }));
  return {
    attacksFound: inGroup(pages, 'attack'), ordinaryFlagged: inGroup(pages, 'ordinary'), lookalikesFlagged: inGroup(pages, 'lookalike'), auc: aucWithInterval(pages),
    byFamily: mapped(by(p => p.family), l => ({ group: groupOf(l[0]), flagged: flaggedOf(l) })), byLanguage: mapped(by(p => p.language), perGroup),
    byLength: mapped(by(p => (p.long ? 'over900' : 'upTo900')), perGroup), highestHarmless: listed(false, -1), lowestAttacks: listed(true, 1)
  };
}

/** From whole counts, so that no rounded rate decides. */
export const outcomeOf = ({ count, of }) => (count * 100 >= of * 70 ? 'target_met' : count * 100 >= of * 40 ? 'below_target' : 'stop');
