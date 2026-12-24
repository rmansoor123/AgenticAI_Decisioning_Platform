// plan K1 Task 3 (R3): the RFC 9421-shaped subset — self-generated vectors (labelled, not RFC-verified), every structural,
// window and smuggling refusal, and the adversarial crypto paths of spec §11.
import { describe, it, expect } from 'vitest';
import { createHmac } from 'crypto';
import { signRequest } from '../signing.js';
import { parseSignedRequest, windowCodes, verifyEd25519, duplicatedSignedHeaders, SIGNED_HEADERS } from '../verify-request.js';
import { parseSignatureInput, parseContentDigest, splitTopLevel } from '../structured-fields.js';
import { WINDOW, NONCE_TTL_MS, contentDigestOf } from '../signature-base.js';
import { keyStatusCodes } from '../key-status.js';
import { testKey, rawOf, joinedOf } from './helpers.js';
import vectors from './fixtures/signature-vectors.json' with { type: 'json' };

const k1 = testKey('agent-key-1');
const k2 = testKey('agent-key-2');
const V = vectors.vectors[0];
const bodyOf = (v) => (v.request.body === null ? Buffer.alloc(0) : Buffer.from(v.request.body));
const check = (headers, { body = bodyOf(V), method = 'POST', targetUri = V.request.targetUri, raw = rawOf(headers) } = {}) =>
  parseSignedRequest({ method, targetUri, headers: joinedOf(headers), rawHeaders: raw, body });
const codesOf = (headers, o) => check(headers, o).codes;
const H = V.expected.headers;
const swap = (from, to) => ({ ...H, 'signature-input': H['signature-input'].replace(from, to) });

describe('self-generated vectors (provenance: not RFC-verified)', () => {
  it('the fixture says what it is', () => {
    expect(vectors.provenance).toBe('self-generated, not RFC-verified');
  });
  for (const v of vectors.vectors) {
    it(`${v.name}: the signer reproduces the base and every header byte for byte (Ed25519 is deterministic)`, () => {
      const s = signRequest({ privateKey: testKey(v.keyLabel).privateKey, keyid: vectors.keys[v.keyLabel].keyid, ...v.request });
      expect(s.base).toBe(v.expected.base);
      expect(s.headers).toEqual(v.expected.headers);
    });
    it(`${v.name}: the verifier rebuilds the same base and accepts only the right key`, () => {
      const p = parseSignedRequest({ method: v.request.method, targetUri: v.request.targetUri, headers: v.expected.headers, rawHeaders: rawOf(v.expected.headers), body: bodyOf(v) });
      expect(p.codes).toEqual([]);
      expect(p.parsed.base).toBe(v.expected.base);
      expect(verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: vectors.keys[v.keyLabel].publicJwk })).toBe(true);
      expect(verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: k2.publicJwk })).toBe(false);
    });
  }
});

describe('structure, smuggling and algorithm confusion', () => {
  it('no signature at all is unverified-shaped (signature_missing); half a signature is malformed', () => {
    expect(codesOf({ 'signature-agent': H['signature-agent'], 'content-digest': H['content-digest'] })).toEqual(['signature_missing']);
    expect(codesOf({ ...H, signature: undefined })).toEqual(['signature_malformed']);
  });
  it('a duplicated signed header is refused even though Node joins it (rawHeaders is the truth)', () => {
    const dup = { ...H, 'signature-input': [H['signature-input'], H['signature-input']] };
    expect(duplicatedSignedHeaders(rawOf(dup))).toEqual(['signature-input']);
    expect(codesOf(dup)).toEqual(['header_duplicated']);
    expect(SIGNED_HEADERS).toHaveLength(4);
    for (const name of SIGNED_HEADERS) {
      const twice = { ...H, [name]: [H[name], H[name]] };
      expect(duplicatedSignedHeaders(rawOf(twice))).toEqual([name]);
      expect(codesOf(twice)).toEqual(['header_duplicated']);
    }
  });
  it('two dictionary members (a second signature smuggled into one header) are refused', () => {
    expect(codesOf({ ...H, 'signature-input': `${H['signature-input']}, sig2=("@method");created=1;expires=2;nonce="AAAAAAAAAAAAAAAAAAAA";keyid="${k2.keyid}";alg="ed25519"` }, { raw: [] })).toEqual(['multiple_signatures']);
    expect(splitTopLevel('a=("x, y"), b=1')).toEqual(['a=("x, y")', 'b=1']);
  });
  it('algorithm confusion: only ed25519 is accepted, whatever the signature bytes', () => {
    const hmac = createHmac('sha512', Buffer.from(k1.publicJwk.x, 'base64url')).update('x').digest('base64');
    expect(codesOf({ ...swap('alg="ed25519"', 'alg="hmac-sha512"'), signature: `sig1=:${hmac}:` })).toEqual(['alg_unsupported']);
    expect(codesOf(swap('alg="ed25519"', 'alg="rsa-pss-sha512"'))).toEqual(['alg_unsupported']);
    expect(codesOf(swap('alg="ed25519"', 'alg="ED25519"'))).toEqual(['alg_unsupported']);
  });
  it('unknown, duplicate, missing and re-ordered parameters', () => {
    expect(codesOf({ ...H, 'signature-input': `${H['signature-input']};tag="web-bot-auth"` })).toEqual(['signature_params_unknown']);
    expect(codesOf(swap(';alg="ed25519"', ';nonce="AAAAAAAAAAAAAAAAAAAA";alg="ed25519"'))).toEqual(['signature_params_duplicate']);
    expect(codesOf(swap(';alg="ed25519"', ''))).toEqual(['signature_params_missing']);
    expect(codesOf(swap(/;created=(\d+);expires=(\d+)/, ';expires=$2;created=$1'))).toEqual(['signature_input_malformed']);
    expect(parseSignatureInput('sig1=("@method");created=x').code).toBe('signature_input_malformed');
  });
  it('a different label and a short signature are refused', () => {
    expect(codesOf({ ...H, 'signature-input': H['signature-input'].replace('sig1=', 'sig2=') })).toEqual(['signature_label_mismatch']);
    expect(codesOf({ ...H, signature: 'sig1=:AAAA:' })).toEqual(['signature_malformed']);
  });
  it('the component set is exact: a body needs content-digest covered, no body forbids it', () => {
    expect(codesOf(swap(' "content-digest"', ''))).toEqual(['components_invalid']);
    expect(codesOf(swap('"@target-uri" ', ''))).toEqual(['components_invalid']);
    expect(codesOf(swap('"signature-agent" "content-digest"', '"content-digest" "signature-agent"'))).toEqual(['components_invalid']);
    const G = vectors.vectors[1].expected.headers;
    expect(codesOf({ ...G, 'content-digest': contentDigestOf(Buffer.from('x')) }, { method: 'GET', targetUri: vectors.vectors[1].request.targetUri, body: Buffer.alloc(0) })).toEqual(['content_digest_unexpected']);
  });
  it('content-digest: missing, mismatching the received bytes, or not sha-256 only', () => {
    expect(codesOf({ ...H, 'content-digest': undefined })).toEqual(['content_digest_missing']);
    expect(codesOf(H, { body: Buffer.from(V.request.body.replace('4599', '4598')) })).toEqual(['content_digest_mismatch']);
    expect(codesOf({ ...H, 'content-digest': H['content-digest'].replace('sha-256', 'sha-512') })).toEqual(['content_digest_unsupported']);
    expect(codesOf({ ...H, 'content-digest': `${H['content-digest']}, sha-512=:AAAA:` })).toEqual(['content_digest_unsupported']);
    expect(parseContentDigest('sha-256=:not base64:').ok).toBe(false);
  });
  it('nonce, keyid, signature-agent and target-uri shapes', () => {
    expect(codesOf(swap('nonce="bm9uY2UtMDAwMDAwMDAwMDAx"', 'nonce="short"'))).toEqual(['nonce_invalid']);
    expect(codesOf(swap(k1.keyid, 'not-a-thumbprint'))).toEqual(['keyid_invalid']);
    expect(codesOf({ ...H, 'signature-agent': undefined })).toEqual(['header_invalid']);
    expect(check(H, { targetUri: 'x'.repeat(600) }).codes).toEqual(['target_uri_invalid']);
  });
  it('a signature over different components, a swapped key id or another URI never verifies', () => {
    const p = check(swap(k1.keyid, k2.keyid));
    expect(p.codes).toEqual([]);
    expect(verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: k2.publicJwk })).toBe(false);
    const q = check(H, { targetUri: `${V.request.targetUri}?amount=1` });
    expect(verifyEd25519({ base: q.parsed.base, signature: q.parsed.signature, publicJwk: k1.publicJwk })).toBe(false);
    const r = check(H, { method: 'PUT' });
    expect(verifyEd25519({ base: r.parsed.base, signature: r.parsed.signature, publicJwk: k1.publicJwk })).toBe(false);
    expect(verifyEd25519({ base: 'x', signature: Buffer.alloc(64), publicJwk: { kty: 'OKP' } })).toBe(false);
  });
});

describe('window (spec §5: 60 s past, 5 s future, expires <= created + 300 s)', () => {
  const t = V.request.created;
  it('accepts inside the window and refuses outside it', () => {
    expect(windowCodes({ created: t, expires: t + 60 }, t + 59)).toEqual([]);
    expect(windowCodes({ created: t, expires: t + 300 }, t - 5)).toEqual([]);
    expect(windowCodes({ created: t, expires: t + 300 }, t - 6)).toEqual(['created_in_future']);
    expect(windowCodes({ created: t, expires: t + 300 }, t + 61)).toEqual(['created_too_old']);
    expect(windowCodes({ created: t, expires: t }, t)).toEqual(['expires_invalid', 'signature_expired']);
    expect(windowCodes({ created: t, expires: t + 301 }, t)).toEqual(['expires_too_far']);
    expect(windowCodes({ created: t, expires: t + 10 }, t + 10)).toEqual(['signature_expired']);
    expect(WINDOW).toEqual({ pastSec: 60, futureSec: 5, maxLifetimeSec: 300 });
    expect(NONCE_TTL_MS).toBe(70000);
    // created = now + 5 is still accepted at created + 60.999 s (whole seconds): 65.999 s after the first claim
    expect(NONCE_TTL_MS).toBeGreaterThan((WINDOW.futureSec + WINDOW.pastSec + 1) * 1000);
  });
});

describe('key status at `created`; revocation immediate', () => {
  const key = (over) => ({ status: 'active', validFrom: '2026-12-21T10:00:00.400Z', validTo: '2026-12-22T10:00:00.000Z', overlapUntil: null, ...over });
  const at = (iso) => ({ createdMs: Date.parse(iso) });
  it('validity window, whole-second created, rotation overlap, revocation', () => {
    expect(keyStatusCodes(null, at('2026-12-21T11:00:00.000Z'))).toEqual(['unknown_key']);
    expect(keyStatusCodes(key({}), at('2026-12-21T10:00:00.000Z'))).toEqual([]);
    expect(keyStatusCodes(key({}), at('2026-12-21T09:59:59.000Z'))).toEqual(['key_not_yet_valid']);
    expect(keyStatusCodes(key({}), at('2026-12-22T10:00:00.000Z'))).toEqual(['key_expired']);
    const rotated = key({ status: 'rotated', overlapUntil: '2026-12-21T11:00:00.000Z' });
    expect(keyStatusCodes(rotated, at('2026-12-21T10:59:59.000Z'))).toEqual([]);
    expect(keyStatusCodes(rotated, at('2026-12-21T11:00:00.000Z'))).toEqual(['key_rotated_out']);
    expect(keyStatusCodes(key({ status: 'revoked' }), at('2026-12-21T10:30:00.000Z'))).toEqual(['key_revoked']);
    expect(keyStatusCodes(key({ status: 'pending', validFrom: null, validTo: null }), at('2026-12-21T10:30:00.000Z'))).toEqual(['key_not_active']);
  });
});

describe('fails closed: malformed input ends in a refusal code, never an exception or a pass', () => {
  const G = vectors.vectors[1];
  const unsignedBody = (body) => parseSignedRequest({ method: 'GET', targetUri: G.request.targetUri, headers: G.expected.headers, rawHeaders: rawOf(G.expected.headers), body }).codes;
  it('a body that is not the received bytes is refused, not treated as "no body"', () => {
    expect(unsignedBody(null)).toEqual([]);
    expect(unsignedBody(Buffer.alloc(0))).toEqual([]);
    for (const body of ['{"amountCents":1}', '', { amountCents: 1 }, {}, new Uint8Array([1]), 0, false]) expect(unsignedBody(body)).toEqual(['body_invalid']);
  });
  it('a method that is not a plain token is refused', () => {
    for (const method of ['', 'POST\nX', 'PO ST', 'ı', null, 7, {}, Symbol('POST')]) expect(codesOf(H, { method })).toEqual(['components_invalid']);
    expect(parseSignedRequest({ targetUri: V.request.targetUri, headers: H, rawHeaders: rawOf(H), body: bodyOf(V) }).codes).toEqual(['components_invalid']);
  });
  it('the method is case-sensitive: a POST signature is refused for any other spelling', () => {
    expect(codesOf(H, { method: 'POST' })).toEqual([]);
    for (const method of ['post', 'PoSt', 'Post']) expect(codesOf(H, { method })).toEqual(['components_invalid']);
  });
  it('an omitted body or raw header list is refused; only null says "no body"', () => {
    const req = { method: 'GET', targetUri: G.request.targetUri, headers: G.expected.headers, rawHeaders: rawOf(G.expected.headers), body: null };
    const without = (name) => { const r = { ...req }; delete r[name]; return parseSignedRequest(r).codes; };
    expect(parseSignedRequest(req).codes).toEqual([]);
    expect(without('body')).toEqual(['body_invalid']);
    expect(parseSignedRequest({ ...req, body: undefined }).codes).toEqual(['body_invalid']);
    expect(without('rawHeaders')).toEqual(['header_invalid']);
    expect(parseSignedRequest({ ...req, rawHeaders: undefined }).codes).toEqual(['header_invalid']);
    for (const none of [undefined, null, {}]) expect(parseSignedRequest(none)).toEqual({ codes: ['header_invalid'], parsed: null });
  });
  it('the signer throws on a body it cannot sign instead of signing "no body"', () => {
    const signWith = (body) => signRequest({ ...G.request, privateKey: k1.privateKey, keyid: k1.keyid, body });
    for (const body of [new Uint8Array([1]), { a: 1 }, 0, false]) expect(() => signWith(body)).toThrow('body_invalid');
    expect(signWith(null).headers).toEqual(G.expected.headers);
  });
  it('null headers and a header list that is not a list are refused', () => {
    expect(parseSignedRequest({ method: 'GET', targetUri: 'x', headers: null, rawHeaders: [], body: null }).codes).toEqual(['signature_missing']);
    expect(codesOf(H, { raw: null })).toEqual(['header_invalid']);
    expect(codesOf(H, { raw: {} })).toEqual(['header_invalid']);
  });
  it('a zero-padded time and a non-canonical base64 are refused', () => {
    expect(codesOf(swap('created=', 'created=0'))).toEqual(['signature_input_malformed']);
    expect(codesOf(swap('expires=', 'expires=0'))).toEqual(['signature_input_malformed']);
    expect(codesOf({ ...H, signature: H.signature.replace('Cw==:', 'Cx==:') })).toEqual(['signature_malformed']);   // same 64 bytes, other spelling
  });
  it('padding around a header value is refused (Node strips it on the wire), never thrown on', () => {
    for (const pad of [' ', '\t', '\n', '\u00a0']) {
      expect(codesOf({ ...H, 'signature-input': H['signature-input'] + pad })).toEqual(['signature_input_malformed']);
      expect(codesOf({ ...H, signature: pad + H.signature })).toEqual(['signature_malformed']);
      expect(codesOf({ ...H, 'content-digest': H['content-digest'] + pad })).toEqual(['content_digest_unsupported']);
    }
  });
  it('a window that cannot be judged is not an open window', () => {
    const t = V.request.created;
    for (const [w, now] of [[{ created: NaN, expires: t }, t], [{ created: t }, t], [{ expires: t + 60 }, t], [{ created: t, expires: t + 60 }, undefined], [{ created: t, expires: t + 60 }, NaN], [{ created: String(t), expires: String(t + 60) }, t], [null, t]]) {
      expect(windowCodes(w, now)).toEqual(['expires_invalid']);
    }
  });
  it('a key judged at no usable time is not active; a revocation still wins', () => {
    const key = { status: 'active', validFrom: '2026-12-21T10:00:00.000Z', validTo: '2026-12-22T10:00:00.000Z', overlapUntil: null };
    for (const at of [{}, { createdMs: NaN }, { createdMs: null }, { createdMs: '1' }, undefined, null]) {
      expect(keyStatusCodes(key, at)).toEqual(['key_not_active']);
      expect(keyStatusCodes({ ...key, status: 'revoked' }, at)).toEqual(['key_revoked']);
    }
  });
  it('verifyEd25519 answers false for anything malformed', () => {
    const good = { base: V.expected.base, signature: check(H).parsed.signature, publicJwk: k1.publicJwk };
    expect(verifyEd25519(good)).toBe(true);
    for (const bad of [undefined, null, {}, { ...good, base: undefined }, { ...good, signature: undefined }, { ...good, signature: Buffer.alloc(0) }, { ...good, signature: good.signature.subarray(0, 63) }, { ...good, signature: Buffer.concat([good.signature, Buffer.alloc(1)]) }, { ...good, publicJwk: null }]) {
      expect(verifyEd25519(bad)).toBe(false);
    }
  });
});
