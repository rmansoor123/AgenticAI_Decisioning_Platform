// backend/evaluation/shared/memory-query-db.js
// An in-memory db_ops double that implements query(table, where, params, limit) for the subset of SQL the safety, messaging
// and account-security stores emit. Rows come back newest first (ORDER BY created_at DESC: an upsert keeps the row's
// original position, like Postgres keeps created_at). Used by unit tests and by offline evaluation replays only (plan
// ATO-2 ruling 19): production code never imports it (memory-query-db-guard.test.js). recordCalls (default true) records
// every call so tests can assert indexed lookups; replays pass false.
const FIELD = String.raw`data->>'(\w+)'`;
const CLAUSES = [
  [new RegExp(`^${FIELD} = \\?$`), (m) => ({ fields: [m[1]], op: 'eq', arity: 1 })],
  [new RegExp(`^${FIELD} >= \\?$`), (m) => ({ fields: [m[1]], op: 'gte', arity: 1 })],
  [new RegExp(`^${FIELD} < \\?$`), (m) => ({ fields: [m[1]], op: 'lt', arity: 1 })],
  [/^data->'(\w+)'->>'(\w+)' = \?$/, (m) => ({ fields: [m[1], m[2]], op: 'nested', arity: 1 })],
  [/^data->'(\w+)' @> \?::jsonb$/, (m) => ({ fields: [m[1]], op: 'contains', arity: 1 })],
  [new RegExp(`^${FIELD} IN \\(((?:\\?, )*\\?)\\)$`), (m) => ({ fields: [m[1]], op: 'in', arity: m[2].split(',').length })],
  [new RegExp(`^COALESCE\\(${FIELD}, ${FIELD}\\) <= \\?$`), (m) => ({ fields: [m[1], m[2]], op: 'lte', arity: 1 })],
  [new RegExp(`^\\(${FIELD}\\)::bigint >= \\?$`), (m) => ({ fields: [m[1]], op: 'numgte', arity: 1 })],
  [new RegExp(`^\\(${FIELD}\\)::bigint <= \\?$`), (m) => ({ fields: [m[1]], op: 'numlte', arity: 1 })],
  [new RegExp(`^\\(${FIELD}\\)::bigint < \\?$`), (m) => ({ fields: [m[1]], op: 'numlt', arity: 1 })]
];

function compile(where) {
  if (!where) return [];
  return where.split(' AND ').map((part) => {
    const clause = part.trim().replace(/^\((.*)\)$/, '$1');
    for (const [re, build] of CLAUSES) {
      const m = re.exec(clause);
      if (m) return build(m);
    }
    throw new Error(`memory-query-db: unsupported clause "${clause}"`);
  });
}

export function fakeQueryDb({ slow = false, unique = {}, appendOnly = [], recordCalls = true } = {}) {
  const tick = () => (slow ? new Promise(r => setImmediate(r)) : null);
  const tables = new Map();
  const calls = [];
  const record = (c) => { if (recordCalls) calls.push(c); };
  const t = (n) => { if (!tables.has(n)) tables.set(n, new Map()); return tables.get(n); };
  const appendOnlyRule = (n) => appendOnly.map(a => (typeof a === 'string' ? { table: a } : a)).find(a => a.table === n) || null;
  return {
    tables,
    calls,
    insert: async (n, _pk, id, data) => {
      record({ op: 'insert', table: n });
      await tick();
      if (appendOnlyRule(n) && t(n).has(id)) throw Object.assign(new Error(`${n} is append-only (UPDATE rejected)`), { code: 'P0001' });
      for (const field of unique[n] || []) {
        for (const [otherId, row] of t(n)) {
          if (otherId !== id && row.data[field] !== undefined && String(row.data[field]) === String(data[field])) {
            throw Object.assign(new Error(`duplicate key value violates unique constraint on ${field}`), { code: '23505' });
          }
        }
      }
      t(n).set(id, { data: structuredClone(data) });
    },
    count: async (n) => { record({ op: 'count', table: n }); return t(n).size; },
    getById: async (n, _pk, id) => { record({ op: 'getById', table: n }); await tick(); return t(n).get(id) || null; },
    // Like SQL UPDATE: replaces data of an existing row only (no upsert).
    update: async (n, _pk, id, data) => { record({ op: 'update', table: n }); await tick(); if (t(n).has(id)) t(n).get(id).data = structuredClone(data); },
    getAll: async (n) => { record({ op: 'getAll', table: n }); return [...t(n).values()].reverse(); },
    delete: async (n, _pk, id) => {
      record({ op: 'delete', table: n });
      const rule = appendOnlyRule(n);
      if (rule && !(rule.allowDelete && t(n).has(id) && rule.allowDelete(t(n).get(id).data))) throw Object.assign(new Error(`${n} is append-only (DELETE rejected)`), { code: 'P0001' });
      t(n).delete(id);
    },
    query: async (n, where = '', params = [], limit = 100) => {
      record({ op: 'query', table: n, where, params: [...params], limit });
      await tick();
      const clauses = compile(where);
      const rows = [...t(n).values()].reverse().filter(({ data }) => {
        let i = 0;
        return clauses.every((c) => {
          const args = params.slice(i, i + c.arity);
          i += c.arity;
          if (c.op === 'contains') { const arr = data[c.fields[0]]; const want = JSON.parse(String(args[0])); return Array.isArray(arr) && want.every(x => arr.includes(x)); }
          if (c.op === 'nested') { const x = data[c.fields[0]]?.[c.fields[1]]; return x !== null && x !== undefined && String(x) === String(args[0]); }
          const v = c.fields.map(f => data[f]).find(x => x !== null && x !== undefined);
          const s = v === null || v === undefined ? null : String(v);
          if (c.op === 'eq') return s === String(args[0]);
          if (c.op === 'in') return s !== null && args.map(String).includes(s);
          if (c.op === 'gte') return s !== null && s >= String(args[0]);
          if (c.op === 'lt') return s !== null && s < String(args[0]);
          if (c.op === 'lte') return s !== null && s <= String(args[0]);
          if (c.op === 'numgte') return v !== null && v !== undefined && Number(v) >= Number(args[0]);
          if (c.op === 'numlte') return v !== null && v !== undefined && Number(v) <= Number(args[0]);
          if (c.op === 'numlt') return v !== null && v !== undefined && Number(v) < Number(args[0]);
          return false;
        });
      });
      return rows.slice(0, limit);
    }
  };
}

export const createMemoryQueryDb = fakeQueryDb;
