// backend/agents/core/safety/layers/vector-client.js
/**
 * Vector client for safety layers. Unlike vector-backend.js (which swallows
 * errors and returns []), every failure throws so the cascade can tell "no
 * similar exemplar" apart from "vector service down" (degraded).
 */
export function createEvalServiceVectorClient({ baseUrl = process.env.EVAL_SERVICE_URL || 'http://localhost:8000', timeoutMs = 1500 } = {}) {
  async function post(path, body, ms) {
    const resp = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms)
    });
    if (!resp.ok) throw new Error(`vector ${path} returned ${resp.status}`);
    return resp.json();
  }
  return {
    async search(collection, query, topK = 10) {
      const data = await post('/vector/search', { collection, query, top_k: topK }, timeoutMs);
      return Array.isArray(data.results) ? data.results : [];
    },
    async ingest(collection, documents) {
      return post('/vector/ingest', { collection, documents }, 30000);
    },
    async delete(collection, ids) {
      return post('/vector/delete', { collection, ids }, 10000);
    },
    async health() {
      const resp = await fetch(`${baseUrl}/vector/health`, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) throw new Error(`vector /vector/health returned ${resp.status}`);
      return resp.json();
    }
  };
}
