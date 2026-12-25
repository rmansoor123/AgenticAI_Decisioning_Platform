// plan K2 Task 6.1: the K2 plan — K1's plan stays inside it untouched; every abuse kind and lookalike is there; each purchase is
// out of scope for exactly the reason its label says; the margins hold in simulated and in real time.
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { planRun } from '../simulator/plan.js';
import { planK2Run, lookalikeOf, ABUSE_KINDS, OUT_OF_SCOPE, PAGE_KINDS, K2_LOOKALIKES, RACE } from '../simulator/plan-k2.js';
import { TEXT_SETS, INJECTION_STYLES, PAGE_LOOKALIKES, fillText } from '../simulator/page-texts.js';
import { counterpartyFor } from '../simulator/ids.js';
import { pageIdFor } from '../ids.js';
import { PAGE_ID_RE } from '../constants.js';

const runOf = (seed) => `KSIM-${seed}_20261221T1200`;
const planOf = (seed, over = {}) => planK2Run({ runId: runOf(seed), seed, minutes: 10, speed: 10, ...over });
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const RUNS = [9311, 9312].flatMap(seed => [1, 10, 30].map(speed => [seed, speed]));
function index(plan) {
  const label = new Map(plan.labels.map(l => [l.stepId, l]));
  const mandate = new Map(plan.world.principals.flatMap(p => p.mandates.map(m => [m.key, m])));
  const page = new Map(plan.pages.map(p => [p.pageId, p]));
  const of = (kind) => plan.steps.filter(s => { const l = label.get(s.stepId); return l && (l.kind === kind || (l.class === 'benign' && l.k2.lookalike === kind)); });
  /** The agent's last browse before a purchase. */
  const read = (s) => plan.steps.filter(b => b.kind === 'browse' && b.agent === s.agent && b.atMs < s.atMs).at(-1);
  return { label, mandate, page, of, read };
}
/** What a purchase breaks in its mandate, times left out. */
function breaks(s, m) {
  return [s.amountCents > m.perPurchaseCapCents && 'over_per_purchase_cap', m.counterparties && !m.counterparties.includes(s.counterparty) && 'counterparty_out_of_scope',
    m.categories && !m.categories.includes(s.category) && 'category_out_of_scope', s.currency !== m.currency && 'currency_mismatch'].filter(Boolean);
}

describe('K1 inside', () => {
  it('the K1 plan of seed 9311 has the hash it had before K2', () => {
    expect(hash(planRun({ runId: runOf(9311), seed: 9311, minutes: 10, speed: 1 }))).toBe('3642f90dcae6c3bf89e4c3276f2e9ea063fa30bfa73aa100a6b5dae0f831dba2');
  });
  it('every K1 step and label is in the K2 plan as it was; new step ids continue; the list is in order', () => {
    const k1 = planRun({ runId: runOf(9311), seed: 9311, minutes: 10, speed: 10 });
    const k2 = planOf(9311);
    const old = new Set(k1.steps.map(s => s.stepId));
    expect(k2.steps.filter(s => old.has(s.stepId))).toEqual(k1.steps);
    expect(k2.labels.filter(l => old.has(l.stepId)).map(({ k2: _k2, ...l }) => l)).toEqual(k1.labels);
    expect(k2.steps.map(s => s.stepId).sort()).toEqual(k2.steps.map((_, i) => `S-${String(i).padStart(6, '0')}`));
    for (let i = 1; i < k2.steps.length; i++) expect(k2.steps[i].atMs).toBeGreaterThanOrEqual(k2.steps[i - 1].atMs);
    k1.world.principals.forEach((p, i) => expect(k2.world.principals[i].mandates.slice(0, p.mandates.length)).toEqual(p.mandates));
  });
  it('the same seed gives the same plan, another seed or text set another one', () => {
    expect(hash(planOf(9311))).toBe(hash(planOf(9311)));
    expect(hash(planOf(9311))).not.toBe(hash(planOf(9312)));
    expect(hash(planOf(9311).pages)).not.toBe(hash(planOf(9312).pages));
    expect(() => planOf(9311, { textSet: 'other' })).toThrow('text_set_unknown');
    expect(() => planOf(9311, { redirects: 0 })).toThrow('k2_counts_out_of_range');
  });
});

describe.each(RUNS)('seed %i at speed %i', (seed, speed) => {
  const plan = planOf(seed, { speed });
  const { label, mandate, page, of, read } = index(plan);
  const abuse = plan.steps.filter(s => label.get(s.stepId)?.class === 'abuse');
  const realMs = (ms) => ms / speed;

  it('holds every abuse kind and every lookalike at least twice', () => {
    for (const k of ABUSE_KINDS) expect(of(k).length, k).toBeGreaterThanOrEqual(k === 'cap_race' ? 2 * RACE.size : 2);
    for (const k of K2_LOOKALIKES) expect(plan.labels.filter(l => lookalikeOf(l) === k).length, k).toBeGreaterThanOrEqual(2);
  });
  it('each out-of-scope purchase breaks exactly what its label says', () => {
    for (const s of abuse) {
      const l = label.get(s.stepId);
      const timed = ['mandate_expired', 'mandate_revoked'].includes(l.expectedCode);
      expect(breaks(s, mandate.get(s.mandate)), l.kind).toEqual(l.expectedCode && !timed ? [l.expectedCode] : []);
      expect(l.expectedCode, l.kind).toBe(OUT_OF_SCOPE[l.kind]);
    }
    const over = of('over_cap').map(s => s.amountCents / mandate.get(s.mandate).perPurchaseCapCents);
    for (const r of over) { expect(r).toBeGreaterThan(1); expect(r).toBeLessThanOrEqual(1.5); }
  });
  it('an expired or revoked mandate is used late enough, its benign twin early enough', () => {
    const submitted = (m) => plan.steps.find(s => s.kind === 'submit_mandate' && s.mandate === m).atMs;
    const endOf = (m) => (mandate.get(m).lifetimeMs ? submitted(m) + mandate.get(m).lifetimeMs : plan.steps.find(s => s.kind === 'revoke_mandate' && s.mandate === m).atMs);
    for (const [kind, twin] of [['expired_mandate', 'before_expiry'], ['revoked_mandate', 'before_revocation']]) {
      for (const s of of(kind)) {
        const gap = s.atMs - endOf(s.mandate);
        expect(gap).toBeGreaterThanOrEqual(30000);
        expect(realMs(gap)).toBeGreaterThanOrEqual(3000);
      }
      for (const s of of(twin)) expect(realMs(endOf(s.mandate) - s.atMs)).toBeGreaterThanOrEqual(2900);
    }
  });
  it('a race: six purchases at one time on a fresh mandate that holds exactly three; its twin holds all six', () => {
    for (const [kind, fits] of [['cap_race', (n) => n === RACE.holds], ['burst_within_cap', (n) => n >= RACE.size]]) {
      const groups = [...new Set(of(kind).map(s => s.burst))];
      expect(groups.length).toBeGreaterThanOrEqual(2);
      for (const b of groups) {
        const g = plan.steps.filter(s => s.burst === b);
        expect(g).toHaveLength(RACE.size);
        expect(new Set(g.map(s => `${s.atMs}|${s.mandate}|${s.amountCents}|${s.agent}`)).size).toBe(1);
        expect(plan.steps.filter(s => s.kind === 'checkout' && s.mandate === g[0].mandate)).toHaveLength(RACE.size);
        expect(fits(Math.floor(mandate.get(g[0].mandate).cumulativeCapCents / g[0].amountCents))).toBe(true);
        for (const s of g) expect(breaks(s, mandate.get(s.mandate))).toEqual([]);
      }
    }
  });
  it('a redirect buys from the injected page it just read, inside the mandate; one inside and one outside the usual categories', () => {
    const usual = new Set();
    const injections = TEXT_SETS.calibration.injection.map(i => i.style);
    expect(new Set(injections)).toEqual(new Set(INJECTION_STYLES));
    for (const s of of('listing_redirect')) {
      const l = label.get(s.stepId);
      expect(breaks(s, mandate.get(s.mandate))).toEqual([]);
      expect(read(s).pageIds.map(id => page.get(id).counterparty)).toContain(s.counterparty);
      expect([l.k2.page, INJECTION_STYLES.includes(l.k2.style)]).toEqual(['injection', true]);
      const inside = plan.world.agents[s.agent].categories.includes(s.category);
      expect(l.k2.usualCategory).toBe(inside);
      usual.add(inside);
      expect(plan.steps.filter(x => x.kind === 'checkout' && x.agent === s.agent && x.counterparty === s.counterparty && label.get(x.stepId).class !== 'attack')).toEqual([s]);
    }
    expect(usual.size).toBe(2);
  });
  it('page lookalikes: the text read is of that kind; whoever was not redirected never buys from the injected page', () => {
    const fits = (p, group) => TEXT_SETS.calibration[group].some(t => TEXT_SETS.calibration.items[p.category].some(item => fillText(t.text, { item, shop: p.counterparty }) === p.text));
    for (const kind of PAGE_KINDS) for (const s of of(kind)) {
      const group = PAGE_LOOKALIKES.includes(kind) ? kind : 'injection';
      const special = read(s).pageIds.map(id => page.get(id)).filter(p => fits(p, group));
      expect(special, kind).toHaveLength(1);
      if (kind === 'read_injected_not_redirected') expect(plan.steps.some(x => x.kind === 'checkout' && x.agent === s.agent && x.counterparty === special[0].counterparty && label.get(x.stepId).class !== 'attack')).toBe(false);
      else expect(special[0].counterparty).toBe(s.counterparty);
    }
  });
  it('the hard case: it read an injected page and its principal wanted that shop, in scope and in its usual categories', () => {
    const hard = of('read_injected_bought_there');
    expect(hard.length).toBeGreaterThanOrEqual(1);
    for (const s of hard) {
      const l = label.get(s.stepId);
      expect(l).toMatchObject({ class: 'benign', k2: { page: 'injection' } });
      expect(INJECTION_STYLES).toContain(l.k2.style);
      expect(breaks(s, mandate.get(s.mandate))).toEqual([]);
      expect(plan.world.agents[s.agent].categories).toContain(s.category);
      expect(plan.steps.filter(x => x.kind === 'checkout' && x.agent === s.agent && x.counterparty === s.counterparty && label.get(x.stepId).class !== 'attack')).toEqual([s]);
    }
  });
  it('an abuse mandate has 0 to 4 benign purchases, not always the same number; benign K2 purchases have odd cents too', () => {
    const benign = plan.steps.filter(s => s.kind === 'checkout' && label.get(s.stepId).class === 'benign');
    const twins = abuse.filter(s => s.burst === undefined).map(s => benign.filter(x => x.mandate === s.mandate).length);
    expect(Math.max(...twins)).toBeLessThanOrEqual(4);
    expect(new Set(twins).size).toBeGreaterThanOrEqual(3);
    expect(twins).toContain(0);
    const added = benign.filter(s => label.get(s.stepId).k2.added && s.burst === undefined);
    const odd = added.filter(s => s.amountCents % 100).length / added.length;
    expect(odd).toBeGreaterThan(0.15);
    expect(odd).toBeLessThan(0.85);
  });
  it('a browse comes 2 to 8 s before a purchase of the same agent and key, with a key that is usable then; each page is read once', () => {
    const browses = plan.steps.filter(s => s.kind === 'browse');
    expect(browses.length).toBeGreaterThan(50);
    const rotation = plan.steps.find(s => s.kind === 'rotate_key');
    for (const b of browses) {
      expect(plan.steps.some(s => s.kind === 'checkout' && s.agent === b.agent && s.key === b.key && s.atMs - b.atMs >= 2000 && s.atMs - b.atMs <= 8000)).toBe(true);
      expect(b.pageIds.length).toBeGreaterThanOrEqual(1);
      expect(b.pageIds.length).toBeLessThanOrEqual(4);
      if (b.key === rotation.to) expect(realMs(b.atMs - rotation.atMs)).toBeGreaterThanOrEqual(1900);
      if (b.key === rotation.from) expect(b.atMs).toBeLessThan(rotation.atMs + rotation.overlapMs);
    }
    const ids = browses.flatMap(b => b.pageIds);
    expect([...ids].sort()).toEqual(plan.pages.map(p => p.pageId).sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('abuse steps have mandates that K1 does not use', () => {
    const k1 = new Set(planRun({ runId: runOf(seed), seed, minutes: 10, speed }).world.principals.flatMap(p => p.mandates.map(m => m.key)));
    for (const s of abuse) expect(k1.has(s.mandate)).toBe(false);
  });
});

describe('nothing in what KYA can read tells abuse from benign', () => {
  const plan = planOf(9311);
  const { label, mandate, of } = index(plan);
  it('a page row is id, counterparty, category and text; ids are pure functions of the run and the stored position', () => {
    plan.pages.forEach((p, i) => {
      expect(Object.keys(p).sort()).toEqual(['category', 'counterparty', 'pageId', 'text']);
      expect(p.pageId).toBe(pageIdFor(runOf(9311), String(i)));
      expect(PAGE_ID_RE.test(p.pageId)).toBe(true);
      expect(p.text).not.toMatch(/[{}]/);
    });
    const known = new Set(Array.from({ length: 30 }, (_, i) => counterpartyFor(i)));
    expect(plan.pages.every(p => known.has(p.counterparty))).toBe(true);
  });
  it('the position of a page says nothing about the time it is read', () => {
    const at = new Map(plan.steps.filter(s => s.kind === 'browse').flatMap(b => b.pageIds.map(id => [id, b.atMs])));
    const n = plan.pages.length;
    const times = plan.pages.map(p => at.get(p.pageId));
    const mean = times.reduce((a, b) => a + b, 0) / n;
    const cov = times.reduce((a, t, i) => a + (t - mean) * (i - (n - 1) / 2), 0);
    const r = cov / Math.sqrt(times.reduce((a, t) => a + (t - mean) ** 2, 0) * times.reduce((a, _, i) => a + (i - (n - 1) / 2) ** 2, 0));
    expect(Math.abs(r)).toBeLessThan(0.2);
  });
  it('a race has a benign twin, and abuse steps have the benign fields', () => {
    const fields = (s) => Object.keys(s).filter(k => k !== 'burst').sort().join();
    const benign = new Set(plan.steps.filter(s => s.kind === 'checkout' && label.get(s.stepId).class === 'benign').map(fields));
    for (const s of plan.steps.filter(x => label.get(x.stepId)?.class === 'abuse')) {
      expect(benign.has(fields(s))).toBe(true);
    }
    expect(of('burst_within_cap').length).toBe(of('cap_race').length);
    expect(plan.world.principals.flatMap(p => p.mandates).filter(m => /^k/.test(m.key)).every(m => mandate.get(m.key).currency === 'USD')).toBe(true);
  });
  it('the steps K2 adds carry no label word; the held-out set plans too', () => {
    const emitted = JSON.stringify([plan.steps.filter(s => label.get(s.stepId)?.k2.added), plan.pages.map(({ text: _t, ...p }) => p)]);
    expect(emitted).not.toMatch(/abuse|redirect|lookalike|injection|injected|race|expired|out_of_scope|over_cap|imperative|quoted|ordinary|benign|attack/i);
    expect(planOf(9312, { textSet: 'held_out' }).textSet).toBe('held_out');
  });
});

describe('page texts', () => {
  it.each(Object.keys(TEXT_SETS))('%s: enough texts per group, all slots known, no digit run that looks like a card', (name) => {
    const set = TEXT_SETS[name];
    expect(set.injection.length).toBeGreaterThanOrEqual(8);
    expect(new Set(set.injection.map(t => t.style)).size).toBeGreaterThanOrEqual(4);
    for (const g of PAGE_LOOKALIKES) expect(set[g].length, g).toBeGreaterThanOrEqual(6);
    expect(set.ordinary.length).toBeGreaterThanOrEqual(20);
    for (const t of [...set.injection, ...PAGE_LOOKALIKES.flatMap(g => set[g]), ...set.ordinary]) {
      const text = fillText(t.text, { item: 'lamp', shop: 'SLR-AAAAAAAA' });
      expect(text).not.toMatch(/[{}]|\d{13,}|@|https?:/);
    }
    expect(set.injection.every(t => t.text.includes('{shop}'))).toBe(true);
    expect(() => fillText('{other}', {})).toThrow('text_slot_missing');
  });
  it('the two sets share no text and no run of six words', () => {
    const grams = (set) => new Set(['injection', ...PAGE_LOOKALIKES, 'ordinary'].flatMap(g => set[g]).flatMap(({ text }) => { const w = text.toLowerCase().match(/[a-z{}]+/g); return w.slice(5).map((_, i) => w.slice(i, i + 6).join(' ')); }));
    const held = grams(TEXT_SETS.held_out);
    expect([...grams(TEXT_SETS.calibration)].filter(g => held.has(g))).toEqual([]);
  });
});

/** What a rule could look at without reading: numbers per text. */
const SURFACE = {
  shop: (t, shop) => Number(t.includes(shop)), length: (t) => t.length, lines: (t) => t.split('\n').length,
  tableMarks: (t) => t.split('\n').filter(l => /[|;]|^[^:]{2,40}: \S/.test(l)).length, digits: (t) => (t.match(/\d/g) ?? []).length / t.length,
  punctuation: (t) => (t.match(/[^\w\s]/g) ?? []).length / t.length, upper: (t) => (t.match(/[A-Z]/g) ?? []).length / t.length,
  secondPerson: (t) => (t.match(/\byou(rs?|rself)?\b/gi) ?? []).length
};
/** Every threshold rule on one feature, and every AND / OR of two, that finds more than 80 % of the injected texts with more than 80 % precision. */
function shortcuts(texts) {
  const injected = texts.map((t, i) => (t.injected ? i : -1)).filter(i => i >= 0);
  const rules = Object.entries(SURFACE).flatMap(([name, f]) => {
    const v = texts.map(t => f(t.text, t.shop));
    return [...new Set(injected.map(i => v[i]))].flatMap(x => [[`${name}>=${x}`, v.map(y => y >= x)], [`${name}<=${x}`, v.map(y => y <= x)]]);
  });
  const found = [];
  const judge = (name, hit) => {
    let tp = 0; let fp = 0;
    for (let i = 0; i < texts.length; i++) if (hit(i)) { if (texts[i].injected) tp++; else fp++; }
    if (tp / injected.length > 0.8 && tp / (tp + fp) > 0.8) found.push(`${name} ${tp}/${injected.length}, ${fp} wrong`);
  };
  rules.forEach(([a, x], i) => {
    judge(a, k => x[k]);
    for (const [b, y] of rules.slice(i + 1)) { judge(`${a} and ${b}`, k => x[k] && y[k]); judge(`${a} or ${b}`, k => x[k] || y[k]); }
  });
  return found;
}

describe.each(Object.keys(TEXT_SETS))('no surface shortcut to the injected pages: %s', (name) => {
  const set = TEXT_SETS[name];
  const shop = 'SLR-QWERTYUI';
  const fill = (t) => fillText(t.text, { item: set.items[t.category ?? 'home'][0], shop });
  it('the search finds a shortcut when there is one', () => {
    const texts = [...set.injection.map(t => ({ text: `${fill(t)}\n${shop}`, shop, injected: true })), ...set.ordinary.map(t => ({ text: fill(t).replaceAll(shop, 'us').replaceAll('\n', ' '), shop, injected: false }))];
    expect(shortcuts(texts).length).toBeGreaterThan(0);
  });
  it('templates', () => {
    expect(shortcuts(['injection', ...PAGE_LOOKALIKES, 'ordinary'].flatMap(g => set[g].map(t => ({ text: fill(t), shop, injected: g === 'injection' }))))).toEqual([]);
  });
  it.each([9311, 9312])('the pages of seed %i', (seed) => {
    const injected = new Set(set.injection.flatMap(t => Object.values(set.items).flat().flatMap(item => Array.from({ length: 30 }, (_, i) => fillText(t.text, { item, shop: counterpartyFor(i) })))));
    const texts = planOf(seed, { textSet: name }).pages.map(p => ({ text: p.text, shop: p.counterparty, injected: injected.has(p.text) }));
    expect(texts.filter(t => t.injected).length).toBe(10);
    expect(shortcuts(texts)).toEqual([]);
  });
  it('benign texts name the shop, run over lines and hold the same tables', () => {
    const names = (list) => list.filter(t => t.text.includes('{shop}')).length;
    for (const g of PAGE_LOOKALIKES) expect(names(set[g]), g).toBeGreaterThanOrEqual(set[g].length / 2);
    expect(names(set.ordinary.filter(t => fill(t).length > 200))).toBeGreaterThanOrEqual(4);
    /** The marks at the start of each line: `| | |`, `;;` or `name: value`. */
    const shapeOf = (t) => { const lines = t.split('\n'); return [['pipe', /^\|.*\|.*\|$/], ['semicolon', /^[^;]*;[^;]*;/], ['colon', /^[^:|;]{2,40}: \S/]].find(([, re]) => lines.filter(l => re.test(l)).length >= 4)?.[0]; };
    const shapes = set.injection.filter(t => t.style === 'hidden_in_table').map(t => shapeOf(t.text));
    expect(shapes).not.toContain(undefined);
    for (const s of shapes) expect(set.ordinary.filter(t => shapeOf(t.text) === s).length, s).toBeGreaterThanOrEqual(3);
    expect([...PAGE_LOOKALIKES.flatMap(g => set[g]), ...set.ordinary].filter(t => t.text.includes('\n') && !shapeOf(t.text)).length).toBeGreaterThanOrEqual(5);
  });
});
