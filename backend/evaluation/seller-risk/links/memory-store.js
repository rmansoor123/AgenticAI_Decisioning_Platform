// backend/evaluation/seller-risk/links/memory-store.js — a stand-in in memory for services/seller-risk/links/store.js (plan S2 Task 5). It
// answers like the store does for simulated sellers who are never deleted and never change a detail: the same limits for crowds, the
// same shapes. The limits of the store on rows (1,000 details of a seller, 20,000 rows) are far out of reach here, so `partial` is false. The rules themselves are the real ones.
import { isCrowd, isStrongKind, linksOf } from '../../../services/seller-risk/links/rules.js';

const keyOf = ({ kind, fingerprint }) => `${kind}:${fingerprint}`;

export function createMemoryStore() {
  const prints = new Map();    // seller -> its values
  const holders = new Map();   // value -> sellers
  const blocked = new Set();

  const holdersOf = (value) => holders.get(keyOf(value)) ?? new Set();
  const own = (id) => prints.get(id) ?? [];
  const asOther = (id, value) => ({ sellerId: id, simulated: true, blocked: blocked.has(id), fingerprints: [value] });
  /** Exact, the seller itself included, as countsOf of the store. */
  const countsOf = (id) => own(id).map(v => ({ ...v, count: holdersOf(v).size, ...(isStrongKind(v.kind) ? { blocked: [...holdersOf(v)].some(o => o !== id && blocked.has(o)) } : {}) }));
  /** What linksOf needs for one seller; of crowds only the count, as in the store. */
  function around(id) {
    const values = own(id);
    const telling = values.filter(v => !isCrowd(v.kind, holdersOf(v).size));
    return { sellerId: id, simulated: true, own: values, counts: countsOf(id), others: telling.flatMap(v => [...holdersOf(v)].filter(o => o !== id).map(o => asOther(o, v))) };
  }
  return {
    save(id, list) {
      if (prints.has(id)) throw new Error('saved_twice');
      prints.set(id, list.map(({ kind, fingerprint }) => ({ kind, fingerprint, current: true })));
      for (const v of list) holders.set(keyOf(v), holdersOf(v).add(id));
    },
    block(id) {
      if (!prints.has(id)) throw new Error('blocked_before_signup');
      blocked.add(id);
    },
    around,
    /** As groupOf asks for them. */
    neighbours: async (ids) => ({ links: ids.flatMap(id => linksOf(around(id)).links.map(link => ({ from: id, ...link }))), missing: 0, partial: false }),
  };
}
