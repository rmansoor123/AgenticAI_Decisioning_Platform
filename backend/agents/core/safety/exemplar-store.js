// backend/agents/core/safety/exemplar-store.js
/**
 * ExemplarStore — labeled examples for the similarity layer. Metadata lives in
 * Postgres (safety_exemplars_meta); vectors in the Qdrant safety_exemplars
 * collection. Text is PII-redacted before it is stored anywhere.
 */
import { createHash } from 'crypto';
import { redactPII } from './layers/rules-layer.js';
import { SAFETY_EXEMPLAR_COLLECTION } from './layers/similarity-layer.js';

const LABELS = ['violation', 'benign'];
const MAX_CHARS = 4000;

export class ExemplarStore {
  constructor({ getDb, vectorClient, collection = SAFETY_EXEMPLAR_COLLECTION, now = () => new Date().toISOString() }) {
    this.getDb = getDb;
    this.vectorClient = vectorClient;
    this.collection = collection;
    this.now = now;
  }

  async add({ policyId, text, label, source = 'manual', actor, verdictId = null }) {
    if (!policyId || typeof policyId !== 'string') throw new Error('policyId is required');
    if (typeof text !== 'string' || !text.trim()) throw new Error('text is required');
    if (text.length > MAX_CHARS) throw new Error(`text must be at most ${MAX_CHARS} characters`);
    if (!LABELS.includes(label)) throw new Error(`label must be one of ${LABELS.join(', ')}`);
    if (!actor || typeof actor !== 'string') throw new Error('actor is required');

    const redacted = redactPII(text.trim());
    const exemplarId = `EX-${createHash('sha256').update(`${policyId}|${label}|${redacted}`).digest('hex').slice(0, 16)}`;
    const exemplar = { exemplarId, policyId, label, text: redacted, source, actor, verdictId, createdAt: this.now(), indexed: false };
    await this.getDb().insert('safety_exemplars_meta', 'exemplar_id', exemplarId, exemplar);
    await this.vectorClient.ingest(this.collection, [{ id: exemplarId, text: redacted, metadata: { policyId, label, exemplarId } }]);
    exemplar.indexed = true;
    await this.getDb().insert('safety_exemplars_meta', 'exemplar_id', exemplarId, exemplar);
    return exemplar;
  }

  /** Removes one exemplar: the vector point first, then the metadata row (kept if the vector delete fails). */
  async remove(exemplarId) {
    if (!exemplarId || typeof exemplarId !== 'string') throw new Error('exemplarId is required');
    await this.vectorClient.delete(this.collection, [exemplarId]);
    await this.getDb().delete('safety_exemplars_meta', 'exemplar_id', exemplarId);
    return { exemplarId, removed: true };
  }

  async list({ policyId, limit = 100 } = {}) {
    const rows = await this.getDb().getAll('safety_exemplars_meta', 5000, 0);
    return rows
      .map(r => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data))
      .filter(e => e && (!policyId || e.policyId === policyId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit);
  }
}
