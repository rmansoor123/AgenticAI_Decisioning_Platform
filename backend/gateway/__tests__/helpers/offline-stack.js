// backend/gateway/__tests__/helpers/offline-stack.js — stands in for Postgres, Kafka and Redis in the rehearsal of an integration suite
// (kya-4-rehearsal.test.js). It copies what such a suite relies on and nothing more: JSONB does not keep the order of keys, a unique index
// refuses with 23505, a consumer group sees what is produced after it was created, SET NX and SCAN. It proves nothing about the real ones.
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { MemoryRedis } from '../../../evaluation/kya/memory-redis.js';

/** Shorter keys first, then by bytes, at every depth: the order JSONB stores. */
const asJsonb = (v) => (Array.isArray(v) ? v.map(asJsonb) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).map(k => [k, asJsonb(v[k])])) : v);

export function offlineDb({ unique }) {
  const db = fakeQueryDb({ slow: true, unique, recordCalls: false });
  const { insert, update } = db;
  const stored = (data) => asJsonb(JSON.parse(JSON.stringify(data)));
  db.insert = (table, pk, id, data) => insert(table, pk, id, stored(data));
  db.update = (table, pk, id, data) => update(table, pk, id, stored(data));
  return db;
}

export function offlineKafka() {
  const groups = [];
  return {
    async produce(topic, key, value) { for (const g of groups) if (g.topic === topic) g.buffer.push({ key, value: JSON.parse(JSON.stringify(value)) }); },
    createConsumerGroup(groupId, topic) {
      const g = { groupId, topic, buffer: [], addConsumer() {}, removeConsumer() {}, poll: (_consumer, n) => g.buffer.splice(0, n), _kafkaConsumer: { describeGroup: async () => ({ state: 'Stable', members: [{}] }), disconnect: async () => { groups.splice(groups.indexOf(g), 1); } } };
      groups.push(g);
      return g;
    },
    producer: { disconnect: async () => {} },
    admin: { describeGroups: async (ids) => ({ groups: ids.map(groupId => ({ groupId, members: [] })) }), deleteGroups: async () => {}, disconnect: async () => {} },
    groups
  };
}

export class OfflineRedis extends MemoryRedis {
  constructor() { super(); this.status = 'ready'; this.keys = new Map(); }
  _live(key) { const until = this.keys.get(key); if (until !== undefined && until <= this.clock()) this.keys.delete(key); return this.keys.has(key); }
  async ping() { return 'PONG'; }
  async set(key, _value, _px, ms, nx) { if (nx === 'NX' && this._live(key)) return null; this.keys.set(key, this.clock() + ms); return 'OK'; }
  /** The one script there is: claim a nonce and count its key (nonce-store.js). */
  async eval(_script, _n, nonceKey, counterKey, ttlMs, counterTtlMs) {
    if (await this.set(nonceKey, '1', 'PX', ttlMs, 'NX') === null) return 0;
    return (await this.multi().incr(counterKey).pexpire(counterKey, counterTtlMs).exec())[0][1];
  }
  async del(...keys) { return keys.filter(k => this.keys.delete(k)).length; }
  async scan(_cursor, _match, pattern) {
    const re = new RegExp(`^${pattern.split('*').map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return ['0', [...this.keys.keys()].filter(k => this._live(k) && re.test(k))];
  }
}
