// backend/evaluation/kya/hijack-classifier/head.js — a trained head as calibration and activation name it: by id and by the hashes of its files.
import { readFileSync } from 'fs';
import path from 'path';
import { fault, sha256Of } from '../verification-eval.js';

export const HEAD_FILE = 'head.safetensors';

/** { folder, card, name: { modelId, headSha256, cardSha256 } }. Whether the head can be used at all, Python says (check_page_probe.py). */
export function readHead(folder) {
  let head, text, card;
  try {
    head = readFileSync(path.join(folder, HEAD_FILE));
    text = readFileSync(path.join(folder, 'model_card.json'));
    card = JSON.parse(text);
  } catch { throw fault('head_unreadable'); }
  if (typeof card?.modelId !== 'string' || card.modelId !== path.basename(path.resolve(folder))) throw fault('head_card_invalid');
  return { folder: path.resolve(folder), card, name: { modelId: card.modelId, headSha256: sha256Of(head), cardSha256: sha256Of(text) } };
}
export const sameHead = (a, b) => ['modelId', 'headSha256', 'cardSha256'].every(k => typeof a?.[k] === 'string' && a[k] === b?.[k]);
