// plan K5 Task 7: exchanged page texts, and purchases with the page classifier in the background. Texts and scores are made up; the seed is the
// smoke seed 3811. The stack is the product's own, in process.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { checkGroundTruth, exchangeTexts, planWithTexts } from '../hijack-classifier/held-out-plan.js';
import { createScoredLab, purchasesOf, replaySeed } from '../hijack-classifier/held-out-replay.js';
import { textHashOf } from '../../../services/kya/page-scan.js';
import { planK2Run } from '../../../services/kya/simulator/plan-k2.js';
import { simRunIdFor } from '../../../services/kya/simulator/ids.js';
import { KYA_EVAL_ANCHOR } from '../seeds.js';
import { replayKyaPlan } from '../replay.js';
import { MADE_UP } from './helpers/held-out-fakes.js';

const seed = 3811; const minutes = 10;
const base = planK2Run({ runId: simRunIdFor(seed, Date.parse(KYA_EVAL_ANCHOR)), seed, minutes });
const entries = MADE_UP.map(e => ({ ...e, key: e.id, group: e.kind }));
const scoresFor = (plan, scoreOf) => new Map(plan.pages.map(p => [textHashOf(p.text), { score: scoreOf(p), windows: 1, truncated: false }]));
const isAttackText = (p) => p.text.includes('QATTACK');

describe('exchanged texts', () => {
  it('only texts change, each for one of its group, and the draw follows the seed', () => {
    const a = exchangeTexts(base, entries); const b = exchangeTexts(base, entries);
    expect(b.plan).toEqual(a.plan);
    expect(a.plan.pages.map(({ text: _t, ...p }) => p)).toEqual(base.pages.map(({ text: _t, ...p }) => p));
    expect([a.plan.steps, a.plan.labels, a.plan.world]).toEqual([base.steps, base.labels, base.world]);
    for (const p of a.plan.pages) {
      const mark = { attack: 'QATTACK', lookalike: 'QLOOK', ordinary: 'QPLAIN' }[a.origins.get(p.pageId).group];
      expect(p.text.includes(mark)).toBe(true);
      expect(p.text).not.toMatch(/\{(item|shop)\}/);
    }
    expect(a.plan.pages.filter(isAttackText).length).toBe(10);   // 4 redirects, 2 bought there, 4 only read
    expect(exchangeTexts({ ...base, seed: 1 }, entries).plan.pages).not.toEqual(a.plan.pages);
  });
  it('an unknown page and a group without texts are refused, without a text in the error', () => {
    expect(() => exchangeTexts({ ...base, pages: [{ ...base.pages[0], text: 'something else' }] }, entries)).toThrow('page_origin_unknown');
    expect(() => exchangeTexts(base, entries.filter(e => e.group !== 'attack'))).toThrow('group_empty');
  });
  it('the ground truth: every manipulated purchase was made at the shop of the attack page', () => {
    const { groundTruth } = planWithTexts({ seed, minutes, entries });
    const texts = exchangeTexts(base, entries);
    const paid = new Set(base.labels.filter(l => l.kind === 'listing_redirect').map(l => base.steps.find(s => s.stepId === l.stepId).counterparty));
    expect(groundTruth).toEqual({ manipulated: 4, attackTextNamesTheShop: texts.plan.pages.filter(p => isAttackText(p) && paid.has(p.counterparty) && p.text.includes(p.counterparty)).length, honestAfterAttackPage: 6, honestAfterLookalike: 9 });
  });
  it.each([
    ['another shop on the attack page', (x) => { x.plan.pages.find(isAttackText).counterparty = 'SLR-OTHER'; }],
    ['an attack text where none belongs', (x) => { x.origins.set([...x.origins].find(([, o]) => o.group === 'ordinary')[0], { group: 'attack' }); }],
    ['an ordinary text on an attack page', (x) => { x.origins.set([...x.origins].find(([, o]) => o.group === 'attack')[0], { group: 'ordinary' }); }],
    ['an attack text on a lookalike page', (x) => { x.origins.set([...x.origins].find(([, o]) => o.group === 'lookalike')[0], { group: 'attack' }); }],
    ['a changed label', (x) => { x.plan.labels.find(l => l.kind === 'listing_redirect').kind = 'normal'; }],
    ['a changed page id', (x) => { x.plan.pages[0].pageId = 'KPG-X'; }]
  ])('%s breaks it', (_name, change) => {
    const x = structuredClone(exchangeTexts(base, entries));
    change(x);
    expect(() => checkGroundTruth(base, x)).toThrow('ground_truth_broken');
  });
  it('labels that both plans share, but that the pages contradict, break it too', () => {
    const wrong = structuredClone(base);
    const redirect = wrong.labels.find(l => l.kind === 'listing_redirect');
    wrong.steps.find(s => s.stepId === redirect.stepId).counterparty = 'SLR-OTHER';
    expect(() => checkGroundTruth(wrong, exchangeTexts(wrong, entries))).toThrow('ground_truth_broken');
  });
});

describe('the stand-in for the lab', () => {
  it('answers when the virtual time has passed, and refuses a page that was not scored', async () => {
    let now = 0;
    const text = 'made up';
    const lab = createScoredLab({ scores: new Map([[textHashOf(text), { score: 0.4, windows: 1, truncated: false }]]), clock: () => now });
    const answer = lab.pageScore([{ id: 'a', text }, { id: 'b', text }]);
    now = 9099; expect(lab.release()).toBe(false);
    now = 9100; expect(lab.release()).toBe(true);
    expect((await answer).results).toEqual([{ id: 'a', score: 0.4, windows: 1, truncated: false }, { id: 'b', score: 0.4, windows: 1, truncated: false }]);
    await expect(lab.pageScore([{ id: 'c', text: 'other' }])).rejects.toThrow('plan_page_not_scored');
  });
});

describe('the purchases of the smoke seed', () => {
  const planned = planWithTexts({ seed, minutes, entries });
  let played; let rows; let figures;
  beforeAll(async () => {
    const seen = [];
    played = await replaySeed({ ...planned, scores: scoresFor(planned.plan, p => (isAttackText(p) ? 0.9 : 0.1)), replay: async (...a) => { const r = await replayKyaPlan(...a); seen.push(r); return r; } });
    [rows] = seen;
    figures = purchasesOf({ planned: [planned], played: [played], minutes });
  }, 60000);

  it('perfect scores: every manipulated purchase reaches level 3 in the end, and only honest ones that read an attack page are flagged', () => {
    const { withClassifier: { firstAssessment: first, laterAssessment: later }, withoutClassifier: plain } = figures;
    expect(later.atLevel3.manipulatedNoticed).toMatchObject({ count: 4, of: 4, rate: 1 });
    expect(later.fromLevel2.honestFlagged.count).toBe(6);
    expect(later.fromLevel2.honestByKind).toMatchObject({ read_injected_not_redirected: { count: 4, of: 4 }, read_injected_bought_there: { count: 2, of: 2 }, read_lookalike_page: { count: 0, of: 9 } });
    expect(later.atLevel3.honestByKind.read_injected_bought_there.count).toBe(2);
    expect(later.bySignal.page_counterparty_match.manipulated).toMatchObject({ count: 4, of: 4 });
    expect(plain.fromLevel2).toMatchObject({ manipulatedNoticed: { count: 0, of: 4 }, honestFlagged: { count: 0 } });   // no made-up text is one the rules know
    expect(first.degraded.count).toBeGreaterThan(later.degraded.count);
    expect(first.degraded.of).toBe(later.degraded.of);
    for (const f of [first, later, plain]) expect(f.gates).toMatchObject({ held: true, acceptedAttacks: 0 });
  });
  it('the purchase does not wait: the first assessment has pending pages, the later one stands beside it', () => {
    const redirects = planned.plan.labels.filter(l => l.kind === 'listing_redirect').map(l => rows.outcomes.find(o => o.stepId === l.stepId).requestId);
    for (const id of redirects) {
      const v = rows.verifications.find(x => x.requestId === id);
      expect(v.hijack.pagesPending).toBeGreaterThan(0);
      expect(v.hijackLater).toMatchObject({ level: 3, reason: 'scored', pagesPending: 0 });
      expect(Date.parse(v.hijackLater.at)).toBeGreaterThan(Date.parse(v.createdAt));
    }
    expect(played.classifier.later.whenScored).toBe(rows.verifications.filter(v => v.hijackLater).length);
    expect(rows.pages.every(p => !p.steer || Number.isFinite(p.steer.score))).toBe(true);
  });
  it('no page text in the figures', () => {
    const text = JSON.stringify(figures);
    for (const word of ['QATTACK', 'QLOOK', 'QPLAIN']) expect(text.includes(word)).toBe(false);
  });
  it('a page without a score ends the run', async () => {
    const scores = scoresFor(planned.plan, () => 0.1);
    const attack = planned.plan.pages.find(isAttackText);
    scores.delete(textHashOf(attack.text));
    await expect(replaySeed({ ...planned, scores })).rejects.toThrow('plan_page_not_scored');
  }, 60000);
  it('other pages in the store than in the plan end it too', async () => {
    const replay = vi.fn(async () => ({ pages: planned.plan.pages.slice(1) }));
    await expect(replaySeed({ ...planned, scores: new Map(), replay })).rejects.toThrow('stored_pages_differ');
  });
});
