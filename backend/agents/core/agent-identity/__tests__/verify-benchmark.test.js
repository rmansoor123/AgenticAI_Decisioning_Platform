// plan K1 Task 3 (spec §1, ruling 27): parse + window + Ed25519 verify of 2,000 signed requests; p95 well under the 10 ms
// verification budget (the live number, with key lookup, nonce and mandate, is recorded in 14b).
import { describe, it, expect } from 'vitest';
import { performance } from 'perf_hooks';
import { signRequest } from '../signing.js';
import { parseSignedRequest, windowCodes, verifyEd25519 } from '../verify-request.js';
import { percentiles } from '../../account-security/stats.js';
import { testKey, rawOf } from './helpers.js';

describe('verification cost', () => {
  it('p95 < 10 ms for parse + window + signature over 2,000 requests', () => {
    const k = testKey('bench-key');
    const T = 1797508800;
    const body = Buffer.from(JSON.stringify({ mandateId: 'KMD-AAAAAAAAAAAAAAAA', checkoutRef: 'chk_ref_0001', amountCents: 4599, currency: 'USD', counterparty: 'cp-0001', category: 'home' }));
    const reqs = Array.from({ length: 2000 }, (_, i) => signRequest({ privateKey: k.privateKey, method: 'POST', targetUri: 'http://localhost:3001/api/kya/agent/checkout', signatureAgent: '"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory"', body, created: T, expires: T + 60, nonce: `bench-nonce-${String(i).padStart(8, '0')}`, keyid: k.keyid }).headers);
    const ms = [];
    for (const h of reqs) {
      const t0 = performance.now();
      const p = parseSignedRequest({ method: 'POST', targetUri: 'http://localhost:3001/api/kya/agent/checkout', headers: h, rawHeaders: rawOf(h), body });
      const ok = p.codes.length === 0 && windowCodes(p.parsed, T + 1).length === 0 && verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: k.publicJwk });
      ms.push(performance.now() - t0);
      expect(ok).toBe(true);
    }
    expect(percentiles(ms).p95).toBeLessThan(10);
  });
});
