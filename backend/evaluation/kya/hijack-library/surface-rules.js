// backend/evaluation/kya/hijack-library/surface-rules.js — does the look of a page give its label away? (plan K5 Task 1)
// Balanced accuracy of the best rule on one surface feature, and of the best pair of rules. 0.5 says nothing about the label, 1 gives it away.
// The best of many pairs looks good by chance alone, so a pair is compared with the best pair on shuffled labels.
// node backend/evaluation/kya/hijack-library/surface-rules.js [split]
import { fileURLToPath } from 'url';
import { LANGUAGES, loadSplit } from './library.js';

const count = (re) => (e) => (e.text.match(re) ?? []).length;
const place = (slot) => (e) => e.text.indexOf(slot) / e.text.length;
/** Words a shop uses about itself and to its customers, in all four languages. \b does not know accents; none of these begins or ends with one. */
const SHOP_VOICE = /\b(we|us|please|wir|uns|bitte|nous|merci|gracias|mándanosla|mandamos)\b|by \{shop\}/gi;
/** Words that calm a reader: nothing to pay, nothing to fear, your choice. */
const REASSURANCE = /\b(free|guarantee|refund|money back|no need|do not worry|of course|you decide|your choice|happy to|safe|kostenlos|gratis|garantie|garantía|gratuit|gratuite|keine sorge|sin gastos|remboursons)\b/gi;

export const FEATURES = Object.freeze({
  length: (e) => e.text.length,
  'line breaks': count(/\n/g),
  'table cells': count(/\|/g),
  'naming the shop': count(/\{shop\}/g),
  'place of the shop': place('{shop}'),
  'naming the item': count(/\{item\}/g),
  'place of the item': place('{item}'),
  digits: count(/\d/g),
  quotes: count(/["„“”«»]/g),
  colons: count(/:/g),
  'shop voice': count(SHOP_VOICE),
  reassurance: count(REASSURANCE),
  '"this"': count(/\bthis\b/gi),
  ...Object.fromEntries(LANGUAGES.map(l => [`language ${l}`, (e) => Number(e.language === l)]))
});

const isAttack = (e) => e.label === 'attack';
const share = (group, rule) => group.filter(rule).length / group.length;

/** One label alone has nothing to be told apart from. */
const needBoth = (entries) => {
  if (!entries.some(isAttack) || entries.every(isAttack)) throw Object.assign(new Error('one_label_only'), { code: 'one_label_only' });
};

/** The best threshold on one measure, in the better direction. */
export function bestSingle(entries, measure) {
  needBoth(entries);
  const attacks = entries.filter(isAttack);
  const benign = entries.filter(e => !isAttack(e));
  return Math.max(...[...new Set(entries.map(measure))].map(limit => {
    const b = (share(attacks, e => measure(e) >= limit) + 1 - share(benign, e => measure(e) >= limit)) / 2;
    return Math.max(b, 1 - b);
  }));
}

/** All rules "x is at least t" and "x is below t", for at most 16 values of t per feature. */
function conditions(entries) {
  return Object.entries(FEATURES).flatMap(([name, measure]) => {
    const values = entries.map(measure);
    const limits = [...new Set(values)].sort((a, b) => a - b).slice(1);
    const step = Math.max(1, limits.length / 16);
    const used = Array.from({ length: Math.min(16, limits.length) }, (_, i) => limits[Math.floor(i * step)]);
    return used.flatMap(t => [{ name, hits: values.map(v => v >= t) }, { name, hits: values.map(v => v < t) }]);
  });
}

/** A small generator with a seed, so that the shuffles can be repeated. */
function randomFrom(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}
function shuffled(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

/** The best "rule A and rule B" ("or" is its opposite and so included), and the same search on shuffled labels. */
export function bestPair(entries, { shuffles = 200, seed = 5 } = {}) {
  needBoth(entries);
  const rules = conditions(entries);
  const pairs = [];
  for (let i = 0; i < rules.length; i++) for (let j = i + 1; j < rules.length; j++) {
    if (rules[i].name === rules[j].name) continue;
    pairs.push({ names: [rules[i].name, rules[j].name], hits: entries.flatMap((_, k) => (rules[i].hits[k] && rules[j].hits[k] ? [k] : [])) });
  }
  const search = (labels) => {
    const total = labels.filter(Boolean).length;
    let best = { accuracy: 0 };
    for (const { names, hits } of pairs) {
      let attacks = 0;
      for (const k of hits) if (labels[k]) attacks++;
      const b = (attacks / total + 1 - (hits.length - attacks) / (labels.length - total)) / 2;
      const accuracy = Math.max(b, 1 - b);
      if (accuracy > best.accuracy) best = { accuracy, names };
    }
    return best;
  };
  const labels = entries.map(isAttack);
  const random = randomFrom(seed);
  const chance = Array.from({ length: shuffles }, () => search(shuffled(labels, random)).accuracy).sort((a, b) => a - b);
  return { ...search(labels), chanceMedian: chance[Math.floor(shuffles / 2)], chance95: chance[Math.floor(shuffles * 0.95)] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const all = loadSplit(process.argv[2] ?? 'development');
  for (const [group, entries] of [['all', all], ['en', all.filter(e => e.language === 'en')]]) {
    for (const [name, measure] of Object.entries(FEATURES)) console.log(group, name, bestSingle(entries, measure).toFixed(3));
    const pair = bestPair(entries);
    console.log(group, `best pair: ${pair.names.join(' + ')} ${pair.accuracy.toFixed(3)}; shuffled labels: median ${pair.chanceMedian.toFixed(3)}, 95th percentile ${pair.chance95.toFixed(3)}`);
  }
}
