// seller plan S3 Task 2: the tables. All sellers here are made by hand.
import { describe, it, expect } from 'vitest';
import { scoreOf } from '../score.js';

const look = (priority, sum, notes = []) => ({ priority, sum, notes });
const row = (seed, cls, at, over = {}) => ({ seed, truth: { class: cls, kind: cls === 'fraud' ? 'shell_company' : null, country: 'US', ...over.truth }, look: at, ...over });
const queue = (seed) => [row(seed, 'honest', look('normal', 5)), row(seed, 'fraud', look('normal', 5)), row(seed, 'honest', look('high', 9)), row(seed, 'fraud', look('high', 20)),
  row(seed, 'honest', look('low', -5)), row(seed, 'fraud', look('normal', 5)), row(seed, 'honest', look('normal', 0)), row(seed, 'honest', look('normal', 0)), row(seed, 'honest', look('normal', 0)), row(seed, 'honest', look('normal', 0)), row(seed, 'honest', look('normal', 0)), row(seed, 'honest', look('normal', 0))];

describe('the first quarter of the queue', () => {
  it('each seed is a queue of its own; the same rank goes by arrival, and the tie at the border is told', () => {
    const { firstQuarter } = scoreOf([...queue(1), ...queue(2)]);
    // three of twelve: 20, 9 and the first of three with 5 (an honest one)
    expect(firstQuarter.found).toMatchObject({ count: 2, of: 6, groups: 2 });
    expect(firstQuarter.reviewed).toBe(6);
    expect(firstQuarter.tieAtTheBorder).toEqual({ sellers: 6, taken: 2, fraudsters: 4, foundIfFraudstersLast: 2, foundIfFraudstersFirst: 4, foundOnAverage: 3.33, rateOnAverage: 0.5556 });
  });
  it('no tie at the border: nobody is in it', () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(1, i < 2 ? 'fraud' : 'honest', look('normal', 8 - i)));
    expect(scoreOf(rows).firstQuarter.tieAtTheBorder).toMatchObject({ sellers: 0, taken: 0, foundIfFraudstersLast: 2, foundIfFraudstersFirst: 2, foundOnAverage: 2 });
  });
  it('by kind of fraud', () => { expect(scoreOf(queue(1)).firstQuarter.byKind.shell_company).toMatchObject({ count: 1, of: 3 }); });
  it('an order without priorities has only the quarter', () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ seed: 1, truth: { class: i % 4 === 0 ? 'fraud' : 'honest', kind: null, country: 'US' }, look: { sum: 0 } }));
    const s = scoreOf(rows);
    expect(Object.keys(s)).toEqual(['firstQuarter']);
    expect(s.firstQuarter.found).toMatchObject({ count: 1, of: 2 });
  });
});

describe('priorities', () => {
  it('honest sellers with and without a foreign document', () => {
    const of = (hasForeignDocument, at) => row(1, 'honest', look(at, 0), { truth: { class: 'honest', kind: null, country: 'US', hasForeignDocument } });
    const { honestHigh } = scoreOf([row(1, 'fraud', look('high', 9)), of(true, 'high'), of(true, 'normal'), of(false, 'normal')]);
    expect(honestHigh.foreignDocument).toMatchObject({ with: { count: 1, of: 2 }, without: { count: 0, of: 1 } });
  });
  it('fraudsters and honest sellers in each, by kind of lookalike, and too little known', () => {
    const rows = [...queue(1), row(1, 'honest', look('high', 9), { truth: { class: 'honest', kind: 'name_changed', country: 'US' } }), row(1, 'honest', look('normal', 0, ['too_little_known']))];
    const { priorities, tooLittleKnown, honestHigh } = scoreOf(rows);
    expect(priorities.fraud).toMatchObject({ high: { count: 1, of: 3 }, normal: { count: 2 }, low: { count: 0 } });
    expect(honestHigh.all).toMatchObject({ count: 2, of: 11 });
    expect(honestHigh.byKind.name_changed).toMatchObject({ count: 1, of: 1 });
    expect(tooLittleKnown).toMatchObject({ honest: { count: 1, of: 11 }, fraud: { count: 0, of: 3 } });
  });
  it('a country counts with 40 honest sellers or more, against the average of all', () => {
    const honest = (n, country, high) => Array.from({ length: n }, (_, i) => row(1, 'honest', look(i < high ? 'high' : 'normal', 0), { truth: { class: 'honest', kind: null, country } }));
    const { countries } = scoreOf([row(1, 'fraud', look('high', 9)), ...honest(200, 'US', 10), ...honest(40, 'NG', 8), ...honest(39, 'IN', 39)]);
    expect(countries.US).toMatchObject({ honest: 200, isMeasured: true });
    expect(countries.NG).toMatchObject({ honest: 40, isMeasured: true, aboveAverage: Math.round((0.2 - 57 / 279) * 1e4) / 1e4 });
    expect(countries.IN.isMeasured).toBe(false);
  });
});
