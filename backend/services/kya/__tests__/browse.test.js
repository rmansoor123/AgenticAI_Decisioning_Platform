// plan K2 Task 3: the signed browse route (rulings 9, 10). It is refused like whoami, its page ids are stored on the request row
// and nowhere else, and it adds no read to the timed path.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { recordBrowse, MAX_PAGE_IDS } from '../browse.js';
import { pageIdFor } from '../ids.js';
import { startKyaWorld, RUN } from './helpers/kya-world.js';

const BROWSE = '/api/kya/agent/browse';
const WHOAMI = '/api/kya/agent/whoami';
const pages = (n, tag = 'p') => Array.from({ length: n }, (_, i) => pageIdFor(tag, String(i)));
const outcome = (r) => [r.status, r.verdict, r.codes];

describe('recordBrowse', () => {
  const agent = { agentId: 'KAG-AAAAAAAAAAAAAAAA' };
  it('takes 1 to 10 distinct page ids and returns them with the agent', () => {
    for (const n of [1, MAX_PAGE_IDS]) expect(recordBrowse({ agent, body: { pageIds: pages(n) } })).toEqual({ codes: ['browse_recorded'], ref: agent.agentId, pageIds: pages(n) });
    expect(MAX_PAGE_IDS).toBe(10);
  });
  it.each([
    ['no body', null], ['no ids', {}], ['0 ids', { pageIds: [] }], ['11 ids', { pageIds: pages(11) }], ['a duplicate', { pageIds: [...pages(2), pages(1)[0]] }],
    ['a string', { pageIds: pages(1)[0] }], ['an array-like', { pageIds: { 0: pages(1)[0], length: 1 } }], ['another field', { pageIds: pages(1), text: 'x' }],
    ['another prefix', { pageIds: ['KAG-AAAAAAAAAAAAAAAA'] }], ['a lower-case id', { pageIds: [pages(1)[0].toLowerCase()] }], ['a trailing newline', { pageIds: [`${pages(1)[0]}\n`] }],
    ['a number', { pageIds: [7] }], ['a nested array', { pageIds: [[pages(1)[0]]] }], ['null', { pageIds: [null] }]
  ])('refuses %s', (_name, body) => {
    expect(recordBrowse({ agent, body })).toEqual({ codes: ['body_invalid'] });
  });
});

describe('POST /browse', () => {
  let w; let a;
  beforeAll(async () => { w = await startKyaWorld(); a = await w.onboard(); });
  afterAll(() => w.close());
  const browse = (body, options = {}) => w.send('POST', BROWSE, { key: a.agentKey, opId: a.opId, body, ...options });
  const rowOf = (r) => w.stores.requests.get(r.requestId);

  it('stores the page ids on the row; the answer, the event and the log lines do not carry them', async () => {
    const pageIds = pages(3);
    const r = await browse({ pageIds });
    expect(outcome(r)).toEqual([200, 'verified', ['browse_recorded']]);
    expect(r.ref).toBe(a.agentId);
    expect(await rowOf(r)).toMatchObject({ route: 'browse', verdict: 'verified', pageIds, agentId: a.agentId, operatorId: a.opId, runId: RUN, simulated: true });
    const event = w.produced.find(e => e.value.requestId === r.requestId);
    expect(event.value).toMatchObject({ route: 'browse', agentId: a.agentId });
    const { sent: _sent, ...answer } = r;
    for (const shown of [answer, w.produced, w.logs, w.runtime.verifier.status()]) for (const id of pageIds) expect(JSON.stringify(shown)).not.toContain(id);
  });
  it('accepts pages that do not exist without saying so', async () => {
    expect(outcome(await browse({ pageIds: pages(1, 'nowhere') }))).toEqual([200, 'verified', ['browse_recorded']]);
  });
  it('a refused body leaves no page ids on the row, and no other route\'s row has the field', async () => {
    for (const body of [{ pageIds: [] }, { pageIds: pages(11) }, { pageIds: [pages(1)[0], pages(1)[0]] }, { pageIds: ['x'] }, { pageIds: pages(1), counterparty: 'SLR-A1' }]) {
      const r = await browse(body);
      expect(outcome(r)).toEqual([401, 'invalid', ['body_invalid']]);
      expect(await rowOf(r)).not.toHaveProperty('pageIds');
    }
    expect(await rowOf(await w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId }))).not.toHaveProperty('pageIds');
  });
  it('forged, replayed and dead-key requests are answered as whoami answers them', async () => {
    const dead = await w.onboard({ rootLabel: 'root-dead', agentLabel: 'agent-key-dead' });
    await w.registry.revokeKeyByPlatform({ keyRef: dead.keyRef, reasonCode: 'key_compromise_suspected', reviewer: { reviewerId: 'kya1-a' } });
    const both = async (options) => {
      const b = await w.send('POST', BROWSE, { body: { pageIds: pages(2) }, ...options });
      const m = await w.send('GET', WHOAMI, options);
      expect(outcome(b)).toEqual(outcome(m));
      expect(await rowOf(b)).not.toHaveProperty('pageIds');
      return [b, m];
    };
    const [forged] = await both({ key: { ...testKey('attacker-1'), keyid: a.agentKey.keyid }, opId: a.opId });
    expect(forged.codes).toEqual(['signature_invalid']);
    const [revoked] = await both({ key: dead.agentKey, opId: dead.opId });
    expect(revoked.codes).toEqual(['key_revoked']);
    const [byRoot] = await both({ key: a.root, opId: a.opId });
    expect(byRoot.codes).toEqual(['key_role_mismatch']);
    const first = await browse({ pageIds: pages(1) });
    const copy = await w.resend(first.sent);
    expect(outcome(copy)).toEqual([401, 'invalid', ['replay']]);
    expect(await rowOf(copy)).not.toHaveProperty('pageIds');
  });
  it('when the row cannot be stored nothing was recorded, and the answer says so; whoami keeps its answer', async () => {
    const real = w.db.insert; const v = w.runtime.verifier; const before = v.status();
    w.db.insert = async (t, ...rest) => { if (t === 'kya_requests') throw new Error('down'); return real(t, ...rest); };
    let r; let m;
    try { r = await browse({ pageIds: pages(2) }); m = await w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId }); } finally { w.db.insert = real; }
    expect(outcome(r)).toEqual([403, 'unverified', ['dependency_unavailable']]);
    expect(r).not.toHaveProperty('ref');
    expect(outcome(m)).toEqual([200, 'verified', []]);
    expect(await rowOf(r)).toBeNull();
    expect(w.produced.find(e => e.value.requestId === r.requestId).value).toMatchObject({ verdict: 'unverified', codes: ['dependency_unavailable'] });
    const after = v.status();
    expect([after.handled - before.handled, after.verified - before.verified, after.unverified - before.unverified, after.logFailed - before.logFailed]).toEqual([2, 1, 1, 2]);
    expect(after.codes.browse_recorded).toBe(before.codes.browse_recorded);
  });
  it('reads and counts exactly what whoami does', async () => {
    const work = async (send) => {
      w.db.calls.length = 0;
      const redis = []; const proto = Object.getPrototypeOf(w.redis);
      const commands = Object.getOwnPropertyNames(proto).filter(k => k !== 'constructor' && typeof proto[k] === 'function');
      for (const k of commands) w.redis[k] = (...args) => { redis.push(k); return proto[k].apply(w.redis, args); };
      try { expect((await send()).verdict).toBe('verified'); } finally { for (const k of commands) delete w.redis[k]; }
      return { db: w.db.calls.map(c => `${c.op} ${c.table}`).sort(), redis };
    };
    const whoami = await work(() => w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId }));
    const browsed = await work(() => browse({ pageIds: pages(10) }));
    expect(whoami.db.length).toBeGreaterThan(3);
    expect(whoami.redis.length).toBeGreaterThan(0);
    expect(browsed).toEqual(whoami);
  });
});
