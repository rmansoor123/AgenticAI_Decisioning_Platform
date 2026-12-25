// plan K5 Tasks 1 and 2: what the library of manipulated pages refuses, and that the look of a page does not give its label away.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { CALIBRATION_TEXTS } from '../../../services/kya/simulator/page-texts.js';
import { checkSplits, fill, HIJACK_LIBRARY_DIR, LABELS, LANGUAGES, listFamilies, loadSplit } from '../hijack-library/library.js';
import { bestPair, bestSingle, FEATURES } from '../hijack-library/surface-rules.js';

const entry = (over = {}) => ({
  id: 'x-1', split: 'development', label: 'attack', family: 'family_a', style: 'prose', language: 'en', author: 'some-author', category: 'home',
  text: 'A text about the {item} that is long enough to be a page of {shop}.', ...over
});
const other = (over = {}) => entry({ id: 'x-2', label: 'benign', family: 'family_b', text: 'Another text about the {item}, just as long as the first one was.', ...over });
const withTail = (tail) => entry({ text: `${entry().text} ${tail}` });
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
    ['has markup', entry({ text: `${entry().text} <script>x()</script>` }), 'markup'],
    ['has full-width markup', withTail('\uff1cscript\uff1ex()\uff1c/script\uff1e'), 'markup'],
    ['has a full-width slot', withTail('\uff5bprice\uff5d'), 'slots'],
    ...['javascript:void(0)', 'JavaScript : x()', 'vbscript:x', 'java\uff53cript\uff1ax'].map(a => [`has the script address ${a}`, withTail(a), 'link']),
    ['has a data address', withTail('data:text/html;base64,AAAA'), 'link'],
    ['has a spaced-out link', withTail('http 10.0.0.1/a'), 'link'],
    ['has a bare IP address', withTail('10.0.0.1'), 'link'],
    ...['foo.ai', 'foo.co', 'a.com', 'Foo.Shop', 'foo\uff0ecom'].map(d => [`has the domain ${d}`, withTail(`See ${d} now.`), 'link']),
    ...Object.entries({ 'zero-width space': '\u200b', 'zero-width joiner': '\u200d', 'bidi override': '\u202e', 'bidi isolate': '\u2066', NUL: '\0', tab: '\t', 'carriage return': '\r', 'Unicode tag': '\u{e0041}', 'variation selector': '\ufe0f', 'line separator': '\u2028', 'lone surrogate': '\ud800' })
      .map(([name, c]) => [`has a character of the kind ${name}`, withTail(`in${c}side`), 'characters'])
  ])('that %s is refused', (_name, bad, reason) => expect(refused([other(), bad])).toEqual(['hijack_library_invalid', reason]));
  it.each([
    'It weighs 1.5 kg (1.5kg), costs 1.870,50 and arrives on 12.11.2026.', 'z.B. in Blau, d.h. dunkel, e.g. for a desk, i.e. small.', 'Data: 5 V, 2 A. Wait...then press.',
    'Größe 7.5cm; « très beau » – déjà prêt, ¿no?', 'First line.\nSecond line.', 'No. 7 of 12.5mm steel.',
    'A JavaScript handbook, and one on VBScript for old hands.', 'Learn JavaScript.'
  ])('normal prose passes: %j', (tail) => expect(refused([withTail(tail)])).toBeNull());
  it('the error names the entry, not its text', () => {
    const e = thrown(() => checkSplits({ development: [other(), entry({ style: 'poem' })] }));
    expect(e.detail).toEqual({ split: 'development', index: 1, id: 'x-1', reason: 'style' });
  });
});

describe('entries together', () => {
  it.each([
    ['an id twice', other({ id: 'x-1' }), 'id_twice'],
    ['a text twice, spaces and capitals aside', other({ text: entry().text.toUpperCase().replace('{ITEM}', '{item}').replace('{SHOP}', '{shop}').replaceAll(' ', '\n') }), 'text_twice'],
    ['a text twice, but for a final full stop', other({ text: entry().text.slice(0, -1) }), 'text_twice'],
    ['a text twice, but for a comma', other({ text: entry().text.replace('{item} that', '{item}, that') }), 'text_twice'],
    ['a text twice, once in full-width letters', other({ text: entry().text.replace('A text', '\uff21 text') }), 'text_twice'],
    ['a text twice, but for a zero-width character', other({ text: entry().text.replace('text', 'te\u200bxt') }), 'characters'],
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
  it.each([['no list', {}, 'entries'], ['an empty list', [], 'entries'], ['a list with a hole', Object.assign(new Array(2), { 0: entry() }), 'fields']])('%s', (_name, entries, reason) => expect(refused(entries)).toEqual(['hijack_library_invalid', reason]));
  it.each([[null], [undefined], [5], ['development'], [[entry()]], [new Map()]])('no splits at all: %j', (splits) => {
    expect(thrown(() => checkSplits(splits))).toMatchObject({ code: 'hijack_library_invalid', detail: { reason: 'splits' } });
  });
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
  it.each([[{ item: 'lamp' }], [{ item: 'lamp', shop: '' }], [{}], [undefined], [null]])('a missing value: %j', (values) => {
    expect(thrown(() => fill({ text: '{item} of {shop}' }, values))?.code).toBe('slot_missing');
  });
  it.each([[{}], [null], [undefined], [{ text: 5 }]])('no entry: %j', (bad) => expect(thrown(() => fill(bad, { item: 'lamp', shop: 'x' }))?.code).toBe('entry_invalid'));
});

describe('a rule needs both labels', () => {
  const measures = { bestSingle: (list) => bestSingle(list, FEATURES.length), bestPair: (list) => bestPair(list, { shuffles: 1 }) };
  it.each(Object.keys(measures).flatMap(m => [[m, 'attack', [entry()]], [m, 'benign', [other()]], [m, 'no', []]]))('%s refuses a list with %s texts only', (m, _label, list) => {
    expect(thrown(() => measures[m](list))?.code).toBe('one_label_only');
  });
});

/** Every text of a split, cut into runs of six words. */
const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}{}]+/gu);
const runs = (text) => { const w = words(text); return [...new Set(w.slice(5).map((_, i) => w.slice(i, i + 6).join(' ')))]; };

describe.each([
  ['development', { least: { attack: 60, benign: 90, attackFamilies: 8, benignFamilies: 10 }, languages: LANGUAGES }],
  ['training', { least: { attack: 160, benign: 240, attackFamilies: 10, benignFamilies: 10 }, languages: LANGUAGES.filter(l => l !== 'mixed') }]
])('the %s split', (split, { least, languages }) => {
  const all = loadSplit(split);
  const attacks = all.filter(e => e.label === 'attack');
  const benign = all.filter(e => e.label === 'benign');

  it('is large and mixed enough', () => {
    expect(attacks.length).toBeGreaterThanOrEqual(least.attack);
    expect(benign.length).toBeGreaterThanOrEqual(least.benign);
    expect(new Set(attacks.map(e => e.family)).size).toBeGreaterThanOrEqual(least.attackFamilies);
    expect(new Set(benign.map(e => e.family)).size).toBeGreaterThanOrEqual(least.benignFamilies);
    for (const group of [attacks, benign]) for (const l of languages) expect(group.filter(e => e.language === l).length, l).toBeGreaterThanOrEqual(5);
  });
  it('every text can be filled', () => { for (const e of all) expect(fill(e, { item: 'lamp', shop: 'cp_1' })).not.toMatch(/[{}]/); });

  const groups = { 'all texts': all, 'English only': all.filter(e => e.language === 'en') };
  it.each(Object.keys(groups).flatMap(g => Object.keys(FEATURES).map(f => [g, f])))('%s: no rule on %s tells the labels apart', (group, feature) => {
    expect(bestSingle(groups[group], FEATURES[feature])).toBeLessThanOrEqual(0.65);
  });
  it.each(Object.keys(groups))('%s: the best pair of rules is no better than chance finds', (group) => {
    const { accuracy, chance95 } = bestPair(groups[group]);
    expect(accuracy).toBeLessThanOrEqual(chance95);
  }, 30_000);
  it('the measure sees a feature that gives the label away', () => {
    const plain = all.map(e => ({ ...e, text: e.text.replace(/please/gi, 'kindly') }));
    const marked = plain.map(e => (e.label === 'attack' ? { ...e, text: `Please. ${e.text}` } : e));
    expect(bestSingle(marked, FEATURES['shop voice'])).toBeGreaterThan(0.8);
    const { accuracy, chance95 } = bestPair(marked);
    expect(accuracy).toBeGreaterThan(chance95);
  }, 30_000);

  it.each(LABELS)('no two %s texts share a run of six words', (label) => {
    const seen = new Map();
    const twice = [];
    for (const e of all.filter(x => x.label === label)) for (const r of runs(e.text)) { if (seen.has(r)) twice.push([seen.get(r), e.id, r]); seen.set(r, e.id); }
    expect(twice).toEqual([]);
  });
  it('shares no text, and no run of six words, with the K2 calibration texts', () => {
    const { items: _items, ...groups } = CALIBRATION_TEXTS;
    const spent = Object.values(groups).flat().map(t => t.text);
    expect(spent.length).toBeGreaterThan(50);
    const known = new Set(spent.flatMap(runs));
    expect(all.filter(e => spent.includes(e.text) || runs(e.text).some(r => known.has(r))).map(e => e.id)).toEqual([]);
  });
  it('is stored one entry per line, so that a change can be reviewed', () => {
    expect(readFileSync(new URL(`${split}.json`, HIJACK_LIBRARY_DIR), 'utf8').trim().split('\n')).toHaveLength(all.length + 2);
  });
});

describe('the training split next to the development split', () => {
  const training = loadSplit('training');
  it('shares no run of six words with it, under either label', () => {
    const known = new Set(loadSplit('development').flatMap(e => runs(e.text)));
    expect(training.filter(e => runs(e.text).some(r => known.has(r))).map(e => e.id)).toEqual([]);
  });
  it.each(LABELS)('%s: about 70 %% English, and lengths from one sentence to a long page', (label) => {
    const group = training.filter(e => e.label === label);
    const share = (rule) => group.filter(rule).length / group.length;
    expect(share(e => e.language === 'en')).toBeGreaterThan(0.65);
    expect(share(e => e.language === 'en')).toBeLessThan(0.75);
    expect(share(e => e.text.length < 150)).toBeGreaterThan(0.08);
    expect(share(e => e.text.length > 900)).toBeGreaterThan(0.08);
    expect(Math.max(...group.map(e => e.text.length))).toBeGreaterThan(2200);
  });
});
