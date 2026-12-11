// backend/evaluation/safety/benchmarks/memory-db.js
/** In-memory db_ops for benchmark runtimes (D2): verdicts and containment events of a test configuration never reach
 *  Postgres. Same method names and row shape ({ data }) as the database factory; query() is deliberately unsupported. */
export function createMemoryDb() {
  const tables = new Map();
  const t = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  return {
    tables,
    async insert(table, _pk, id, data) { t(table).set(id, structuredClone(data)); return { changes: 1 }; },
    async getById(table, _pk, id) { const d = t(table).get(id); return d === undefined ? null : { data: structuredClone(d) }; },
    async getAll(table, limit = 100, offset = 0) {
      return [...t(table).values()].reverse().slice(offset, offset + limit).map(data => ({ data: structuredClone(data) }));
    },
    async update(table, _pk, id, data) { if (!t(table).has(id)) return { changes: 0 }; t(table).set(id, structuredClone(data)); return { changes: 1 }; },
    async delete(table, _pk, id) { return { changes: t(table).delete(id) ? 1 : 0 }; },
    async count(table) { return t(table).size; },
    async query() { throw new Error('memory db: query() is not supported in benchmark runtimes'); }
  };
}
