// What every adapter for outside verification has to hold, whoever the provider is.
import { describe, it, expect } from 'vitest';
import { toCheckResult } from '../../contract.js';
import { caught, NOW, REQUEST } from './fake-fetch.js';

const FIELDS = ['cleanup', 'code', 'facts', 'live', 'outcome', 'reason', 'retry', 'state'];
const AT = new Date(NOW).toISOString();

export function contractTests(makeAdapter) {
  const { adapter: { name, check } } = makeAdapter({});
  const run = async (which, options = {}) => { const h = makeAdapter(options); const made = h.make(h.tables[which]); return { h, made, answer: await made.adapter.fetchResult(h.ref, h.stated) }; };

  describe(`contract: ${name}`, () => {
    it('has the methods and says what it checks', () => {
      const { adapter } = makeAdapter({});
      expect(Object.keys(adapter).sort()).toEqual(['check', 'close', 'fetchResult', 'forget', 'live', 'name', 'start', 'verifyWebhook']);
      expect(['identity', 'bank']).toContain(check);
    });
    it('needs a fetch: there is no way to the network by default', () => {
      expect(() => makeAdapter({ fetch: 'none' })).toThrow('fetch_missing');
    });
    it('starts, asks only the host of the provider and refuses redirects', async () => {
      const h = makeAdapter({}); const { adapter, calls } = h.make(h.tables.start);
      const started = await adapter.start(REQUEST);
      expect(Object.keys(started).sort()).toEqual(['expiresAt', 'providerRef', 'url']);
      expect(started.providerRef).toBe(h.ref);
      expect(Date.parse(started.expiresAt)).toBeGreaterThan(NOW);
      expect(calls).toHaveLength(1);
      expect(calls[0].origin).toBe(h.host);
      expect(calls[0].init.redirect).toBe('manual');
    });
    it('never sends a simulated seller, nor one of whom that is not said', async () => {
      const h = makeAdapter({}); const { adapter, calls } = h.make(h.tables.start);
      for (const simulated of [true, undefined, null, 'false']) expect((await caught(adapter.start({ ...REQUEST, simulated }))).code).toBe('simulated_seller');
      expect(calls).toHaveLength(0);
    });
    it('takes only a random reference, and sends nothing else that it was given', async () => {
      const h = makeAdapter({}); const { adapter, calls } = h.make(h.tables.start);
      for (const reference of ['SLR-1', undefined, '']) expect((await caught(adapter.start({ ...REQUEST, reference }))).code).toBe('reference_invalid');
      expect((await caught(adapter.start({ ...REQUEST, returnUrl: 'http://x.example' }))).code).toBe('return_url_invalid');
      await adapter.start({ ...REQUEST, sellerId: 'SLR-INVENTED', personName: 'Ann Invented' });
      expect(JSON.stringify(calls)).not.toMatch(/SLR-INVENTED|Ann/);
    });
    it('answers in one form, frozen', async () => {
      const { answer } = await run('confirmed');
      expect(Object.keys(answer).sort()).toEqual(FIELDS);
      expect(Object.isFrozen(answer)).toBe(true);
      expect(answer).toMatchObject({ state: 'done', outcome: 'confirmed', reason: 'verified', live: true, code: null });
      expect(toCheckResult(answer, { check, source: name, checkedAt: AT })).toMatchObject({ check, outcome: 'confirmed', basis: 'provider', source: name, simulated: false });
    });
    it('pending is no result', async () => {
      const { answer } = await run('pending');
      expect(answer).toMatchObject({ state: 'pending', outcome: null, reason: null });
      expect(toCheckResult(answer, { check, source: name, checkedAt: AT })).toBeNull();
    });
    it('a finding against the seller is one', async () => {
      const { answer } = await run('contradicted');
      expect(toCheckResult(answer, { check, source: name, checkedAt: AT })).toMatchObject({ outcome: 'contradicted', reason: 'mismatch', basis: 'provider' });
    });
    it('a test answer neither confirms nor contradicts', async () => {
      for (const which of ['confirmed', 'contradicted']) {
        const { answer } = await run(which, { live: false });
        expect(answer).toMatchObject({ state: 'done', outcome: 'unknown', reason: 'simulated_source', live: false, facts: {} });
        expect(toCheckResult(answer, { check, source: name, checkedAt: AT })).toMatchObject({ outcome: 'unknown', reason: 'simulated_source', simulated: true });
      }
    });
    it('what goes wrong outside is unknown, says nothing about the seller and shows no value', async () => {
      const h = makeAdapter({});
      const bad = {
        throws: async () => { throw new Error(`boom ${h.secrets[0]} Ann Invented`); },
        hangs: () => new Promise(() => {}),
        notJson: async () => new Response('<html>Ann Invented</html>'),
        tooLarge: async () => new Response(JSON.stringify({ x: 'a'.repeat(2_000_000) })),
        redirect: async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } }),
        refused: async () => new Response('{"error":{"message":"Ann Invented"}}', { status: 401 }),
        down: async () => new Response('down', { status: 503 }),
        empty: async () => new Response('null'),
      };
      for (const [what, fetch] of Object.entries(bad)) {
        const { adapter } = makeAdapter({ fetch, timeoutMs: 30 });
        const answer = await adapter.fetchResult(h.ref, h.stated);
        expect(answer, what).toMatchObject({ state: 'failed', outcome: 'unknown', reason: 'unavailable', retry: true, facts: {} });
        expect(answer.code, what).toMatch(/^[a-z_]{3,40}$/);
        expect(toCheckResult(answer, { check, source: name, checkedAt: AT }).outcome).toBe('unknown');
        const error = await caught(adapter.start(REQUEST));
        expect(error.message, what).toBe(error.code);
        const shown = `${error.stack}${JSON.stringify(error)}${JSON.stringify(answer)}${String(error.cause)}`;
        for (const secret of [...h.secrets, h.ref, 'Ann Invented']) expect(shown).not.toContain(secret);
      }
    });
    it('refuses a reference that is not one of the provider before any call', async () => {
      const h = makeAdapter({}); const { adapter, calls } = h.make({});
      for (const ref of ['', null, '../v1/customers', 'a/b?c', `${h.ref}/../x`]) {
        expect(await adapter.fetchResult(ref, h.stated)).toMatchObject({ state: 'failed', code: 'reference_invalid', retry: false });
        expect(await adapter.forget(ref)).toEqual({ ok: false, code: 'reference_invalid' });
        expect(await adapter.close(ref)).toEqual({ ok: false, code: 'reference_invalid' });
      }
      expect(calls).toHaveLength(0);
    });
    it('a signed webhook gives a reference and nothing that decides; a changed or old one gives null', async () => {
      const h = makeAdapter({}); const { adapter } = h.make({});
      const hook = await h.webhook();
      const read = await adapter.verifyWebhook({ ...hook, now: NOW });
      expect(Object.keys(read).sort()).toEqual(['eventId', 'providerRef']);
      expect(read.providerRef).toBe(h.ref);
      expect(await adapter.verifyWebhook(hook)).toEqual(read);
      expect(await adapter.verifyWebhook({ ...hook, rawBody: Buffer.concat([hook.rawBody, Buffer.from(' ')]), now: NOW })).toBeNull();
      expect(await adapter.verifyWebhook({ ...hook, now: NOW + 301_000 })).toBeNull();
      expect(await adapter.verifyWebhook({ ...hook, now: NOW - 120_000 })).toBeNull();
      expect(await adapter.verifyWebhook({ ...hook, headers: {}, now: NOW })).toBeNull();
      expect(await adapter.verifyWebhook({ ...hook, rawBody: undefined, now: NOW })).toBeNull();
      expect(await adapter.verifyWebhook({ ...hook, rawBody: JSON.parse(hook.rawBody), now: NOW })).toBeNull();
    });
    it('forgets, and says a code when that fails', async () => {
      const h = makeAdapter({});
      expect(await h.make(h.forgetTable).adapter.forget(h.ref)).toEqual({ ok: true, code: null });
      expect(await makeAdapter({ fetch: async () => new Response('x', { status: 500 }) }).adapter.forget(h.ref)).toEqual({ ok: false, code: 'unavailable' });
    });
  });
}
