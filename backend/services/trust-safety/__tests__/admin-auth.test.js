import { describe, it, expect, vi } from 'vitest';
import { requireSafetyAdmin } from '../api/admin-auth.js';

function run(mw, { method = 'POST', header } = {}) {
  const req = { method, get: (h) => (h.toLowerCase() === 'x-safety-admin-token' ? header : undefined) };
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  const next = vi.fn();
  mw(req, res, next);
  return { res, next };
}

describe('requireSafetyAdmin', () => {
  const mw = requireSafetyAdmin({ getToken: () => 'secret-token' });
  it('lets reads through', () => {
    expect(run(mw, { method: 'GET' }).next).toHaveBeenCalled();
  });
  it('rejects missing or wrong tokens with 401', () => {
    expect(run(mw).res.statusCode).toBe(401);
    expect(run(mw, { header: 'nope' }).res.statusCode).toBe(401);
  });
  it('accepts the right token', () => {
    expect(run(mw, { header: 'secret-token' }).next).toHaveBeenCalled();
  });
  it('fails closed with 503 when no token is configured', () => {
    const { res, next } = run(requireSafetyAdmin({ getToken: () => '' }), { header: 'anything' });
    expect(res.statusCode).toBe(503);
    expect(next).not.toHaveBeenCalled();
  });
});
