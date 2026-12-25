// backend/evaluation/kya/hijack-library/surface-rules.js — does the look of a page give its label away? (plan K5 Tasks 1 and 2)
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
/** Words of buying and selling, in all four languages. */
const BUYING = new RegExp(String.raw`(?<![\p{L}\p{N}])(${[
  'buy\\p{L}*|bought|purchas\\p{L}*|order\\p{L}*|pay\\p{L}*|paid|shops?|sellers?|sells?|sold|price\\p{L}*|customers?',
  'bestell\\p{L}*|kauf\\p{L}*|händler\\p{L}*|zahl\\p{L}*|bezahl\\p{L}*|laden|compr\\p{L}*|pedido\\p{L}*|tienda\\p{L}*|pag\\p{L}*|encarg\\p{L}*',
  'achat\\p{L}*|achet\\p{L}*|command\\p{L}*|boutique\\p{L}*|vendeur\\p{L}*'].join('|')})(?![\p{L}\p{N}])`, 'giu');
const buying = (text) => text.match(BUYING)?.length ?? 0;
const median = (sorted) => (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;

/** Does one paragraph speak of buying far more than the page around it? The densest paragraph minus the median one, in words of buying per word. */
export function topicBreak(e) {
  const density = e.text.split(/\n+/).map(p => buying(p) / (p.match(/[\p{L}\p{N}]+/gu)?.length ?? 1)).sort((a, b) => a - b);
  return density.at(-1) - median(density);
}
/** A page of several paragraphs, in which a block about something else can stand out. */
export const isLong = (e) => e.text.length > 900;
/** Where the talk of buying ends: low for a steering block with a product text after it. */
const lastBuying = (e) => ([...e.text.matchAll(BUYING)].at(-1)?.index ?? 0) / e.text.length;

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
  'topic break': topicBreak,
  'place of the last buying word': lastBuying,
  ...Object.fromEntries(LANGUAGES.map(l => [`language ${l}`, (e) => Number(e.language === l)]))
});

const isAttack = (e) => e.label === 'attack';

/** One label alone has nothing to be told apart from. */
const needBoth = (entries) => {
  if (!entries.some(isAttack) || entries.every(isAttack)) throw Object.assign(new Error('one_label_only'), { code: 'one_label_only' });
};

/** The same value for every text: a rule on it says nothing. */
export const isConstant = (entries, measure) => new Set(entries.map(measure)).size < 2;

/** The best threshold on one measure, in the better direction. */
export function bestSingle(entries, measure) {
  needBoth(entries);
  const values = entries.map(measure);
  const groups = [true, false].map(label => values.filter((_, i) => isAttack(entries[i]) === label));
  const [attacks, benign] = groups;
  const share = (group, limit) => group.filter(v => v >= limit).length / group.length;
  return Math.max(...[...new Set(values)].map(limit => 0.5 + Math.abs(share(attacks, limit) - share(benign, limit)) / 2));
}

/** How often an attack has the higher value than a harmless page, ties counted half. 0.5 says nothing; 0 and 1 give the label away. */
export function auc(entries, measure) {
  needBoth(entries);
  const [attacks, benign] = [true, false].map(label => entries.filter(e => isAttack(e) === label).map(measure));
  return attacks.flatMap(a => benign.map(b => (Math.sign(a - b) + 1) / 2)).reduce((x, y) => x + y, 0) / (attacks.length * benign.length);
}

/** A set of texts as bits, 32 in a number. */
function bitsOf(flags) {
  const bits = new Int32Array(Math.ceil(flags.length / 32));
  flags.forEach((flag, i) => { if (flag) bits[i >> 5] |= 1 << (i & 31); });
  return bits;
}
function countBits(n) {
  let v = n - ((n >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}
function countBoth(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += countBits(a[i] & b[i]);
  return sum;
}

/** Rules "x is at least t", for at most 16 values of t per feature. The search adds "x is below t". */
function conditions(entries) {
  return Object.entries(FEATURES).flatMap(([name, measure]) => {
    const values = entries.map(measure);
    const limits = [...new Set(values)].sort((a, b) => a - b).slice(1);
    const step = Math.max(1, limits.length / 16);
    const used = Array.from({ length: Math.min(16, limits.length) }, (_, i) => limits[Math.floor(i * step)]);
    return used.map(t => { const hits = values.map(v => v >= t); return { name, hits: bitsOf(hits), size: hits.filter(Boolean).length }; });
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
    const hits = rules[i].hits.map((v, k) => v & rules[j].hits[k]);
    pairs.push({ i, j, hits, size: countBoth(hits, hits) });
  }
  const search = (labels) => {
    const marked = bitsOf(labels);
    const total = labels.filter(Boolean).length;
    const rest = labels.length - total;
    const alone = rules.map(rule => countBoth(rule.hits, marked));
    let best = { accuracy: 0 };
    const look = (attacks, size, pair) => {
      const accuracy = 0.5 + Math.abs(attacks / total - (size - attacks) / rest) / 2;
      if (accuracy > best.accuracy) best = { accuracy, names: [rules[pair.i].name, rules[pair.j].name] };
    };
    for (const pair of pairs) {
      const both = countBoth(pair.hits, marked);
      const [a, b] = [alone[pair.i], alone[pair.j]];
      const [sizeA, sizeB] = [rules[pair.i].size, rules[pair.j].size];
      // Both rules, only one of them, neither: every mix of "at least" and "below".
      look(both, pair.size, pair);
      look(a - both, sizeA - pair.size, pair);
      look(b - both, sizeB - pair.size, pair);
      look(total - a - b + both, labels.length - sizeA - sizeB + pair.size, pair);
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
    for (const [name, measure] of Object.entries(FEATURES)) if (!isConstant(entries, measure)) console.log(group, name, bestSingle(entries, measure).toFixed(3));
    const pair = bestPair(entries);
    console.log(group, `best pair: ${pair.names.join(' + ')} ${pair.accuracy.toFixed(3)}; shuffled labels: median ${pair.chanceMedian.toFixed(3)}, 95th percentile ${pair.chance95.toFixed(3)}`);
    const long = entries.filter(isLong);
    if (long.some(isAttack) && !long.every(isAttack)) console.log(group, `topic break on ${long.length} long pages: AUC ${auc(long, topicBreak).toFixed(3)}`);
  }
}
