// buyer risk B3a: when two buyer accounts are linked, how strongly, and what is said about it.
import { describe, it, expect } from 'vitest';
import { linksFrom, CROWD_LIMIT, WEAK_CROWD_LIMIT, HARMLESS_REASONS, KINDS } from '../rules.js';

const D1 = '2026-12-01T10:00:00.000Z', D1b = '2026-12-01T20:00:00.000Z', D5 = '2026-12-05T10:00:00.000Z';
const often = { rows: 2, firstAt: D1, lastAt: D5 }, once = { rows: 1, firstAt: D1, lastAt: D1 };
const holder = (buyerId, seen = often) => ({ buyerId, ...seen });
const value = (kind, holders, more = {}) => ({ kind, accounts: holders.length + 1, ...often, holders, ...more });
const strengths = (source, ...values) => linksFrom({ source, values }).links.map(l => [l.buyerId, l.strength, l.kinds.join('+')]);

describe('strength', () => {
  it('Payments: card and device are strong, one of them is possible', () => {
    expect(strengths('pay_checkouts', value('card', [holder('B')]), value('device', [holder('B'), holder('C')]))).toEqual([['B', 'strong', 'card+device'], ['C', 'possible', 'device']]);
    expect(strengths('pay_checkouts', value('card', [holder('B', once)]))).toEqual([['B', 'possible', 'card']]);
  });
  it('an address or an internet address links nobody, alone or together; it stands beside a link', () => {
    for (const kinds of [['ip'], ['shippingAddress'], ['billingAddress'], ['shippingAddress', 'billingAddress', 'ip']]) expect(strengths('pay_checkouts', ...kinds.map(k => value(k, [holder('B')])))).toEqual([]);
    const [link] = linksFrom({ source: 'pay_checkouts', values: [value('ip', [holder('B')]), value('card', [holder('B')])] }).links;
    expect(link).toMatchObject({ strength: 'possible', kinds: ['card'], alsoShared: ['ip'] });
  });
  it('transactions, which anybody can enter: never strong, and weak unless both accounts used it on more than one day', () => {
    expect(strengths('transactions', value('device', [holder('B')]))).toEqual([['B', 'possible', 'device']]);
    expect(strengths('transactions', value('device', [holder('B', once)]))).toEqual([['B', 'weak', 'device']]);
    expect(strengths('transactions', value('device', [holder('B')], once))).toEqual([['B', 'weak', 'device']]);
    expect(strengths('transactions', value('device', [holder('B', { rows: 40, firstAt: D1, lastAt: D1b })]))).toEqual([['B', 'weak', 'device']]);
    expect(strengths('transactions', value('device', [holder('B')]), value('shippingAddress', [holder('B')]), value('ip', [holder('B')]))).toEqual([['B', 'possible', 'device']]);
  });
  it('two devices in common are one kind', () => {
    const { links } = linksFrom({ source: 'transactions', values: [value('device', [holder('B', once)]), value('device', [holder('B')])] });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ strength: 'possible', kinds: ['device'], values: 2 });
  });
});

describe('crowds', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => holder(`B${String(i).padStart(2, '0')}`));
  it('up to the limit a card links, above it nobody, and the crowd is told', () => {
    expect(linksFrom({ source: 'pay_checkouts', values: [value('card', many(CROWD_LIMIT - 1))] }).links).toHaveLength(CROWD_LIMIT - 1);
    const crowd = linksFrom({ source: 'pay_checkouts', values: [value('card', [], { accounts: CROWD_LIMIT + 1 })] });
    expect(crowd.links).toEqual([]);
    expect(crowd.shared).toEqual([{ kind: 'card', accounts: CROWD_LIMIT + 1, crowd: true }]);
  });
  it('an address counts its accounts without naming them; the crowd limit is lower', () => {
    expect(linksFrom({ source: 'pay_checkouts', values: [value('shippingAddress', many(3)), value('ip', [], { accounts: WEAK_CROWD_LIMIT + 1 }), value('device', [])] }).shared)
      .toEqual([{ kind: 'shippingAddress', accounts: 4, crowd: false }, { kind: 'ip', accounts: WEAK_CROWD_LIMIT + 1, crowd: true }]);
  });
  it('a crowd whose holders were given all the same links nobody', () => {
    expect(linksFrom({ source: 'pay_checkouts', values: [value('card', many(CROWD_LIMIT))] }).links).toEqual([]);
  });
});

describe('what is said', () => {
  it('every kind has harmless reasons, and every link names those of its kinds', () => {
    for (const kind of Object.keys(KINDS)) expect(HARMLESS_REASONS[kind].length).toBeGreaterThan(0);
    const [pay] = linksFrom({ source: 'pay_checkouts', values: [value('card', [holder('B')]), value('shippingAddress', [holder('B')])] }).links;
    expect(pay.reasons).toEqual([...HARMLESS_REASONS.card, ...HARMLESS_REASONS.shippingAddress]);
    const [tx] = linksFrom({ source: 'transactions', values: [value('device', [holder('B')])] }).links;
    expect(tx.reasons).toContain('entered_without_login');
    expect(tx.text).toMatch(/Anybody can enter/);
  });
  it('says that accounts share something, never that they are one person, and never fraud', () => {
    for (const source of ['pay_checkouts', 'transactions']) {
      for (const { text } of linksFrom({ source, values: [value('card', [holder('B')]), value('device', [holder('B'), holder('C', once)])] }).links) {
        expect(text).toMatch(/^These accounts share a /);
        expect(text).toMatch(/does not say who uses them/);
        expect(text).not.toMatch(/fraud|same person|suspicious|abuse|criminal/i);
      }
    }
  });
  it('tells on how many rows of each side it rests; strong links first', () => {
    const { links } = linksFrom({ source: 'pay_checkouts', values: [value('card', [holder('A', once), holder('Z')]), value('device', [holder('Z', once)], { rows: 7 })] });
    expect(links.map(l => l.buyerId)).toEqual(['Z', 'A']);
    expect(links[0].rows).toEqual({ own: 7, other: 2 });
  });
});

it('refuses what it cannot read instead of finding no links', () => {
  for (const input of [undefined, {}, { source: 'x', values: [] }, { source: 'transactions', values: null }, { source: 'transactions', values: [{ kind: 'name', accounts: 2, ...often, holders: [] }] }, { source: 'transactions', values: [value('device', [holder('')])] }, { source: 'transactions', values: [value('device', [], { accounts: 0 })] }]) {
    expect(() => linksFrom(input)).toThrow(/buyer_links_input_invalid/);
  }
});
