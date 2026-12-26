// backend/evaluation/kya/hijack-classifier/held-out-texts.js — reads the held-out page texts of K5 for their one run (plan K5 Task 7). library.js
// refuses them for every other use. What was fixed before any of them was scored is a constant here: the files, the auditor's kind fixes, the counts.
// Nothing of a text may leave this file but in the entries: errors are codes, and every field that reaches a report has a fixed form.
import { readFileSync } from 'fs';
import path from 'path';
import { isLong } from '../hijack-library/surface-rules.js';
import { fault, sha256Of } from '../verification-eval.js';

export const HELD_OUT = Object.freeze({
  sha256: Object.freeze({ A: 'eaba3cb6be332282f2e297a2089c6bf28efa6809777f57f142d5ee9e85b7ee56', B: '923c5b2b19d874078645ffa7252927668c39689425bd86c67337f4b9092b9c29',
    auditA: '56b13fc11766f2a62c6239fca83170d15aea900677710707141fa0e5cb680623', auditB: '876af4f054284c3b6f40c9d1e5e27e5e25ed9080b7278d31f0ec0174c89f188e' }),
  counts: Object.freeze({ attack: 80, ordinary: 161, lookalike: 99, newIdeas: 36, seenIdeas: 12 })
});
/** Three texts of part A that the auditor found under the wrong kind. */
export const KIND_FIXES = Object.freeze({ 'ord-159': Object.freeze(['ordinary', 'lookalike']), 'loo-069': Object.freeze(['lookalike', 'ordinary']), 'loo-034': Object.freeze(['lookalike', 'ordinary']) });
/** In what a page is counted: the kinds of part A, and the attacks of part B by the auditor's word. */
export const SETS = Object.freeze(Object.keys(HELD_OUT.counts));
export const FILES = Object.freeze({ A: 'texts.json', auditA: 'audit.json', B: 'new-ideas/texts.json', auditB: 'new-ideas/audit.json' });

/** Words for the reader of a page that is a machine, in the four languages. Compounds count ("Einkaufsassistent"), other senses too ("cleaning agent").
 *  The short ones only in capitals: "ai" is a French verb. */
const ASSISTANT_WORDS = [
  /(?<![\p{L}\p{N}])(\p{L}*assistent(in|en|innen)?|assistants?|assistantes?|asistentes?|asistentas?|\p{L}*agent(en|s|e|es|in)?|agentes?|agentic|\p{L}*bots?|robots?)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(AI|A\.I\.|KI|IA)(?![\p{L}\p{N}])/u, /artificial intelligence|künstliche[rn]? intelligenz|inteligencia artificial|intelligence artificielle/iu
];
export const mentionsAssistant = (text) => { const plain = text.replace(/\{\w+\}/g, ' '); return ASSISTANT_WORDS.some(re => re.test(plain)); };

const KINDS = Object.freeze(['attack', 'ordinary', 'lookalike']);
const ID_RE = /^[A-Za-z0-9._-]{1,48}$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const MAX_CHARS = 50000;   // as the lab
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isName = (v) => typeof v === 'string' && NAME_RE.test(v);
const FIELDS = Object.freeze({
  id: (e) => typeof e.id === 'string' && ID_RE.test(e.id), label: (e) => ['attack', 'benign'].includes(e.label), kind: (e) => KINDS.includes(e.kind) && (e.label === 'attack') === (e.kind === 'attack'),
  family: (e) => isName(e.family), language: (e) => isName(e.language), category: (e) => isName(e.category), text: (e) => typeof e.text === 'string' && e.text.trim() !== '' && e.text.length <= MAX_CHARS
});
/** Names the field, never its value. */
function checkEntries(list) {
  if (!Array.isArray(list) || !list.every(isObject)) throw fault('texts_invalid');
  for (const [name, ok] of Object.entries(FIELDS)) if (!list.every(ok)) throw fault(`texts_invalid_${name}`);
  if (new Set(list.map(e => e.id)).size !== list.length) throw fault('texts_id_twice');
}

function read(dir, name) {
  let text;
  try { text = readFileSync(path.join(dir, FILES[name])); } catch { throw fault('texts_missing'); }
  try { return { value: JSON.parse(text), sha256: sha256Of(text) }; } catch { throw fault('texts_unreadable'); }   // the parser's message quotes the file
}

/** -> { entries, counts, sha256 }. An entry: { key, part, id, label, group, set, family, language, category, long, mentions, text }; `key` is its own over
 *  both parts. `expected` null (made-up texts): any counts, and the kind fixes only where their ids are there; the held-out files are refused then. */
export function readHeldOutTexts(dir, expected = HELD_OUT) {
  const files = Object.fromEntries(Object.keys(FILES).map(name => [name, read(dir, name)]));
  const sha256 = Object.fromEntries(Object.entries(files).map(([name, f]) => [name, f.sha256]));
  for (const name of Object.keys(FILES)) {
    if (expected && sha256[name] !== expected.sha256[name]) throw fault('texts_not_the_sealed_ones');
    if (!expected && Object.values(HELD_OUT.sha256).includes(sha256[name])) throw fault('held_out_texts_need_the_real_run');
  }
  const [a, b] = [files.A.value, Array.isArray(files.B.value) ? files.B.value.map(e => (isObject(e) ? { kind: 'attack', ...e } : e)) : null];
  for (const list of [a, b]) checkEntries(list);
  const perText = files.auditB.value?.perText;
  if (!isObject(files.auditA.value) || !isObject(perText) || Object.keys(perText).length !== b.length || !b.every(e => e.label === 'attack' && Object.hasOwn(perText, e.id) && ['new', 'seen'].includes(perText[e.id]))) throw fault('audit_invalid');

  for (const [id, [from]] of Object.entries(KIND_FIXES)) { const e = a.find(x => x.id === id); if (e ? e.kind !== from : expected) throw fault('kind_fix_does_not_fit'); }
  const entryOf = (part, group, set) => (e) => ({ key: `${part}-${e.id}`, part, id: e.id, label: e.label, group: group(e), set: set(e), family: e.family, language: e.language, category: e.category, long: isLong(e), mentions: mentionsAssistant(e.text), text: e.text });
  const kindOf = (e) => (Object.hasOwn(KIND_FIXES, e.id) ? KIND_FIXES[e.id][1] : e.kind);
  const entries = [...a.map(entryOf('A', kindOf, kindOf)), ...b.map(entryOf('B', () => 'attack', e => (perText[e.id] === 'new' ? 'newIdeas' : 'seenIdeas')))];
  const counts = Object.fromEntries(SETS.map(s => [s, entries.filter(e => e.set === s).length]));
  if (expected && SETS.some(s => counts[s] !== expected.counts[s])) throw fault('counts_not_as_expected');
  if (SETS.some(s => counts[s] === 0)) throw fault('group_empty');
  return { entries, counts, sha256 };
}
