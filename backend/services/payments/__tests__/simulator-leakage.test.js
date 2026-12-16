// R4 / ruling 13: no emitted value separates attack from benign by construction. Every value class an attack checkout or
// its issuer result shows also occurs in benign traffic (two seeds), and the event shapes are identical.
import { describe, it, expect } from 'vitest';
import { planRun } from '../simulator/plan.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { binInfo } from '../bins.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';

const hasher = createKeyedHasher('cd'.repeat(32));
const MERCHANTS = Array.from({ length: 8 }, (_, i) => `SLR-L${String.fromCharCode(65 + i)}`);
const LINKED = [{ ip: '198.19.4.7', networkType: 'hosting', country: 'NL' }, { ip: '198.18.2.2', networkType: 'vpn', country: 'DE' }];
const DAY = 86400e3;

function classes(seed) {
  const p = planRun({ runId: `PSIM-${seed}-20261210T1200`, seed, hasher, merchants: MERCHANTS, buyers: 80, anchorMs: Date.parse('2026-12-10T12:00:00.000Z'), minutes: 60, historyDays: 7, atoLinked: LINKED });
  const attackIds = new Set(p.labels.filter(l => l.pattern !== 'friendly_fraud').flatMap(l => l.checkoutIds));
  const issuerOf = new Map(p.events.filter(e => e.topic === ISSUER_TOPIC).map(e => [e.value.checkoutId, e.value]));
  const sets = { attack: {}, benign: {} };
  const add = (side, k, v) => { (sets[side][k] ||= new Set()).add(String(v)); };
  const shipCount = new Map();
  for (const e of p.events.filter(x => x.topic === CHECKOUT_TOPIC)) {
    const v = e.value; const side = attackIds.has(v.checkoutId) ? 'attack' : 'benign';
    const set = shipCount.get(v.shipping.hash) || new Set(); set.add(v.buyerId); shipCount.set(v.shipping.hash, set);
    const i = issuerOf.get(v.checkoutId);
    const age = (Date.parse(v.ts) - Date.parse(v.account.createdAt)) / DAY;
    const cls = i.decision === 'approved' ? 'approved' : i.decision === 'not_authorized' ? 'not_authorized' : `declined:${i.responseCode}`;
    const pairs = [['networkType', v.network.networkType], ['resaleClass', v.items.resaleClass], ['cardType', binInfo(v.card.bin).type], ['channel', v.channel],
      ['itemCount', v.items.count], ['small', v.amount.value <= 5], ['ageBucket', age < 3 ? 'lt3' : age < 30 ? 'lt30' : 'old'], ['bin', v.card.bin],
      ['ship', v.billing.hash === v.shipping.hash ? 'none' : v.billing.country === v.shipping.country ? 'same' : 'cross'], ['binIpCountry', binInfo(v.card.bin).country === v.network.ipCountry],
      ['merchant', v.merchantId], ['issuer', cls], ['threeDS', i.threeDS.outcome], ['keys', Object.keys(v).sort().join(',')]];
    for (const [k, val] of pairs) add(side, k, val);
    add(side, 'linkedIp', LINKED.some(l => l.ip === v.ip));
  }
  return { sets, shipCount, p, attackIds };
}

describe('simulator leakage', () => {
  for (const seed of [101, 202]) {
    it(`seed ${seed}: every attack value class also occurs in benign traffic`, () => {
      const { sets } = classes(seed);
      for (const [k, values] of Object.entries(sets.attack)) for (const v of values) expect(sets.benign[k]?.has(v), `${k}=${v}`).toBe(true);
    });
    it(`seed ${seed}: shared shipping addresses also occur among benign accounts (households)`, () => {
      const { shipCount, p, attackIds } = classes(seed);
      const benignShared = [...shipCount.entries()].filter(([hash, buyers]) => buyers.size > 1 && p.events.some(e => e.topic === CHECKOUT_TOPIC && e.value.shipping.hash === hash && !attackIds.has(e.value.checkoutId)));
      expect(benignShared.length).toBeGreaterThan(0);
    });
  }
  it('the issuer event shape is identical for attack and benign checkouts', () => {
    const { p, attackIds } = classes(101);
    const shapes = (side) => new Set(p.events.filter(e => e.topic === ISSUER_TOPIC && attackIds.has(e.value.checkoutId) === side).map(e => Object.keys(e.value).sort().join(',')));
    expect(shapes(true)).toEqual(shapes(false));
  });
});
