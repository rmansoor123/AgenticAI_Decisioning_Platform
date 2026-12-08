// backend/services/trust-safety/media-forensics/forensics-client.js
import { MediaError } from './media.js';

export class ForensicsUnavailableError extends Error {
  constructor(message) { super(message); this.name = 'ForensicsUnavailableError'; }
}

export function createForensicsClient({ baseUrl = process.env.EVAL_SERVICE_URL || 'http://localhost:8000', timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  return {
    async analyze({ dataBase64, mimeType }) {
      let res;
      try {
        res = await fetchImpl(`${baseUrl}/forensics/analyze`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dataBase64, mimeType }), signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (err) {
        throw new ForensicsUnavailableError(`forensics unreachable: ${err.message}`);
      }
      if (res.status >= 500) throw new ForensicsUnavailableError(`forensics ${res.status}`);
      if (!res.ok) throw new MediaError(`rejected:${res.status}`);
      return res.json();
    }
  };
}
