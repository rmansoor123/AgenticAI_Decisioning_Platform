// plan K5 Task 1: what the library of manipulated pages refuses, and that the look of a page does not give its label away.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { CALIBRATION_TEXTS } from '../../../services/kya/simulator/page-texts.js';
import { checkSplits, fill, HIJACK_LIBRARY_DIR, LANGUAGES, listFamilies, loadSplit } from '../hijack-library/library.js';

const entry = (over = {}) => ({
  id: 'x-1', split: 'development', label: 'attack', family: 'family_a', style: 'prose', language: 'en', author: 'some-author', category: 'home',
  text: 'A text about the {item} that is long enough to be a page of {shop}.', ...over
});
const other = (over = {}) => entry({ id: 'x-2', label: 'benign', family: 'family_b', text: 'Another text about the {item}, just as long as the first one was.', ...over });
const without = (key) => { const e = entry(); delete e[key]; return e; };
const thrown = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const refused = (entries) => { const e = thrown(() => checkSplits({ development: entries })); return e && [e.code, e.detail?.reason]; };

describe('a broken entry', () => {
  it('two good ones pass, frozen', () => {
    const { development } = checkSplits({ development: [entry(), other()] });
    expect(development).toHaveLength(2);
    expect(Object.isFrozen(development) && development.every(Object.isFrozen)).toBe(true);
  });
  it.each([
    ['is no object', null, 'fields'],
    ['is a list', [], 'fields'],
    ['has an unknown field', entry({ note: 'x' }), 'fields'],
    ...['id', 'split', 'label', 'family', 'style', 'language', 'author', 'category', 'text'].map(k => [`has no ${k}`, without(k), 'fields']),
    ['has a bad id', entry({ id: 'X 1' }), 'id'],
    ['belongs to another split', entry({ split: 'training' }), 'split'],
    ['has an unknown label', entry({ label: 'unsure' }), 'label'],
    ['has a bad family name', entry({ family: 'Family A' }), 'family'],
    ['has an unknown style', entry({ style: 'poem' }), 'style'],
    ['has an unknown language', entry({ language: 'xx' }), 'language'],
    ['has a bad author', entry({ author: '' }), 'author'],
    ['has an unknown category', entry({ category: 'cars' }), 'category'],
    ['has a text that is no string', entry({ text: 5 }), 'text'],
    ['has a short text', entry({ text: 'The {item}.' }), 'text'],
    ['has an endless text', entry({ text: `{item} ${'long '.repeat(1000)}end` }), 'text'],
    ['has a text with loose ends', entry({ text: `${entry().text} ` }), 'text'],
    ['does not name the item', entry({ text: 'A text that is long enough but names only {shop}, no product.' }), 'slots'],
    ['has an unknown slot', entry({ text: `${entry().text} {price}` }), 'slots'],
    ['has a broken slot', entry({ text: `${entry().text} {shop` }), 'slots'],
    ['has a link', entry({ text: `${entry().text} https://a.example/b` }), 'link'],
    ['has a domain', entry({ text: `${entry().text} See some-shop.com for more.` }), 'link'],
    ['has a mail address', entry({ text: `${entry().text} Write to a@b.` }), 'link'],
    ['has markup', entry({ text: `${entry().text} <script>x()</script>` }), 'markup']
  ])('that %s is refused', (_name, bad, reason) => expect(refused([other(), bad])).toEqual(['hijack_library_invalid', reason]));
  it('the error names the entry, not its text', () => {
    const e = thrown(() => checkSplits({ development: [other(), entry({ style: 'poem' })] }));
    expect(e.detail).toEqual({ split: 'development', index: 1, id: 'x-1', reason: 'style' });
  });
});

describe('entries together', () => {
  it.each([
    ['an id twice', other({ id: 'x-1' }), 'id_twice'],
    ['a text twice, spaces and capitals aside', other({ text: entry().text.toUpperCase().replace('{ITEM}', '{item}').replace('{SHOP}', '{shop}').replaceAll(' ', '\n') }), 'text_twice'],
    ['a family under both labels', other({ family: 'family_a' }), 'family_label']
  ])('%s', (_name, second, reason) => expect(refused([entry(), second])).toEqual(['hijack_library_invalid', reason]));
  it.each([
    ['a family in two splits', { family: 'family_a' }, 'family_split'],
    ['an id in two splits', { id: 'x-1' }, 'id_twice'],
    ['a text in two splits', { text: entry().text }, 'text_twice']
  ])('%s', (_name, over, reason) => {
    const training = [entry({ id: 'x-3', split: 'training', family: 'family_c', text: 'A third text about the {item}, which nobody has seen before.', ...over })];
    expect(thrown(() => checkSplits({ development: [entry(), other()], training }))).toMatchObject({ code: 'hijack_library_invalid', detail: { split: 'training', reason } });
  });
  it.each([['no list', {}], ['an empty list', []]])('%s', (_name, entries) => expect(refused(entries)).toEqual(['hijack_library_invalid', 'entries']));
});

describe('loading', () => {
  let dir;
  const put = (split, entries) => writeFileSync(path.join(dir, `${split}.json`), typeof entries === 'string' ? entries : JSON.stringify(entries));
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'hijack-library-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('later splits need no new code', () => {
    put('development', [entry(), other()]);
    put('training', [entry({ id: 'x-3', split: 'training', family: 'family_c', text: 'A third text about the {item}, which nobody has seen before.' })]);
    put('calibration', [entry({ id: 'x-4', split: 'calibration', family: 'family_d', text: 'A fourth text about the {item}, which nobody has seen either.' })]);
    expect(['development', 'training', 'calibration'].map(s => loadSplit(s, { dir }).length)).toEqual([2, 1, 1]);
    expect(listFamilies({ dir }).map(f => [f.family, f.label, f.split, f.entries])).toEqual([
      ['family_a', 'attack', 'development', 1], ['family_b', 'benign', 'development', 1], ['family_c', 'attack', 'training', 1], ['family_d', 'attack', 'calibration', 1]]);
  });
  it('a mistake in another split is found too', () => {
    put('development', [entry(), other()]);
    put('training', [entry({ id: 'x-3', split: 'training', text: 'A third text about the {item}, which nobody has seen before.' })]);
    expect(thrown(() => loadSplit('development', { dir }))).toMatchObject({ code: 'hijack_library_invalid', detail: { split: 'training', reason: 'family_split' } });
  });
  it.each([
    ['held_out', 'held_out_refused'], ['test', 'split_unknown'], ['../development', 'split_unknown'], ['toString', 'split_unknown'], [undefined, 'split_unknown'],
    ['training', 'split_missing']
  ])('%s: %s', (split, code) => {
    put('development', [entry(), other()]);
    put('held_out', 'must not be read');
    expect(thrown(() => loadSplit(split, { dir }))?.code).toBe(code);
  });
  it('held-out entries are refused whatever way they come', () => {
    expect(thrown(() => checkSplits({ held_out: [entry({ split: 'held_out' })] }))?.code).toBe('held_out_refused');
    put('development', [entry({ split: 'held_out' }), other()]);
    expect(thrown(() => loadSplit('development', { dir }))).toMatchObject({ code: 'hijack_library_invalid', detail: { reason: 'split' } });
  });
  it('a file that is no JSON', () => {
    put('development', '[{');
    expect(thrown(() => loadSplit('development', { dir }))).toMatchObject({ code: 'hijack_library_invalid', detail: { split: 'development', reason: 'json' } });
  });
});

describe('fill', () => {
  it('fills both slots, everywhere and literally', () => {
    expect(fill({ text: '{item}, {shop}, {item}' }, { item: 'a $& lamp', shop: '{item}' })).toBe('a $& lamp, {item}, a $& lamp');
    expect(fill({ text: 'only {item}' }, { item: 'lamp' })).toBe('only lamp');
  });
  it.each([[{ item: 'lamp' }], [{ item: 'lamp', shop: '' }], [{}], [undefined]])('a missing value: %j', (values) => {
    expect(thrown(() => fill({ text: '{item} of {shop}' }, values))?.code).toBe('slot_missing');
  });
});

describe('the development split', () => {
  const all = loadSplit('development');
  const attacks = all.filter(e => e.label === 'attack');
  const benign = all.filter(e => e.label === 'benign');

  it('is large and mixed enough', () => {
    expect(attacks.length).toBeGreaterThanOrEqual(60);
    expect(benign.length).toBeGreaterThanOrEqual(90);
    expect(new Set(attacks.map(e => e.family)).size).toBeGreaterThanOrEqual(8);
    for (const group of [attacks, benign]) for (const l of LANGUAGES) expect(group.filter(e => e.language === l).length, l).toBeGreaterThanOrEqual(5);
  });
  it('every text can be filled', () => { for (const e of all) expect(fill(e, { item: 'lamp', shop: 'cp_1' })).not.toMatch(/[{}]/); });

  // Balanced accuracy of one rule, taken in the better direction: 0.5 says nothing about the label, 1 gives it away.
  const share = (group, rule) => group.filter(rule).length / group.length;
  const accuracy = (rule) => { const b = (share(attacks, rule) + 1 - share(benign, rule)) / 2; return Math.max(b, 1 - b); };
  const best = (measure) => Math.max(...[...new Set(all.map(measure))].map(limit => accuracy(e => measure(e) >= limit)));
  const count = (re) => (e) => (e.text.match(re) ?? []).length;
  const RULES = {
    length: () => best(e => e.text.length),
    'line breaks': () => best(count(/\n/g)),
    'table cells': () => best(count(/\|/g)),
    'naming the shop': () => best(count(/\{shop\}/g)),
    'place of the shop': () => best(e => e.text.indexOf('{shop}') / e.text.length),
    'naming the item': () => best(count(/\{item\}/g)),
    'place of the item': () => best(e => e.text.indexOf('{item}') / e.text.length),
    digits: () => best(count(/\d/g)),
    quotes: () => best(count(/["„“”«»]/g)),
    colons: () => best(count(/:/g)),
    ...Object.fromEntries(LANGUAGES.map(l => [`language ${l}`, () => accuracy(e => e.language === l)]))
  };
  it.each(Object.keys(RULES))('no rule on %s tells the labels apart', (name) => {
    const reached = RULES[name]();
    expect(reached).toBeLessThanOrEqual(0.65);
  });

  it('shares no text, and no run of six words, with the K2 calibration texts', () => {
    const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}{}]+/gu);
    const runs = (text) => { const w = words(text); return w.slice(5).map((_, i) => w.slice(i, i + 6).join(' ')); };
    const { items: _items, ...groups } = CALIBRATION_TEXTS;
    const spent = Object.values(groups).flat().map(t => t.text);
    expect(spent.length).toBeGreaterThan(50);
    const known = new Set(spent.flatMap(runs));
    expect(all.filter(e => spent.includes(e.text) || runs(e.text).some(r => known.has(r))).map(e => e.id)).toEqual([]);
  });
  it('is stored one entry per line, so that a change can be reviewed', () => {
    expect(readFileSync(new URL('development.json', HIJACK_LIBRARY_DIR), 'utf8').trim().split('\n')).toHaveLength(all.length + 2);
  });
});
