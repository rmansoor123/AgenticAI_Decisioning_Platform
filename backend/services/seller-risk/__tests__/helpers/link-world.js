// Sellers in a small database for the tests of "Linked sellers" (plan S2 Task 6): the real store, the real assessment and the real view, so
// that no answer is made by hand. Every seller is ACTIVE until it is told otherwise.
import { sqliteDb, KEY } from '../../links/__tests__/helpers/sqlite-db.js';
import { createLinkStore } from '../../links/store.js';
import { assessLinks } from '../../links/assess.js';
import { fingerprintsOf } from '../../links/fingerprint.js';
import { linkedSellersView } from '../../linked-view.js';

export const AT = '2026-12-25T12:00:00.000Z';
export const ACCOUNT = '4837201955', TAX = '94-8372019', MAIL = 'ann@bluebird-toys.co.uk', PHONE = '+1 415 555 2671';
/** Different account numbers. */
export const account = (n) => `48372${String(10007 + n * 37)}`;
const taxId = (n) => `94-${String(8372019 + n * 41)}`;
const copy = (x) => JSON.parse(JSON.stringify(x));
const rowOf = (details, more) => ({ country: 'US', ...(details.accountNumber && { routingNumber: '021000021' }), ...details, ...more });

export function linkWorld({ simulated = false } = {}) {
  const { put, row, sqlite, db } = sqliteDb();
  const store = createLinkStore({ db, isPostgres: () => true });
  const world = {
    /** details: one after the other, the last ones are those of today */
    async add(id, ...details) {
      for (const [i, d] of details.entries()) {
        put(id, rowOf(d, { simulated }));
        await store.saveFingerprints(id, fingerprintsOf(row(id), { key: KEY }), { simulated, at: `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z` });
      }
    },
    /** stored, but its details were never read */
    unread: (id, details) => put(id, rowOf(details, { simulated })),
    set: (id, change) => put(id, { ...row(id), ...change }),
    block: (id) => world.set(id, { status: 'BLOCKED' }),
    remove: (id) => sqlite.prepare('DELETE FROM sellers WHERE seller_id = ?').run(id),
    /** The assessment as it is stored. change: a store that behaves differently */
    async assess(id = 'ME', { change = (s) => s, key = KEY } = {}) {
      const seller = row(id);
      return copy(await assessLinks({ sellerId: id, seller, prints: key ? fingerprintsOf(seller, { key }) : null, at: AT, store: change(store), groupUntil: performance.now() + 5000 }));
    },
    view: (linkAssessment) => linkedSellersView({ linkAssessment }, store),
  };
  return world;
}

/** ME with n accounts, each shared with nine others: more links than are stored. */
export async function manyLinks(world, n = 7) {
  await world.add('ME', ...Array.from({ length: n }, (_, a) => ({ accountNumber: account(a) })));
  for (let i = 0; i < n * 9; i++) await world.add(`S${String(i).padStart(3, '0')}`, { accountNumber: account(Math.floor(i / 9)) });
}
/** 27 sellers linked with ME, and 243 linked with those. */
export async function largeGroup(world) {
  await world.add('ME', ...[0, 1, 2].map(a => ({ accountNumber: account(a) })));
  for (let i = 0; i < 27; i++) await world.add(`N${i}`, { accountNumber: account(Math.floor(i / 9)), taxId: taxId(i) });
  for (let i = 0; i < 243; i++) await world.add(`F${i}`, { taxId: taxId(Math.floor(i / 9)) });
}
