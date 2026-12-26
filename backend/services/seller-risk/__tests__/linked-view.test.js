// seller plan S2 Task 6: what the seller page gets about linked sellers. The assessments are made by the real assessLinks on a small store in
// memory and stored as JSON; a row that somebody changed is told to be unreadable and never reads as "nothing found".
import { describe, it, expect, vi } from 'vitest';
import { assessLinks, unanswered } from '../links/assess.js';
import { fingerprintsOf } from '../links/fingerprint.js';
import { linksOf } from '../links/rules.js';
import { createMemoryStore } from '../../../evaluation/seller-risk/links/memory-store.js';
import { linkedSellersView } from '../linked-view.js';

const AT = '2026-12-25T12:00:00.000Z';
const KEY = 'ab'.repeat(32);
const base = { country: 'US', routingNumber: '021000021' };
const ACCOUNT = '4837201955', TAX = '94-8372019', MAIL = 'ann@bluebird-toys.co.uk', PHONE = '+1 415 555 2671';
const copy = (x) => JSON.parse(JSON.stringify(x));

/** The stored assessment of the last seller. sellers: [id, details, blocked?][] */
async function assessed(sellers, { change = (s) => s } = {}) {
  const memory = createMemoryStore();
  const data = sellers.map(([sellerId, more]) => ({ sellerId, ...base, ...more }));
  for (const s of data) memory.save(s.sellerId, fingerprintsOf(s, { key: KEY }));
  for (const [id, , blocked] of sellers) if (blocked) memory.block(id);
  const seller = data.at(-1), id = seller.sellerId;
  const around = memory.around(id);
  // the stand-in holds simulated sellers
  const store = change({ ownOf: async () => ({ own: around.own, different: {}, partial: false, missing: 0 }), countsOf: async () => ({ counts: around.counts, missing: 0 }), othersSharing: async () => ({ others: around.others, missing: 0 }), neighbours: memory.neighbours });
  // set here: how many older sellers were never read is not known to this store
  return copy({ ...await assessLinks({ sellerId: id, seller: { ...seller, simulated: true }, prints: fingerprintsOf(seller, { key: KEY }), at: AT, store, groupUntil: performance.now() + 1000 }), notCompared: 0, notComparedMore: false });
}
/** The status now: { id: status | [status, blocked] }; who is not named is gone. */
const reader = (now) => vi.fn(async (ids) => {
  const sellers = ids.filter(id => id in now).map(sellerId => { const [status, blocked = status === 'BLOCKED'] = [now[sellerId]].flat(); return { sellerId, status, blocked }; });
  return { sellers, missing: ids.length - sellers.length };
});
const view = (linkAssessment, now = {}, blockStatusOf = reader(now)) => linkedSellersView({ sellerId: 'ME', taxId: 'SECRET', linkAssessment }, { blockStatusOf });
const UNREADABLE = { state: 'unreadable' };

describe('linkedSellersView', () => {
  it('nothing for a seller without a link assessment, and no question', async () => {
    const ask = reader({});
    for (const seller of [{}, null, undefined, { linkAssessment: null }]) expect(await linkedSellersView(seller, { blockStatusOf: ask })).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });
  it('a link to a blocked seller, with the listed fields only and no value', async () => {
    const stored = await assessed([['OLD', { accountNumber: ACCOUNT, email: MAIL }, true], ['ME', { accountNumber: ACCOUNT, email: MAIL }]]);
    const ask = reader({ OLD: 'BLOCKED' });
    const v = await view({ ...stored, more: 'SECRET', links: stored.links.map(l => ({ ...l, email: 'SECRET' })) }, {}, ask);
    expect(ask.mock.calls).toEqual([[['OLD']]]);
    expect(v).toEqual({
      state: 'linked_to_blocked', at: AT, simulated: true, live: true, now: null, offReason: null, because: [],
      notCompared: { group: false, own: false, gone: 0, kinds: [], older: { count: 0, more: false } },
      count: 1, sellers: [{ sellerId: 'OLD', strength: 'strong', kinds: ['bankAccount', 'email'], reasons: ['joint_account_or_same_owner', 'family_accountant_or_agency'], current: true, blockedThen: true, status: 'BLOCKED', blocked: true, gone: false }],
      crowds: [], group: { count: 1, steps: 1, tooLarge: false, blockedCount: 1, more: false, blocked: [{ sellerId: 'OLD', step: 1, via: null, status: 'BLOCKED', blocked: true, blockedThen: true, gone: false }] },
    });
    expect(JSON.stringify(v)).not.toMatch(/SECRET|slk_|4837201955|bluebird/);
  });
  it.each([
    ['contact', [['OLD', { email: MAIL, phone: PHONE }, true], ['ME', { email: MAIL, phone: PHONE }]]],
    ['possible', [['OLD', { email: MAIL }, true], ['ME', { email: MAIL }]]],
    ['two_steps', [['OLD', { taxId: TAX }, true], ['MID', { taxId: TAX, accountNumber: ACCOUNT }], ['ME', { accountNumber: ACCOUNT }]]],
    ['crowd', [['OLD', { taxId: TAX }, true], ...Array.from({ length: 11 }, (_, i) => [`J${i}`, { taxId: TAX }]), ['ME', { taxId: TAX }]]],
  ])('near a blocked seller: says why (%s)', async (because, sellers) => {
    const v = await view(await assessed(sellers), { OLD: 'BLOCKED', MID: 'ACTIVE' });
    expect(v).toMatchObject({ state: 'near_blocked', because: [because], now: null });
  });
  it('nothing found', async () => {
    const v = await view(await assessed([['OTHER', { accountNumber: '5512340987' }, true], ['ME', { accountNumber: ACCOUNT }]]));
    expect(v).toMatchObject({ state: 'none', live: true, now: null, count: 0, sellers: [], crowds: [], notCompared: { group: false, own: false, gone: 0, kinds: [], older: { count: 0, more: false } }, group: { count: 0, steps: 0, blockedCount: 0 } });
  });
  it('what was not compared is told: the circle, own details, sellers that are gone, kinds', async () => {
    const stored = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    const told = async (over) => (await view({ ...stored, ...over })).notCompared;
    expect(await told({ groupPartial: true })).toMatchObject({ group: true });
    expect(await told({ missing: 3 })).toMatchObject({ gone: 3 });
    expect(await told({ unreadableKinds: ['bankAccount', 'phone'] })).toMatchObject({ kinds: ['bankAccount', 'phone'] });
    expect(await told({ unreadableKinds: null })).toMatchObject({ kinds: null });
    expect(await told({ notCompared: 12 })).toMatchObject({ older: { count: 12, more: false } });
    expect(await told({ notCompared: 7, notComparedMore: true })).toMatchObject({ older: { count: 7, more: true } });
    expect(await told({ notCompared: true })).toMatchObject({ older: { count: null, more: true } });
    expect(await told({ notCompared: 0, notComparedMore: null })).toMatchObject({ older: null });
  });
  it('an assessment from before older sellers were counted: not known, never zero', async () => {
    const { notCompared: _, notComparedMore: _more, ...before } = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    for (const stored of [before, { ...before, notCompared: null, notComparedMore: null }]) expect(await view(stored)).toMatchObject({ state: 'none', notCompared: { older: null } });
  });
  it('own details read in part only: the links stay, the answer is not known', async () => {
    const stored = await assessed([['A', { accountNumber: ACCOUNT }], ['ME', { accountNumber: ACCOUNT }]], { change: s => ({ ...s, ownOf: async () => ({ ...await s.ownOf(), partial: true }) }) });
    expect(await view(stored, { A: 'ACTIVE' })).toMatchObject({ state: 'unavailable', count: 1, sellers: [{ sellerId: 'A' }], notCompared: { own: true } });
  });
  it('could not be read, or switched off: no numbers', async () => {
    const seller = { sellerId: 'ME', ...base };
    const none = { count: null, sellers: [], crowds: [], group: null, live: true, notCompared: { group: true, own: false, gone: 0, kinds: ['bankAccount'], older: null } };   // a bank code without a number
    expect(await view(copy(unanswered('unavailable', 'query_failed', { at: AT, seller })))).toMatchObject({ ...none, state: 'unavailable', offReason: null });
    expect(await view(copy(unanswered('off', 'hash_key_missing', { at: AT, seller })))).toMatchObject({ ...none, state: 'off', offReason: 'hash_key_missing' });
    expect(await view(copy(unanswered('off', 'new_code', { at: AT, seller })))).toMatchObject({ state: 'off', offReason: null });
  });
});

describe('the status now', () => {
  const two = () => assessed([['A', { accountNumber: ACCOUNT }], ['ME', { accountNumber: ACCOUNT }]]);
  it('a linked seller blocked since: told, and what the result would be today', async () => {
    const v = await view(await two(), { A: 'BLOCKED' });
    expect(v).toMatchObject({ state: 'none', now: 'linked_to_blocked', sellers: [{ status: 'BLOCKED', blocked: true, blockedThen: false }], group: { blockedCount: 1 } });
  });
  it('a block that was lifted; and one that was only followed by another status', async () => {
    const stored = await assessed([['A', { accountNumber: ACCOUNT }, true], ['ME', { accountNumber: ACCOUNT }]]);
    expect(await view(stored, { A: 'ACTIVE' })).toMatchObject({ state: 'linked_to_blocked', now: 'none', sellers: [{ blocked: false, blockedThen: true }], group: { blockedCount: 0, blocked: [] } });
    expect(await view(stored, { A: ['ACTIVE', true] })).toMatchObject({ now: null, sellers: [{ status: 'ACTIVE', blocked: true }] });
  });
  it('further out: two steps away', async () => {
    const stored = await assessed([['FAR', { taxId: TAX }], ['MID', { taxId: TAX, accountNumber: ACCOUNT }], ['ME', { accountNumber: ACCOUNT }]]);
    const v = await view(stored, { FAR: 'BLOCKED', MID: 'ACTIVE' });
    expect(v).toMatchObject({ state: 'none', now: 'near_blocked', count: 1, group: { count: 2, steps: 2, blocked: [{ sellerId: 'FAR', step: 2, via: 'MID' }] } });
  });
  it('gone since: no status, and what was true then stays', async () => {
    const stored = await assessed([['A', { accountNumber: ACCOUNT }, true], ['ME', { accountNumber: ACCOUNT }]]);
    expect(await view(stored, {})).toMatchObject({ live: true, now: null, sellers: [{ gone: true, status: null, blocked: true, blockedThen: true }] });
  });
  it('an unknown status is named as unknown', async () => {
    for (const odd of ['<b>odd', null]) expect((await view(await two(), { A: [odd, false] })).sellers[0].status).toBe('unknown');
  });
  it('a failed, late or senseless answer: the stored status, no error', async () => {
    vi.useFakeTimers();
    try {
      const stored = await assessed([['A', { accountNumber: ACCOUNT }, true], ['ME', { accountNumber: ACCOUNT }]]);
      const bad = [async () => { throw new Error('value SECRET'); }, () => { throw new Error('x'); }, async () => null, async () => ({ sellers: [{ sellerId: 'A' }] }), () => new Promise(() => {})];
      for (const ask of bad) {
        const answer = view(stored, {}, ask);
        await vi.advanceTimersByTimeAsync(5000);
        const v = await answer;
        expect(v).toMatchObject({ state: 'linked_to_blocked', live: false, now: null, sellers: [{ status: null, blocked: true, blockedThen: true, gone: false }], group: { blockedCount: 1 } });
        expect(JSON.stringify(v)).not.toContain('SECRET');
      }
    } finally { vi.useRealTimers(); }
  });
});

describe('long lists', () => {
  // made by the real rules, because a value with more than ten holders is a crowd: sixty sellers with two at a time
  async function many(n) {
    const stored = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    const others = Array.from({ length: n }, (_, i) => ({ sellerId: `S${String(i).padStart(3, '0')}`, simulated: true, blocked: false, fingerprints: [{ kind: 'taxId', fingerprint: `v${i}` }] }));
    const own = others.map(o => o.fingerprints[0]);
    const { links } = linksOf({ sellerId: 'ME', simulated: true, own, others, counts: own.map(p => ({ ...p, count: 2, blocked: false })) });
    const members = links.map(({ sellerId, kinds, reasons, current }) => ({ sellerId, step: 1, blocked: false, via: { sellerId: 'ME', kinds, reasons, current } }));
    return copy({ ...stored, links: links.slice(0, 50), linkCount: n, group: { ...stored.group, members: members.slice(0, 50), memberCount: n, steps: 1 } });
  }
  it('twenty are listed with the true number; one query; who is blocked now comes first', async () => {
    const stored = await many(63);
    const ask = reader({ ...Object.fromEntries(stored.links.map(l => [l.sellerId, 'ACTIVE'])), S045: 'BLOCKED' });
    const v = await view(stored, {}, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toHaveLength(50);
    expect(v.count).toBe(63);
    expect(v.sellers).toHaveLength(20);
    expect(v.sellers.slice(0, 2).map(s => s.sellerId)).toEqual(['S045', 'S000']);
    expect(v.group).toMatchObject({ count: 63, more: true, blockedCount: 1 });
  });
  it('an id too long to show is left out, and its status still asked for', async () => {
    const long = 'x'.repeat(101);
    const stored = await assessed([[long, { accountNumber: ACCOUNT }, true], ['ME', { accountNumber: ACCOUNT }]]);
    expect(await view(stored, { [long]: 'BLOCKED' })).toMatchObject({ live: true, sellers: [{ sellerId: null, status: 'BLOCKED' }], group: { blocked: [{ sellerId: null }] } });
  });
  it('crowds: one entry for each kind', async () => {
    const stored = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    const crowd = (kind, count, reason = null) => ({ kind, count, reason });
    const v = await view({ ...stored, blocked: 'near_blocked', crowds: [crowd('bankAccount', 40, 'crowd_with_blocked'), crowd('bankAccount', 12), crowd('bankAccount', 11), crowd('address', 6)], crowdCount: 4 });
    expect(v.crowds).toEqual([{ kind: 'bankAccount', limit: 10, blocked: true }, { kind: 'address', limit: 5, blocked: false }]);
  });
  it('too large to judge', async () => {
    const stored = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    expect(await view({ ...stored, groupPartial: true, group: { ...stored.group, tooLarge: true } })).toMatchObject({ group: { tooLarge: true }, notCompared: { group: true } });
  });
});

describe('a row that was changed', () => {
  const good = () => assessed([['A', { accountNumber: ACCOUNT }, true], ['ME', { accountNumber: ACCOUNT }]]);
  it('is unreadable as a whole when a part is no such part', async () => {
    const stored = await good();
    const link = stored.links[0], member = stored.group.members[0];
    const bad = [
      'text', 7, [], {}, { version: 'seller-links-v9' }, { at: 'yesterday' }, { at: null }, { status: 'fine' }, { blocked: 'new_code' }, { blocked: undefined }, { simulated: 'yes' },
      { links: null }, { links: [null] }, { links: [] }, { linkCount: 0 }, { linkCount: '1' }, { linkCount: 1.5 }, { linkCount: null },
      { links: [{ ...link, sellerId: '' }] }, { links: [{ ...link, strength: 'sure' }] }, { links: [{ ...link, kinds: [] }] }, { links: [{ ...link, kinds: 'taxId' }] }, { links: [{ ...link, blocked: 1 }] }, { links: [{ ...link, current: null }] },
      { links: [link, link], linkCount: 2 }, { links: [{ ...link, strength: 'possible' }] },
      { crowds: [{ kind: 'taxId', count: 2, reason: null }], crowdCount: 1 }, { crowds: {}, crowdCount: 0 }, { crowdCount: 4 },
      { group: null }, { group: { ...stored.group, members: null } }, { group: { ...stored.group, memberCount: 0 } }, { group: { ...stored.group, members: [{ ...member, step: 9 }] } }, { group: { ...stored.group, members: [{ ...member, via: null }] } }, { group: { ...stored.group, nearestBlocked: 7 } }, { group: { ...stored.group, tooLarge: 'no' } },
      { groupPartial: null }, { partial: null }, { missing: -1 }, { missing: null }, { notCompared: -1 }, { notCompared: 1.5 }, { notCompared: false }, { notCompared: 'many' }, { notComparedMore: 'yes' }, { unreadableKinds: 'taxId' },
    ];
    for (const over of bad) {
      const changed = over !== null && typeof over === 'object' && !Array.isArray(over) && Object.keys(over).length > 0 ? { ...stored, ...over } : over;
      expect([over, await view(changed, { A: 'BLOCKED' })]).toEqual([over, UNREADABLE]);
    }
  });
  it('never says that nothing was found when the row itself shows a blocked seller, nor the other way round', async () => {
    const stored = await good();
    expect(await view({ ...stored, blocked: null })).toEqual(UNREADABLE);
    expect(await view({ ...stored, blocked: 'near_blocked' })).toEqual(UNREADABLE);
    const none = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    expect(await view({ ...none, blocked: 'linked_to_blocked' })).toEqual(UNREADABLE);
    expect(await view({ ...none, partial: true })).toEqual(UNREADABLE);
  });
  it('a code that this version does not know becomes "other" and spoils nothing', async () => {
    const stored = await assessed([['A', { accountNumber: ACCOUNT, email: MAIL }], ['ME', { accountNumber: ACCOUNT, email: MAIL }]]);
    const v = await view({ ...stored, links: [{ ...stored.links[0], kinds: ['bankAccount', 'faceprint', 'constructor'], reasons: ['same_owner', '<b>new'] }], unreadableKinds: ['taxId', 'faceprint'] }, { A: 'ACTIVE' });
    expect(v.sellers[0]).toMatchObject({ kinds: ['bankAccount', 'other'], reasons: ['same_owner'] });
    expect(v.notCompared.kinds).toEqual(['taxId', 'other']);
    expect(JSON.stringify(v)).not.toMatch(/faceprint|constructor|<b>/);
  });
});
