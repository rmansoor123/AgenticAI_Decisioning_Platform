// backend/services/seller-risk/verification/names.js — is the stated name the one on the document (seller verification Task 1)? Pure.
// false is a finding against a person, true lets them pass. So false needs a clearly different name, true the same surname and first
// name, and everything between (short forms, initials, spellings, half of a double surname, another script) is null: a person looks.
import { isReference, namesPerson, toPlainLatin } from '../../../agents/tools/person-name.js';

const MAX_NAME = 200;
const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof']);
const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv']);
/** Alone they say nothing about whether two surnames are alike. */
const PARTICLES = new Set(['de', 'del', 'della', 'la', 'las', 'los', 'le', 'da', 'das', 'do', 'dos', 'di', 'du', 'van', 'von', 'der', 'den', 'ter', 'al', 'el', 'bin', 'ibn', 'ben', 'y', 'e', 'st']);
const SHORT_FORMS = [
  ['robert', 'bob', 'bobby', 'rob'], ['william', 'bill', 'billy', 'will', 'liam'], ['richard', 'dick', 'rick'], ['james', 'jim', 'jimmy'], ['john', 'jack', 'johnny'], ['margaret', 'peggy', 'meg', 'maggie'],
  ['elizabeth', 'liz', 'beth', 'betty', 'lisa', 'eliza'], ['catherine', 'katherine', 'kathryn', 'kate', 'katie', 'cathy', 'kathy'], ['michael', 'mike', 'mick'], ['edward', 'ted', 'ed', 'ned'], ['charles', 'chuck', 'charlie'],
  ['henry', 'harry', 'hank'], ['anthony', 'tony'], ['theodore', 'ted'], ['alexander', 'sasha', 'sandy'], ['joseph', 'joe', 'jose', 'pepe'], ['francisco', 'paco', 'pancho'], ['mary', 'molly', 'polly'], ['susan', 'sue'], ['patricia', 'patty', 'trish'],
];

/** German and Scandinavian letters have two plain spellings: MULLER and MUELLER. */
const LONG = { ä: 'ae', ö: 'oe', ü: 'ue', ø: 'oe', å: 'aa' };
const long = (name) => name.normalize('NFC').toLowerCase().replace(/[äöüøå]/g, c => LONG[c]);
const wordsOf = (name) => (toPlainLatin(name) ?? '').toLowerCase().replace(/['.]/g, '').split(/[^a-z]+/).filter(Boolean);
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
/** An initial, or a spelling that differs by a letter or, in long names, two. */
function isNear(a, b) {
  if (a.length === 1 || b.length === 1) return a[0] === b[0];
  const size = Math.max(a.length, b.length);
  return size >= 4 && distance(a, b) <= (size >= 7 ? 2 : 1);
}
const isNearGiven = (a, b) => isNear(a, b) || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) || SHORT_FORMS.some(f => f.includes(a) && f.includes(b));

/** The words without the surname, which has to stand at the beginning or at the end; null when it does not. */
function withoutSurname(words, last) {
  const surname = last.join('');
  for (let n = 1; n <= words.length; n++) {
    if (words.slice(-n).join('') === surname) return words.slice(0, -n);
    if (words.slice(0, n).join('') === surname) return words.slice(n);
  }
  return null;
}

function sameGiven(stated, given) {
  if (stated.length === 0) return null;
  if (stated.join('') === given.join('')) return true;
  if (stated[0] !== given[0]) return isNearGiven(stated[0], given[0]) || given.includes(stated[0]) || stated.includes(given[0]) ? null : false;
  // the first name is the same; a middle name may be missing or shortened on one side, but not be another one
  const [few, many] = [stated.slice(1), given.slice(1)].sort((a, b) => a.length - b.length);
  return few.every(w => many.some(m => m === w || ((w.length === 1 || m.length === 1) && m[0] === w[0]))) ? true : null;
}

function compare(all, first, last) {
  const plain = (words) => words.filter(w => !TITLES.has(w) && !SUFFIXES.has(w));
  const suffixOf = (words) => words.find(w => SUFFIXES.has(w));
  const [words, given, surname] = [all, first, last].map(plain);
  if (words.length < 2 || given.length === 0 || surname.length === 0) return null;
  const [mine, theirs] = [suffixOf(all), suffixOf([...first, ...last])];
  if (mine && theirs && mine !== theirs) return null;   // father and son
  const rest = withoutSurname(words, surname);
  if (rest !== null) return sameGiven(rest, given);
  const telling = surname.filter(w => !PARTICLES.has(w));
  const isAlike = (w) => telling.length === 0 || telling.some(l => l === w || isNear(l, w));
  if (words.some(isAlike) || isNear(words.at(-1), surname.join(''))) return null;
  return words.every(w => given.includes(w)) ? null : false;   // only given names stated: no surname to compare
}

/** A name in one piece: the last word is taken as the surname. */
function partsOf(verified) {
  if (typeof verified !== 'string') return verified ?? {};
  const words = verified.trim().split(/\s+/);
  return { firstName: words.slice(0, -1).join(' '), lastName: words.at(-1) };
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
