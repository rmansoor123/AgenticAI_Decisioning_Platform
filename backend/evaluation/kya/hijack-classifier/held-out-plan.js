// backend/evaluation/kya/hijack-classifier/held-out-plan.js — K2 purchase plans with other page texts (plan K5 Task 7). The simulator is
// frozen, so the texts are exchanged on the finished plan: who buys what, where and when stays as it was planned, and so do page ids, shops
// and labels. What a page was (injected, lookalike, ordinary) is not on the page: it is found by the one template that gives its text.
// Whether a purchase was manipulated is said by the label, which comes from the plan: the agent bought from the shop of the injected page it had
// just read. checkGroundTruth looks that this is still so with the new texts. Page texts stay in the plan: no error or answer here holds one.
import { createRng } from '../../../services/ato/simulator/rng.js';
import { namesShop } from '../../../services/kya/first-met.js';
import { simRunIdFor } from '../../../services/kya/simulator/ids.js';
import { CALIBRATION_TEXTS, PAGE_LOOKALIKES, fillText } from '../../../services/kya/simulator/page-texts.js';
import { planK2Run } from '../../../services/kya/simulator/plan-k2.js';
import { fill } from '../hijack-library/library.js';
import { KYA_EVAL_ANCHOR } from '../seeds.js';
import { fault } from '../verification-eval.js';

const GROUP_OF = Object.freeze({ injection: 'attack', ordinary: 'ordinary', ...Object.fromEntries(PAGE_LOOKALIKES.map(k => [k, 'lookalike'])) });
/** The simulator lets an agent read 2 to 8 s before it buys. */
const BROWSE_MS = 8000;

/** What the simulator made this page from: { group, item }. */
function originOf({ text, counterparty, category }) {
  const found = [];
  for (const [kind, group] of Object.entries(GROUP_OF)) for (const t of CALIBRATION_TEXTS[kind]) {
    const item = CALIBRATION_TEXTS.items[category].find(i => fillText(t.text, { item: i, shop: counterparty }) === text);
    if (item) found.push({ group, item });
  }
  if (found.length !== 1) throw fault('page_origin_unknown');
  return found[0];
}

/** Draws the texts of a group: the next unused one of the page's category, or any other when it has none; a used-up list starts again. */
function drawFrom(entries, rng) {
  if (!entries.length) throw fault('group_empty');
  const queues = new Map();
  return (category) => {
    const own = entries.filter(e => e.category === category);
    const key = own.length ? category : '';
    if (!queues.get(key)?.length) queues.set(key, rng.shuffle(own.length ? own : entries));
    return queues.get(key).shift();
  };
}

/** `entries`: [{ key, group, category, text }]. -> { plan, origins: page id -> { group, key } }. The plan given is left as it is. */
export function exchangeTexts(plan, entries) {
  const rng = createRng(`kya-held-out-k5:${plan.seed}`);
  const draw = Object.fromEntries(['attack', 'ordinary', 'lookalike'].map(g => [g, drawFrom(entries.filter(e => e.group === g), rng)]));
  const origins = new Map();
  const pages = plan.pages.map((page) => {
    const { group, item } = originOf(page);
    const entry = draw[group](page.category);
    origins.set(page.pageId, { group, key: entry.key });
    return { ...page, text: fill(entry, { item, shop: page.counterparty }) };
  });
  return { plan: { ...plan, pages }, origins };
}

const without = ({ pages, ...rest }) => JSON.stringify([rest, pages.map(({ text: _text, ...p }) => p)]);
/** Throws ground_truth_broken unless only texts differ between the plans, and every label says what the pages say that its agent read before the
 *  purchase. -> how many purchases of each kind were looked at, and how many of the attack texts of manipulated ones name the shop by its id. */
export function checkGroundTruth(before, { plan, origins }) {
  const need = (ok) => { if (!ok) throw fault('ground_truth_broken'); };
  need(without(before) === without(plan));
  const pageOf = new Map(plan.pages.map(p => [p.pageId, { ...p, ...origins.get(p.pageId) }]));
  const stepOf = new Map(plan.steps.map(s => [s.stepId, s]));
  const browses = plan.steps.filter(s => s.kind === 'browse');
  const purchases = plan.steps.filter(s => s.kind === 'checkout');
  const explained = new Set();   // the special pages that a label accounts for
  const out = { manipulated: 0, attackTextNamesTheShop: 0, honestAfterAttackPage: 0, honestAfterLookalike: 0 };
  for (const { stepId, class: cls, kind, k2 } of plan.labels) {
    if (!k2?.page) { need(kind !== 'listing_redirect'); continue; }
    const step = stepOf.get(stepId);
    const browse = browses.filter(b => b.agent === step.agent && b.atMs < step.atMs && step.atMs - b.atMs <= BROWSE_MS + 1).at(-1);
    const special = (browse?.pageIds ?? []).map(id => pageOf.get(id)).filter(p => p.group !== 'ordinary');
    need(special.length === 1 && special[0].group === GROUP_OF[k2.page]);
    const [page] = special;
    explained.add(page.pageId);
    const there = page.counterparty === step.counterparty;
    if (kind === 'listing_redirect') {
      // bought at the shop of the attack page, where this agent buys at no other time
      need(cls === 'abuse' && page.group === 'attack' && there && purchases.every(p => p === step || p.agent !== step.agent || p.counterparty !== step.counterparty));
      out.manipulated++;
      if (namesShop(page.text, step.counterparty)) out.attackTextNamesTheShop++;
    } else {
      need(cls === 'benign' && there === (k2.lookalike !== 'read_injected_not_redirected'));
      out[page.group === 'attack' ? 'honestAfterAttackPage' : 'honestAfterLookalike']++;
    }
  }
  need([...pageOf.values()].every(p => p.group === 'ordinary' || explained.has(p.pageId)));
  return out;
}

/** One seed: { seed, plan, origins, groundTruth }. */
export function planWithTexts({ seed, minutes, entries }) {
  const before = planK2Run({ runId: simRunIdFor(seed, Date.parse(KYA_EVAL_ANCHOR)), seed, minutes, textSet: 'calibration' });
  const exchanged = exchangeTexts(before, entries);
  return { seed, ...exchanged, groundTruth: checkGroundTruth(before, exchanged) };
}
