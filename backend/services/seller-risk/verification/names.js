// backend/services/seller-risk/verification/names.js — is the stated name the one on the document (seller verification Task 1)? Pure.
// false is a finding against a person, true lets them pass. true needs the same surname and first name. false needs names that are
// clearly unrelated: a list of short forms is never complete, so everything that is alike in any way is null, and a person looks.
import { isReference, namesPerson, toPlainLatin } from '../../../agents/tools/person-name.js';
import { isShortForm, isSurnameSpelling } from './name-variants.js';

const MAX_NAME = 200;
const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof']);
const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv']);
/** "First name unknown" and the like, as offices write it. */
const NOT_STATED = new Set(['fnu', 'lnu', 'nfn', 'nln', 'xxx', 'xxxx', 'unknown']);
/** Alone they say nothing about whether two surnames are alike. */
const PARTICLES = new Set(['de', 'del', 'dela', 'della', 'la', 'las', 'los', 'le', 'da', 'das', 'do', 'dos', 'di', 'du', 'van', 'von', 'der', 'den', 'ter', 'al', 'el', 'bin', 'ibn', 'ben', 'abu', 'y', 'e', 'st']);
/** Le is a surname too: a particle counts when nothing else is there. */
const withoutParticles = (words) => (words.some(w => !PARTICLES.has(w)) ? words.filter(w => !PARTICLES.has(w)) : words);
const JOINED_PARTICLE = /^(?:al|el|delas|delos|dela|della|del|de|las|la|vander|vanden|van|von|bin|ibn|abu|da|dos|di|du|mac|mc|o)(?=.{3})/;

/** German and Scandinavian letters have two plain spellings: MULLER and MUELLER. */
const LONG = { ä: 'ae', ö: 'oe', ü: 'ue', ø: 'oe', å: 'aa' };
const long = (name) => name.normalize('NFC').toLowerCase().replace(/[äöüøå]/g, c => LONG[c]);
export const wordsOf = (name) => (toPlainLatin(name) ?? '').toLowerCase().replace(/['.]/g, '').split(/[^a-z]+/).filter(Boolean);
const spellings = (name) => [name, long(name)].map(wordsOf);
const isUsable = (name) => typeof name === 'string' && name.length <= MAX_NAME && namesPerson(name, null) && !isReference(name) && toPlainLatin(name) !== null;

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
/** One letter for what is written differently from country to country: Iurii and Yuri, Carl and Karl, Filip and Philip. */
const sound = (w) => w.replace(/^[ij](?=[aeou])/, 'y').replace(/^kh/, 'h').replace(/ph/g, 'f').replace(/[cq]/g, 'k').replace(/w/g, 'v').replace(/[zx]/g, 's').replace(/j/g, 'y').replace(/i[iy]/g, 'i');
const contains = (a, b) => (a.length < b.length ? contains(b, a) : a.startsWith(b) || (b.length >= 3 && a.includes(b)));
/** A spelling that differs by a letter or, in long names, two. */
const isNear = (a, b) => { const size = Math.max(a.length, b.length); return size >= 4 && distance(a, b) <= (size >= 7 ? 2 : 1); };

function isAlikeGiven(a, b) {
  const [x, y] = [sound(a), sound(b)];
  return x[0] === y[0] || contains(a, b) || contains(x, y) || isNear(x, y) || (Math.max(a.length, b.length) <= 3 && distance(a, b) <= 1) || isShortForm(a, b);
}
function isAlikeSurname(a, b) {
  if (a.length === 1 || b.length === 1) return a[0] === b[0];
  const pairs = [[a, b], [a.replace(JOINED_PARTICLE, ''), b.replace(JOINED_PARTICLE, '')], [sound(a), sound(b)]];
  return isSurnameSpelling(a, b) || pairs.some(([x, y]) => x === y || contains(x, y) || isNear(x, y) || (Math.max(x.length, y.length) <= 3 && x[0] === y[0]));
}

/** The words without the surname, which has to stand at the beginning or at the end; null when it does not. */
function withoutSurname(words, last) {
  const surname = last.join('');
  for (let n = 1; n <= words.length; n++) {
    if (words.slice(-n).join('') === surname) return words.slice(0, -n);
    if (words.slice(0, n).join('') === surname) return words.slice(n);
  }
  return null;
}

/** The surname is the same: what do the other names say? */
function sameGiven(stated, given) {
  if (stated.length === 0) return null;
  if (stated.join('') === given.join('')) return true;
  if (stated[0] !== given[0]) return [...stated, stated.join('')].some(s => [...given, given.join('')].some(g => isAlikeGiven(s, g))) ? null : false;
  // the first name is the same; a middle name may be missing or shortened on one side, but not be another one
  const [few, many] = [stated.slice(1), given.slice(1)].sort((a, b) => a.length - b.length);
  return few.every(w => many.some(m => m === w || ((w.length === 1 || m.length === 1) && m[0] === w[0]))) ? true : null;
}

/** The surname is not there as it is on the document: is it another one? The stated words that are given names of the document are not it. */
function otherSurname(words, given, surname) {
  const telling = withoutParticles(surname), left = withoutParticles(words.filter(w => !given.includes(w)));
  const candidates = left.some(w => w.length > 1) ? left.filter(w => w.length > 1) : left;
  if (candidates.length === 0) return null;
  return [...candidates, candidates.join('')].some(w => [...telling, surname.join('')].some(l => isAlikeSurname(w, l))) ? null : false;
}

function compare(all, first, last) {
  const plain = (words) => words.filter(w => !TITLES.has(w) && !SUFFIXES.has(w) && !NOT_STATED.has(w));
  const suffixOf = (words) => words.find(w => SUFFIXES.has(w));
  const [words, given, surname] = [all, first, last].map(plain);
  if (words.length < 2 || given.length === 0 || surname.length === 0) return null;
  const [mine, theirs] = [suffixOf(all), suffixOf([...first, ...last])];
  if (mine && theirs && mine !== theirs) return null;   // father and son
  const rest = withoutSurname(words, surname);
  return rest !== null ? sameGiven(rest, given) : otherSurname(words, given, surname);
}

/** A name in one piece: the last word is taken as the surname, with the suffix behind it ("Smith Jr."). */
function partsOf(verified) {
  if (typeof verified !== 'string') return verified ?? {};
  const words = verified.trim().split(/\s+/);
  const n = words.length > 2 && SUFFIXES.has(wordsOf(words.at(-1)).join('')) ? 2 : 1;
  return { firstName: words.slice(0, -n).join(' '), lastName: words.slice(-n).join(' ') };
}

/**
 * @param {string} stated as typed, in any order of first name and surname
 * @param {string | { firstName: string, lastName: string }} verified as the provider read it
 * @returns {boolean|null} null: cannot be compared, or in doubt
 */
export function samePersonName(stated, verified) {
  const { firstName, lastName } = partsOf(verified);
  if (![stated, firstName, lastName].every(isUsable)) return null;
  const answers = spellings(stated).flatMap(words => spellings(firstName).flatMap(first => spellings(lastName).map(last => compare(words, first, last))));
  return answers.includes(true) ? true : answers.includes(null) ? null : false;
}
