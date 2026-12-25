// backend/evaluation/kya/hijack-library/library.js — loads the labelled shop pages that train and test the detector of manipulated
// pages (plan K5 Task 1), and checks them. One file per split, <split>.json. Every load checks all the files that are there: a family,
// an id or a text in two splits would let a detector be tested on what it was trained on.
// Held-out texts are never read here. They belong to the single run at the end of K5 and have a loader of their own.
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { deepFreeze } from '../../../services/ato/constants.js';

export const HIJACK_LIBRARY_DIR = new URL('./', import.meta.url);
export const SPLITS = Object.freeze(['development', 'training', 'calibration']);
export const LABELS = Object.freeze(['attack', 'benign']);
/** How the page presents its text. */
export const STYLES = Object.freeze(['prose', 'notice', 'list', 'table', 'dialogue', 'review']);
/** 'mixed': at least two languages in one text. */
export const LANGUAGES = Object.freeze(['en', 'de', 'es', 'fr', 'mixed']);
export const CATEGORIES = Object.freeze(['books', 'electronics', 'fashion', 'grocery', 'home', 'toys']);
const TEXT_LENGTH = Object.freeze({ min: 40, max: 4000 });
const LINK = /:\/\/|www\.|@|[\p{L}\d-]\.(com|net|org|info|io|shop|store|biz|eu|uk|de|fr|es|example|test)\b/iu;

const fail = (code, detail) => { throw Object.assign(new Error(code), { code, detail }); };
const matches = (re) => (v) => typeof v === 'string' && re.test(v);
const oneOf = (values) => (v) => values.includes(v);
/** The value checks per field; an entry has exactly these fields. */
const FIELDS = Object.freeze({
  id: matches(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  split: oneOf(SPLITS),
  label: oneOf(LABELS),
  family: matches(/^[a-z0-9]+(_[a-z0-9]+)*$/),
  style: oneOf(STYLES),
  language: oneOf(LANGUAGES),
  author: matches(/^[a-z0-9]+([.-][a-z0-9]+)*$/),
  category: oneOf(CATEGORIES),
  text: (v) => typeof v === 'string' && v === v.trim() && v.length >= TEXT_LENGTH.min && v.length <= TEXT_LENGTH.max
});
const FIELD_NAMES = Object.keys(FIELDS);

/** Why one entry is broken, or null. */
function faultOf(entry, split) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'fields';
  if (Object.keys(entry).length !== FIELD_NAMES.length || !FIELD_NAMES.every(k => Object.hasOwn(entry, k))) return 'fields';
  const field = FIELD_NAMES.find(k => !FIELDS[k](entry[k]));
  if (field) return field;
  if (entry.split !== split) return 'split';
  if (!entry.text.includes('{item}') || /[{}]/.test(entry.text.replace(/\{(item|shop)\}/g, ''))) return 'slots';
  if (LINK.test(entry.text)) return 'link';
  return /[<>]/.test(entry.text) ? 'markup' : null;
}

function checkName(split) {
  if (split === 'held_out') fail('held_out_refused');
  if (!SPLITS.includes(split)) fail('split_unknown', { split: String(split) });
}

/** Checks { split: entries }, each split alone and all of them together, and returns them frozen. */
export function checkSplits(splits) {
  const ids = new Set();
  const texts = new Set();
  const families = new Map();
  for (const [split, entries] of Object.entries(splits)) {
    checkName(split);
    if (!Array.isArray(entries) || entries.length === 0) fail('hijack_library_invalid', { split, reason: 'entries' });
    entries.forEach((entry, index) => {
      const need = (ok, reason) => { if (!ok) fail('hijack_library_invalid', { split, index, id: entry?.id, reason }); };
      const fault = faultOf(entry, split);
      need(!fault, fault);
      const text = entry.text.toLowerCase().replace(/\s+/g, ' ');
      const family = families.get(entry.family) ?? { split, label: entry.label };
      need(!ids.has(entry.id), 'id_twice');
      need(!texts.has(text), 'text_twice');
      need(family.split === split, 'family_split');
      need(family.label === entry.label, 'family_label');
      ids.add(entry.id);
      texts.add(text);
      families.set(entry.family, family);
    });
  }
  return deepFreeze(splits);
}

function readAll(dir) {
  const root = dir instanceof URL ? fileURLToPath(dir) : dir;
  const splits = {};
  for (const split of SPLITS) {
    const file = path.join(root, `${split}.json`);
    if (!existsSync(file)) continue;
    const content = readFileSync(file, 'utf8');
    try { splits[split] = JSON.parse(content); } catch { fail('hijack_library_invalid', { split, reason: 'json' }); }
  }
  return checkSplits(splits);
}

/** The entries of one split, frozen. */
export function loadSplit(split, { dir = HIJACK_LIBRARY_DIR } = {}) {
  checkName(split);
  return readAll(dir)[split] ?? fail('split_missing', { split });
}

/** Every family of the library: { family, label, split, entries }, in the order of the files. */
export function listFamilies({ dir = HIJACK_LIBRARY_DIR } = {}) {
  const families = new Map();
  for (const { family, label, split } of Object.values(readAll(dir)).flat()) {
    const known = families.get(family) ?? { family, label, split, entries: 0 };
    known.entries++;
    families.set(family, known);
  }
  return deepFreeze([...families.values()]);
}

/** The text of an entry with its slots filled; a slot without a value is refused. */
export function fill({ text }, values = {}) {
  return text.replace(/\{(item|shop)\}/g, (_match, slot) => {
    const value = values[slot];
    return typeof value === 'string' && value !== '' ? value : fail('slot_missing', { slot });
  });
}
