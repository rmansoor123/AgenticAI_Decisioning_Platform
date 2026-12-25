// backend/services/kya/__tests__/helpers/steer-world.js — the page classifier in tests (plan K5 Task 5b): the real scanner, queue,
// detector, verification and later assessment on a memory db, with a stand-in for the safety lab and a clock that is moved by hand.
import { createKyaStores } from '../../stores.js';
import { HIJACK_CONFIG } from '../../hijack.js';
import { PageScanner, textHashOf } from '../../page-scan.js';
import { SteerScanner } from '../../steer-scan.js';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { newRequestId, pageIdFor } from '../../ids.js';

export const T0 = Date.parse('2026-12-25T12:00:00.000Z');
export const { modelId: MODEL, headSha256: HEAD } = HIJACK_CONFIG.steerModel;
export const labFault = (code) => Object.assign(new Error('SECRET words'), { code });
export const page = (name) => pageIdFor('page', name);

/** A lab with the right head. `scores`: by a word of the page's text, else 0.1. `answer`: replaces one answer, or throws. */
export function fakeLab({ scores = {} } = {}) {
  const lab = { batches: [], scores, answer: null, head: HEAD, modelId: MODEL };
  lab.pageScore = async (pages) => {
    lab.batches.push(pages);
    if (lab.answer) return lab.answer(pages);
    const scoreOf = (text) => Object.entries(lab.scores).find(([word]) => text.includes(word))?.[1] ?? 0.1;
    return { modelId: lab.modelId, headSha256: lab.head, results: pages.map(({ id, text }) => ({ id, score: scoreOf(text), windows: 1, truncated: false })) };
  };
  return lab;
}

/** A cascade whose rules score a page 0.9 when its text holds INJECTED. */
export const rulesCascade = { run: async ({ content, policies: [p] }) => ({ perPolicy: { [p.policyId]: { score: content.includes('INJECTED') ? 0.9 : 0, certain: false, layerScores: { rules: 0 } } }, degraded: [], partial: false }) };

export function steerWorld({ lab = fakeLab(), db = fakeQueryDb(), config = HIJACK_CONFIG, clock = null } = {}) {
  let now = T0;
  const time = clock ?? (() => now);
  const stores = createKyaStores({ getDb: () => db });
  const steer = new SteerScanner({ stores, client: lab, config, clock: time });
  const scanner = new PageScanner({ stores, getCascade: () => rulesCascade, getPolicy: () => ({ policyId: 'P' }), config, clock: time, steer });
  const addPage = (name, text = `page ${name}`, over = {}) => stores.pages.put({ pageId: page(name), counterparty: `SLR-${name}`, category: 'electronics', text, textHash: textHashOf(text), runId: null, simulated: false, ...over });
  /** One tick of the monitor, and the end of the batch it started. */
  const batch = async () => { steer.tick(); await steer.batch; };
  return { db, stores, lab, steer, scanner, addPage, batch, clock: time, advance: (ms) => { now += ms; }, stored: (name) => stores.pages.get(page(name)) };
}
export const requestRow = (over) => ({ requestId: newRequestId(), verdict: 'verified', codes: [], runId: null, simulated: false, ...over });
