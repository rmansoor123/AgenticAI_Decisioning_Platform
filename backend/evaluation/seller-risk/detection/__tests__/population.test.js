// seller plan S3 Task 2: what the platform would know of a simulated seller. Seeds under 100 only.
import { describe, it, expect, beforeAll } from 'vitest';
import { planSellers } from '../../../../services/seller-risk/simulator/plan.js';
import { linkSellersOf, rowsOf, sellersOf } from '../population.js';

const codes = (r, setting) => r.findings[setting].map(f => f.code);
const LINK_CODES = ['linked_to_blocked', 'near_blocked', 'strong_links_several', 'shared_contact', 'crowd'];
let plan, rows;
beforeAll(async () => { plan = planSellers({ seed: 7, count: 200 }); rows = await rowsOf({ plan, seed: 7 }); });

describe('sellersOf', () => {
  it('every seller in the order of sign-up, in both settings, the same for the same seed', async () => {
    expect(rows.map(r => r.sellerId)).toEqual(plan.sellers.map(s => s.sellerData.sellerId));
    expect(await sellersOf({ seed: 7, count: 200 })).toEqual(rows);
    expect(rows.every(r => Number.isFinite(r.present))).toBe(true);
  });
  it('without a provider no check answers; what is known from links is the same in both settings', () => {
    for (const r of rows) {
      expect(codes(r, 'noProvider').filter(c => !LINK_CODES.includes(c))).toEqual([]);
      expect(codes(r, 'simulatedProvider').filter(c => LINK_CODES.includes(c))).toEqual(codes(r, 'noProvider'));
      expect(codes(r, 'simulatedProvider')).not.toContain('unread');
    }
    expect(rows.some(r => codes(r, 'simulatedProvider').length >= 5)).toBe(true);
  });
  it('says of the truth whether the document is of another country', () => {
    expect(rows.map(r => r.truth.hasForeignDocument)).toEqual(plan.sellers.map(s => s.truth.attributes.documentForeign));
  });
  it('a label changes no finding', async () => {
    const turned = { ...plan, sellers: plan.sellers.map(s => ({ ...s, truth: { ...s.truth, class: s.truth.class === 'fraud' ? 'honest' : 'fraud' } })) };
    expect((await rowsOf({ plan: turned, seed: 7 })).map(r => r.findings)).toEqual(rows.map(r => r.findings));
  });
  it('later sellers change nothing for earlier ones, and nobody is linked to a seller who comes later', async () => {
    const half = await rowsOf({ plan: { ...plan, sellers: plan.sellers.slice(0, 120) }, seed: 7 });
    expect(half.map(r => r.findings)).toEqual(rows.slice(0, 120).map(r => r.findings));
    expect(codes(rows[0], 'noProvider')).toEqual([]);
  });
  it('only the second of a returning pair can be linked to a blocked seller', async () => {
    const back = new Set(plan.sellers.filter(s => s.truth.attributes.bannedBefore).map(s => s.sellerData.sellerId));
    const linked = rows.filter(r => codes(r, 'noProvider').some(c => c.endsWith('_blocked')));
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.every(r => back.has(r.sellerId))).toBe(true);
  });
  it('a seed that is none is refused', async () => { await expect(sellersOf({ seed: 'x', count: 200 })).rejects.toThrow(); });
});

describe('linkSellersOf', () => {
  it('has links only, and honest sellers among those near a blocked one', async () => {
    const found = await linkSellersOf({ seed: 7 });
    for (const r of found) expect(r.findings.every(f => f.group === 'links')).toBe(true);
    const near = found.filter(r => r.findings.some(f => ['linked_to_blocked', 'near_blocked'].includes(f.code)));
    expect(new Set(near.map(r => r.truth.class))).toEqual(new Set(['fraud', 'honest']));
  });
});
