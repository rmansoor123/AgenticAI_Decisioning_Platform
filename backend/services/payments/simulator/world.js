// backend/services/payments/simulator/world.js — the seeded actors: accounts with persona, country, account age, devices,
// home and mobile IPs, a home address (keyed hash + country) and a card. Households (2-3 members) share the first member's
// address and card, and sometimes its device. Guaranteed lookalikes: one- and ten-day-old legitimate accounts; two prepaid
// holders. `benignBins` collects the BINs legitimate checkouts actually used (attack cards are drawn from them).
import { createRng } from '../../ato/simulator/rng.js';
import { normalizeAddress } from '../../../agents/core/payment-risk/hashing.js';
import { BINS, binInfo } from '../bins.js';
import { COUNTRIES, COUNTRY_WEIGHTS, DAY, HOUR } from './catalog.js';
import { assignPersonas } from './personas.js';
import { buyerIdFor, deviceFingerprintFor, vaultSecretFor, addressFor } from './ids.js';

export const addressHash = (hasher, runId, key) => hasher.hash('address', normalizeAddress(addressFor(runId, key)));

export function makeCard({ rng, hasher, runId, key, country = null, type = null, bin = null, last4 = null }) {
  let pool = bin ? BINS.filter(b => b.bin === bin) : BINS.filter(b => (!country || b.country === country) && (!type || b.type === type));
  if (!pool.length) pool = BINS.filter(b => !type || b.type === type);
  const pick = rng.pick(pool);
  return { key, bin: pick.bin, info: binInfo(pick.bin), last4: last4 ?? String(rng.int(0, 9999)).padStart(4, '0'), fingerprint: hasher.hash('card', vaultSecretFor(runId, key)) };
}

export function buildWorld({ runId, seed, hasher, count, windows, alloc }) {
  const rng = createRng(`${seed}:world`);
  const personas = assignPersonas(count, rng);
  const buyers = personas.map((persona, i) => {
    const country = rng.weighted(COUNTRY_WEIGHTS);
    // uniform millisecond offsets: no account class lands on a whole hour (attack accounts draw theirs the same way)
    const createdMs = persona === 'new_legit' ? windows.anchor - rng.int(2 * HOUR, 6 * DAY) : windows.anchor - rng.int(60 * DAY, 2000 * DAY);
    const devices = [deviceFingerprintFor(runId, `b${i}:d0`)];
    if (rng.chance(0.4)) devices.push(deviceFingerprintFor(runId, `b${i}:d1`));
    const type = rng.chance(0.08) ? 'prepaid' : rng.chance(0.7) ? 'credit' : 'debit';
    return {
      index: i, buyerId: buyerIdFor(runId, `b${i}`), persona, country, createdMs, devices,
      homeIp: alloc.ip('residential', `home:${i}`), mobileIp: alloc.ip('mobile', `mobile:${i}`),
      home: { hash: addressHash(hasher, runId, `home:${i}`), country },
      abroad: persona === 'traveller' ? rng.pick(COUNTRIES.filter(c => c !== country)) : null,
      cards: [makeCard({ rng, hasher, runId, key: `b${i}:c0`, country, type })], sharedCard: null, n: 0
    };
  });
  const [fresh, fresh2] = buyers.filter(b => b.persona === 'new_legit');
  const [, , fresh3] = buyers.filter(b => b.persona === 'new_legit');
  if (fresh) fresh.createdMs = windows.anchor - rng.int(3 * HOUR, 12 * HOUR);      // a few-hours-old legitimate account
  if (fresh2) fresh2.createdMs = windows.anchor - rng.int(DAY, 2 * DAY);           // a one-day-old one
  if (fresh3) fresh3.createdMs = windows.anchor - rng.int(10 * DAY, 11 * DAY);     // and a ten-day-old one
  const prepaid = buyers.filter(b => b.cards[0].info.type === 'prepaid').length;
  for (const b of buyers.filter(x => x.persona === 'regular').slice(0, Math.max(0, 2 - prepaid))) b.cards[0] = makeCard({ rng, hasher, runId, key: `b${b.index}:c0`, country: b.country, type: 'prepaid' });
  const hh = buyers.filter(b => b.persona === 'household');
  for (let g = 0; g < hh.length;) {
    const left = hh.length - g;
    let size = left <= 3 ? left : rng.int(2, 3);
    if (left - size === 1) size = 2;
    const [first, ...rest] = hh.slice(g, g + size);
    for (const m of rest) {
      m.country = rng.chance(0.5) ? first.country : rng.pick(COUNTRIES.filter(c => c !== first.country));   // members may keep their own account country
      m.home = first.home;
      m.homeIp = first.homeIp;
      m.sharedCard = first.cards[0];
      if (rng.chance(0.4)) m.devices.push(first.devices[0]);
    }
    g += size;
  }
  // expats keep an account country that differs from where they live and pay (a mismatch is a signal, not a tell)
  const householdIds = new Set(hh.map(b => b.buyerId));
  const eligible = buyers.filter(b => ['regular', 'gifter', 'new_legit'].includes(b.persona) && !householdIds.has(b.buyerId));
  eligible.forEach((b, k) => { if (k < 2 || rng.chance(0.03)) b.country = rng.pick(COUNTRIES.filter(c => c !== b.home.country)); });
  return { buyers, victimIds: new Set(), households: hh, benignBins: new Set() };
}
