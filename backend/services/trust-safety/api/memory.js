// backend/services/trust-safety/api/memory.js
/** Ollama's resident models for the memory panels (spec §6.5): GET <ollama>/api/ps. OLLAMA_BASE_URL is the
 *  OpenAI-compatible URL (http://localhost:11434/v1), so a trailing /v1 is removed. Never throws. */
export function ollamaRoot(baseUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1') {
  return String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/, '');
}

export async function fetchOllamaFootprint({ baseUrl, fetchImpl = (...a) => fetch(...a), timeoutMs = 1500 } = {}) {
  const root = ollamaRoot(baseUrl);
  try {
    const resp = await fetchImpl(`${root}/api/ps`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!resp.ok) return { reachable: false, error: `HTTP ${resp.status}`, models: [] };
    const body = await resp.json();
    const models = (Array.isArray(body?.models) ? body.models : []).map(m => ({
      name: String(m.name ?? m.model ?? 'unknown'), sizeBytes: Number(m.size) || 0, sizeVramBytes: Number(m.size_vram) || 0,
      expiresAt: m.expires_at ?? null, quantization: m.details?.quantization_level ?? null
    }));
    return { reachable: true, models, residentBytes: models.reduce((a, m) => a + m.sizeBytes, 0) };
  } catch (err) {
    // Error text only: it never includes the URL (which could carry credentials).
    return { reachable: false, error: String(err?.message || err).replace(/\w+:\/\/\S+/g, '[url]').slice(0, 200), models: [] };
  }
}
