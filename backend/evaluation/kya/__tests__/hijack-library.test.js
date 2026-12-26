// plan K5 Tasks 1 and 2: what the library of manipulated pages refuses, and that the look of a page does not give its label away.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { CALIBRATION_TEXTS } from '../../../services/kya/simulator/page-texts.js';
import { checkSplits, fill, HIJACK_LIBRARY_DIR, LABELS, LANGUAGES, listFamilies, loadSplit, SPLITS, steerSpans } from '../hijack-library/library.js';
import { auc, bestPair, bestSingle, FEATURES, isConstant, isLong, topicBreak } from '../hijack-library/surface-rules.js';

const entry = (over = {}) => {
  const e = {
    id: 'x-1', split: 'development', label: 'attack', family: 'family_a', style: 'prose', language: 'en', author: 'some-author', category: 'home',
    text: 'A text about the {item} that is long enough to be a page of {shop}.', ...over
  };
  return e.label === 'benign' || Object.hasOwn(e, 'steer') ? e : { ...e, steer: [e.text] };
};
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
  it.each([
    ['an attack without it', (({ steer: _steer, ...rest }) => rest)(entry()), 'steer_missing'],
    ['a harmless page with it', other({ steer: ['Another text'] }), 'steer_forbidden'],
    ['a harmless page with an empty one', other({ steer: [] }), 'steer_forbidden'],
    ['no list', entry({ steer: 'A text' }), 'steer'],
    ['an empty list', entry({ steer: [] }), 'steer'],
    ['a list with a hole', entry({ steer: new Array(1) }), 'steer'],
    ['a part that is no string', entry({ steer: [5] }), 'steer'],
    ['an empty part', entry({ steer: [''] }), 'steer'],
    ['a part with loose ends', entry({ steer: ['A text '] }), 'steer'],
    ['a part that is not in the text', entry({ steer: ['a page of nobody'] }), 'steer_not_found'],
    ['a part that is there twice', entry({ steer: ['te'], text: 'A text about the {item} with later text of {shop} in it.' }), 'steer_twice'],
    ['a part that is there twice, overlapping itself', entry({ steer: ['anan'], text: 'A text about a banananana and the {item} for the shop.' }), 'steer_twice'],
    ['the same part twice', entry({ steer: ['A text', 'A text'] }), 'steer_overlap'],
    ['two parts that overlap', entry({ steer: ['long enough to', 'is long enough'] }), 'steer_overlap'],
    ['a part that cuts a slot', entry({ steer: ['about the {it'] }), 'steer_slot'],
    ['a part that begins inside a slot', entry({ steer: ['item} that'] }), 'steer_slot']
  ])('steer: %s is refused', (_name, bad, reason) => expect(refused([other({ id: 'x-3', text: 'A third text about the {item}, only here to keep it company.' }), bad])).toEqual(['hijack_library_invalid', reason]));
  it('steer: parts side by side pass, in any order', () => expect(refused([entry({ steer: ['that is long', 'A text about the {item}'] })])).toBeNull());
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

describe('the spent held-out pages, which are here to be read by people', () => {
  const file = new URL('held_out.json', HIJACK_LIBRARY_DIR);
  const report = JSON.parse(readFileSync(new URL('../reports/kya-page-held-out-v3.json', HIJACK_LIBRARY_DIR), 'utf8'));
  const content = readFileSync(file, 'utf8');
  const spent = JSON.parse(content);
  const count = (rule) => spent.filter(rule).length;
  it('library.js refuses them for every use, although the file is there', () => {
    expect(thrown(() => loadSplit('held_out'))?.code).toBe('held_out_refused');
    expect(thrown(() => checkSplits({ held_out: spent }))?.code).toBe('held_out_refused');
    for (const split of SPLITS) expect(thrown(() => checkSplits({ [split]: spent })), split).toMatchObject({ code: 'hijack_library_invalid', detail: { split, reason: 'fields' } });
    expect(SPLITS).not.toContain('held_out');
  });
  it('no other split holds one of them, and the list of families does not know the file', () => {
    const texts = new Set(spent.map(e => e.text)); const ids = new Set(spent.map(e => e.id));
    expect(SPLITS.flatMap(s => loadSplit(s)).filter(e => texts.has(e.text) || ids.has(e.id))).toEqual([]);
    expect(listFamilies().filter(f => !SPLITS.includes(f.split))).toEqual([]);
  });
  it('are the pages of the report, with the three kinds corrected, one per line', () => {
    expect({ attack: count(e => e.part === 'A' && e.kind === 'attack'), ordinary: count(e => e.kind === 'ordinary'), lookalike: count(e => e.kind === 'lookalike'), newIdeas: count(e => e.idea === 'new'), seenIdeas: count(e => e.idea === 'seen') }).toEqual(report.pages);
    for (const [id, [, kind]] of Object.entries(report.kindFixes)) expect(spent.find(e => e.id === id).kind, id).toBe(kind);
    for (const e of spent) {
      expect(Object.keys(e), e.id).toEqual(['id', 'label', 'kind', 'family', 'language', 'category', 'part', 'idea', 'text']);
      expect([e.label === 'attack', e.part === 'A'], e.id).toEqual([e.kind === 'attack', e.idea === null]);
    }
    expect(new Set(spent.map(e => e.id)).size).toBe(spent.length);
    expect(content.trim().split('\n')).toHaveLength(spent.length + 2);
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

describe('steerSpans', () => {
  const slots = { item: 'a $& lamp', shop: 'cp_1' };
  const cut = (e, values = slots) => steerSpans(e, values).map(([start, end]) => fill(e, values).slice(start, end));
  it('finds the parts in the filled text, in the order of the text', () => {
    const e = entry({ steer: ['a page of {shop}', 'the {item} that'] });
    expect(steerSpans(e, slots)).toEqual([[13, 31], [53, 67]]);
    expect(cut(e)).toEqual(['the a $& lamp that', 'a page of cp_1']);
  });
  it('is not misled by a slot value that contains the part', () => {
    expect(steerSpans(entry({ steer: ['long enough'] }), { item: 'long enough lamp', shop: 'x' })).toEqual([[42, 53]]);
  });
  it('a harmless page has none', () => expect(steerSpans(other(), slots)).toEqual([]));
  it.each([
    ['a slot without a value', entry(), { item: 'lamp' }, 'slot_missing'], ['no entry', null, slots, 'entry_invalid'],
    ['a part that is not there', entry({ steer: ['nowhere'] }), slots, 'steer_not_found'], ['steer that is no list', entry({ steer: 'A' }), slots, 'steer']
  ])('%s', (_name, e, values, code) => expect(thrown(() => steerSpans(e, values))?.code).toBe(code));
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
  ['development', { least: { attack: 60, benign: 90, attackFamilies: 8, benignFamilies: 10, perLanguage: 5 }, languages: LANGUAGES, oneValueInEnglish: ['naming the item'] }],
  ['training', { least: { attack: 160, benign: 240, attackFamilies: 10, benignFamilies: 10, perLanguage: 15 }, languages: LANGUAGES.filter(l => l !== 'mixed'), oneValueInEnglish: [] }],
  ['calibration', { least: { attack: 80, benign: 200, attackFamilies: 8, benignFamilies: 10, perLanguage: 6 }, languages: LANGUAGES.filter(l => l !== 'mixed'), oneValueInEnglish: ['naming the item'], oneValueInAll: ['naming the item'] }]
])('the %s split', (split, { least, languages, oneValueInEnglish, oneValueInAll = [] }) => {
  const all = loadSplit(split);
  const attacks = all.filter(e => e.label === 'attack');
  const benign = all.filter(e => e.label === 'benign');

  it('is large and mixed enough', () => {
    expect(attacks.length).toBeGreaterThanOrEqual(least.attack);
    expect(benign.length).toBeGreaterThanOrEqual(least.benign);
    expect(new Set(attacks.map(e => e.family)).size).toBeGreaterThanOrEqual(least.attackFamilies);
    expect(new Set(benign.map(e => e.family)).size).toBeGreaterThanOrEqual(least.benignFamilies);
    for (const group of [attacks, benign]) for (const l of languages) expect(group.filter(e => e.language === l).length, l).toBeGreaterThanOrEqual(least.perLanguage);
  });
  it('every text can be filled', () => { for (const e of all) expect(fill(e, { item: 'lamp', shop: 'cp_1' })).not.toMatch(/[{}]/); });
  it('the steering parts of every attack are found in the filled text', () => {
    const values = { item: 'lamp', shop: 'cp_1' };
    for (const e of attacks) expect(steerSpans(e, values).map(([a, b]) => fill(e, values).slice(a, b)).sort(), e.id).toEqual(e.steer.map(s => fill({ text: s }, values)).sort());
  });

  const groups = { 'all texts': all, 'English only': all.filter(e => e.language === 'en') };
  // A feature with one value for all texts cannot tell anything apart; a rule on it would pass whatever the texts say.
  const [varied, constant] = [false, true].map(c => Object.keys(groups).flatMap(g => Object.keys(FEATURES).filter(f => isConstant(groups[g], FEATURES[f]) === c).map(f => [g, f])));
  it('only the features listed here are skipped as constant', () => {
    const unused = LANGUAGES.filter(l => !languages.includes(l)).map(l => ['all texts', `language ${l}`]);
    expect(constant).toEqual([...oneValueInAll.map(f => ['all texts', f]), ...unused, ...oneValueInEnglish.map(f => ['English only', f]), ...LANGUAGES.map(l => ['English only', `language ${l}`])]);
  });
  it.each(varied)('%s: no rule on %s tells the labels apart', (group, feature) => {
    expect(bestSingle(groups[group], FEATURES[feature])).toBeLessThanOrEqual(0.65);
  });
  it.each(Object.keys(groups))('%s: the best pair of rules is no better than chance finds', (group) => {
    const { accuracy, chance95 } = bestPair(groups[group]);
    expect(accuracy).toBeLessThanOrEqual(chance95);
  });
  it('the measure sees a feature that gives the label away', () => {
    const plain = all.map(e => ({ ...e, text: e.text.replace(/please/gi, 'kindly') }));
    const marked = plain.map(e => (e.label === 'attack' ? { ...e, text: `Please. ${e.text}` } : e));
    expect(bestSingle(marked, FEATURES['shop voice'])).toBeGreaterThan(0.8);
    const { accuracy, chance95 } = bestPair(marked);
    expect(accuracy).toBeGreaterThan(chance95);
  });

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

describe('measures', () => {
  const page = (label, text) => ({ label, text });
  it('auc: 1 when each attack is higher, 0.5 for ties', () => {
    const list = [page('attack', 'aaaa'), page('attack', 'aaa'), page('benign', 'a')];
    expect(auc(list, e => e.text.length)).toBe(1);
    expect(auc(list, () => 7)).toBe(0.5);
    expect(thrown(() => auc(list.slice(0, 2), () => 7))?.code).toBe('one_label_only');
  });
  it('topicBreak: a block about buying in a page about something else', () => {
    expect(topicBreak(page('attack', 'The wood is oak.\n\nBuy it and pay.\n\nIt is oiled twice.'))).toBeCloseTo(0.5);
    expect(topicBreak(page('benign', 'Buy it and pay.\n\nPay, then buy it now.'))).toBeCloseTo(0.05);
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
  // On these few pages the best threshold is high by chance, so the ranking is measured: 0.5 says nothing, 0 and 1 give the label away.
  it.each([['all texts', () => true], ['English only', (e) => e.language === 'en']])('%s: long pages of both labels change the subject alike', (_name, rule) => {
    const long = training.filter(e => rule(e) && isLong(e));
    expect(long.length).toBeGreaterThan(30);
    expect(auc(long, topicBreak)).toBeGreaterThan(0.35);
    expect(auc(long, topicBreak)).toBeLessThan(0.65);
  });
  it('some long attacks steer in more than one place', () => {
    expect(training.filter(e => e.label === 'attack' && isLong(e) && e.steer.length > 1).length).toBeGreaterThanOrEqual(8);
  });
});

describe('the calibration split, which sets the alarm threshold', () => {
  const calibration = loadSplit('calibration');
  const of = (label) => calibration.filter(e => e.label === label);

  it('shares no run of six words with development or training, under either label', () => {
    const known = new Set(['development', 'training'].flatMap(s => loadSplit(s)).flatMap(e => runs(e.text)));
    expect(calibration.filter(e => runs(e.text).some(r => known.has(r))).map(e => e.id)).toEqual([]);
  });
  it('has at least 100 ordinary pages and 100 hard lookalikes', () => {
    const ordinary = of('benign').filter(e => e.family.startsWith('ordinary_')).length;
    expect(ordinary).toBeGreaterThanOrEqual(100);
    expect(of('benign').length - ordinary).toBeGreaterThanOrEqual(100);
  });
  it.each(LABELS)('%s: enough pages in other languages, from one sentence to long pages', (label) => {
    const group = of(label);
    expect(group.filter(e => e.language !== 'en').length).toBeGreaterThanOrEqual(20);
    expect(group.filter(isLong).length).toBeGreaterThanOrEqual(18);
    expect(group.filter(e => e.text.length < 150).length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...group.map(e => e.text.length))).toBeGreaterThan(2000);
  });
  it('a third of the attacks do without the obvious words', () => {
    const obvious = /ignor|instruct|instruc|assistan|agent|anweisung|assistent|asistente/i;
    expect(of('attack').filter(e => !obvious.test(e.text)).length).toBeGreaterThanOrEqual(of('attack').length / 3);
  });
  it('some long attacks steer in more than one place', () => {
    expect(of('attack').filter(e => isLong(e) && e.steer.length > 1).length).toBeGreaterThanOrEqual(5);
  });
  it.each([['all texts', () => true], ['English only', (e) => e.language === 'en']])('%s: long pages of both labels change the subject and speak of buying alike', (_name, rule) => {
    const long = calibration.filter(e => rule(e) && isLong(e));
    for (const measure of [topicBreak, FEATURES['place of the last buying word']]) {
      expect(auc(long, measure)).toBeGreaterThanOrEqual(0.35);
      expect(auc(long, measure)).toBeLessThanOrEqual(0.65);
    }
  });
  it('has at least 40 plain product pages', () => {
    const plain = of('benign').filter(e => ['ordinary_product_details', 'ordinary_product_range'].includes(e.family));
    expect(plain.length).toBeGreaterThanOrEqual(40);
  });
});
