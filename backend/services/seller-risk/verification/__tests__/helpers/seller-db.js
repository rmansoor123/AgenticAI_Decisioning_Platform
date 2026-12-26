// verification-db.js with the table `sellers` beside it. The two statements of the renewal, for the assessment and for the review priority, are carried out as Postgres would: jsonb is
// compared without regard to the order of keys. The real statements run on Postgres in the controller's script.
import { isDeepStrictEqual } from 'node:util';
import { verificationDb } from './verification-db.js';

export const RENEW = "UPDATE sellers SET data = jsonb_set(data, '{honestAssessment}', ?::jsonb, true) WHERE seller_id = ? AND data->'honestAssessment' = ?::jsonb";

export const PRIORITY = "UPDATE sellers SET data = jsonb_set(data, '{reviewPriority}', ?::jsonb, true) WHERE seller_id = ? AND data->'honestAssessment' = ?::jsonb AND COALESCE(data->'linkAssessment', 'null'::jsonb) = ?::jsonb AND COALESCE(data->'reviewPriority', 'null'::jsonb) = ?::jsonb";

export const LACKING = "SELECT DISTINCT v.seller_id FROM seller_verifications v JOIN sellers s ON s.seller_id = v.seller_id WHERE v.seller_id > ? AND v.state = 'finished' AND v.told_at IS NOT NULL AND v.result->>'outcome' IN ('confirmed', 'contradicted') AND s.data->'honestAssessment' IS NOT NULL AND NOT COALESCE(s.data->'honestAssessment'->'verification'->'results' @> jsonb_build_array(v.result), FALSE) ORDER BY v.seller_id LIMIT ?";

export function sellerDb(options) {
  const v = verificationDb(options);
  const sellers = new Map();
  const hooks = { onRead: null, onRenew: null, onPriority: null, sellersDown: false };
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const check = () => { if (hooks.sellersDown) throw Object.assign(new Error('terminated: ann invented'), { code: '57P01' }); };
  const renewals = [];
  const db = {
    async raw(sql, params) {
      if (!sql.startsWith('SELECT DISTINCT')) return v.db.raw(sql, params);
      if (sql.replace(/\s+/g, ' ') !== LACKING) throw new Error('unknown query');
      hooks.lackingAsked = (hooks.lackingAsked ?? 0) + 1;
      const [after, limit] = params;
      const isLacking = (r) => r.seller_id > after && r.state === 'finished' && r.told_at !== null && ['confirmed', 'contradicted'].includes(JSON.parse(r.result)?.outcome)
        && sellers.get(r.seller_id)?.honestAssessment !== undefined && !(sellers.get(r.seller_id).honestAssessment?.verification?.results ?? []).some(x => isDeepStrictEqual(x, JSON.parse(r.result)));
      return [...new Set(v.rows().filter(isLacking).map(r => r.seller_id))].sort().slice(0, limit).map(seller_id => ({ seller_id }));
    },
    async run(sql, params) {
      if (!sql.startsWith('UPDATE sellers')) return v.db.run(sql, params);
      check();
      const text = sql.replace(/\s+/g, ' ');
      if (text === PRIORITY) {
        await hooks.onPriority?.();
        const [made, sellerId, ...was] = params, held = sellers.get(sellerId);
        const isSame = held !== undefined && ['honestAssessment', 'linkAssessment', 'reviewPriority'].every((f, i) => isDeepStrictEqual(held[f] ?? null, JSON.parse(was[i])));
        if (isSame) held.reviewPriority = JSON.parse(made);
        return { changes: isSame ? 1 : 0 };
      }
      if (text !== RENEW) throw new Error(`unknown statement: ${text}`);
      await hooks.onRenew?.();
      const [next, id, held] = params, row = sellers.get(id);
      const changes = row?.honestAssessment !== undefined && isDeepStrictEqual(row.honestAssessment, JSON.parse(held)) ? 1 : 0;
      if (changes) row.honestAssessment = JSON.parse(next);
      renewals.push(changes);
      return { changes };
    },
    async getById(table, field, id) {
      check();
      if (table !== 'sellers' || field !== 'seller_id') throw new Error('unknown read');
      const row = sellers.has(id) ? { seller_id: id, data: copy(sellers.get(id)) } : null;
      await hooks.onRead?.();
      return row;
    },
  };
  return { ...v, db, sellers, hooks, renewals, put: (id, data) => sellers.set(id, copy({ sellerId: id, ...data })) };
}
