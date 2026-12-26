// seller verification Task 2: the reference that opens a bank answer is kept encrypted, bound to its row.
import { createHmac } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { hashOfRef, openToken, sealToken } from '../token-box.js';

const key = 'ab'.repeat(32), id = '11111111-2222-4333-8444-555555555555', token = 'link-sandbox-invented-0001';
const code = (run) => { try { run(); return null; } catch (e) { return [e.code, e.message]; } };

describe('token box', () => {
  it('opens with the same key and row, shows nothing, and is never the same twice', () => {
    const box = sealToken(token, { key, id });
    expect(openToken(box, { key, id })).toBe(token);
    expect(box).toMatch(/^v1\.[\w-]+$/);
    expect(Buffer.from(box.slice(3), 'base64url').toString('latin1')).not.toContain('link-');
    expect(sealToken(token, { key, id })).not.toBe(box);
  });
  it('another key, another row, a changed or broken box: one code and no detail', () => {
    const box = sealToken(token, { key, id });
    const bytes = Buffer.from(box.slice(3), 'base64url');
    const flipped = (i) => { const b = Buffer.from(bytes); b[i] ^= 1; return `v1.${b.toString('base64url')}`; };
    const bad = [[box, { key: 'cd'.repeat(32), id }], [box, { key, id: `${id.slice(0, -1)}6` }], [flipped(0), { key, id }], [flipped(12), { key, id }], [flipped(bytes.length - 1), { key, id }], ['v1.', { key, id }], ['v1.AAAA', { key, id }], [`v2${box.slice(2)}`, { key, id }], [null, { key, id }], ['', { key, id }], [box, { key: null, id }]];
    for (const [b, o] of bad) expect(code(() => openToken(b, o))).toEqual(['box_unreadable', 'box_unreadable']);
  });
  it('seals nothing without a key, a row or a token', () => {
    for (const [t, o] of [[token, { key: 'x', id }], [token, { key, id: '' }], ['', { key, id }]]) expect(code(() => sealToken(t, o))?.[0]).toBe('box_input_invalid');
  });
  it('the hash is keyed under its own label and holds no digit', () => {
    expect(hashOfRef(token, key)).toMatch(/^slv_[a-p]{32}$/);
    expect(hashOfRef(token, key)).toBe(hashOfRef(token, key));
    expect(hashOfRef(token, 'cd'.repeat(32))).not.toBe(hashOfRef(token, key));
    const plain = createHmac('sha256', Buffer.from(key, 'hex')).update(token).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, c => 'abcdefghijklmnop'[parseInt(c, 16)]);
    expect(hashOfRef(token, key)).not.toBe(`slv_${plain}`);
  });
});
