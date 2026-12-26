// seller plan S2 Task 6: what the seller page gets about linked sellers. The assessments are made by the real assessLinks on the real
// store over a small database, as JSON; a row that somebody changed is told to be unreadable and never reads as "nothing found".
import { describe, it, expect, vi } from 'vitest';
import { unanswered } from '../links/assess.js';
import { linkedSellersView } from '../linked-view.js';
import { ACCOUNT, AT, largeGroup, linkWorld, MAIL, manyLinks, PHONE, TAX } from './helpers/link-world.js';

const base = { country: 'US', routingNumber: '021000021' };
const copy = (x) => JSON.parse(JSON.stringify(x));

/** The stored assessment of ME. sellers: [id, details, blocked?][] */
async function assessed(sellers, options) {
  const world = linkWorld({ simulated: true });
  for (const [id, details, blocked] of sellers) { await world.add(id, details); if (blocked) world.block(id); }
  return world.assess('ME', options);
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
      state: 'linked_to_blocked', comparable: true, at: AT, simulated: true, live: true, now: null, offReason: null, because: [], weaker: null,
      notCompared: { group: false, own: false, gone: 0, kinds: [], unread: { count: 0, more: false } },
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
  it('a weaker link says over which kinds', async () => {
    expect(await view(await assessed([['OLD', { email: MAIL }, true], ['X', { phone: PHONE }], ['ME', { email: MAIL, phone: PHONE }]]), { OLD: 'BLOCKED', X: 'ACTIVE' })).toMatchObject({ because: ['possible'], weaker: { count: 1, kinds: ['email'] } });
  });
  it('a seller without any detail to compare', async () => {
    const stored = await assessed([['A', { accountNumber: ACCOUNT }], ['ME', {}]]);
    expect(stored).toMatchObject({ status: 'done', different: {} });
    expect(await view(stored)).toMatchObject({ state: 'none', comparable: false, count: 0 });
    expect(await view(await assessed([['ME', { accountNumber: ACCOUNT }]]))).toMatchObject({ comparable: true });
  });
  it('sellers that were never read are counted by the store', async () => {
    const world = linkWorld();
    await world.add('ME', { accountNumber: ACCOUNT }); world.unread('U1', { taxId: TAX }); world.unread('U2', { email: MAIL }); world.unread('NOTHING', {});
    expect((await world.view(await world.assess())).notCompared.unread).toEqual({ count: 2, more: false });
    for (let i = 0; i < 120; i++) world.unread(`V${i}`, { taxId: TAX });
    expect((await world.view(await world.assess())).notCompared.unread).toEqual({ count: expect.any(Number), more: true });
  });
  it('the circle counts as not read whole whatever groupPartial says', async () => {
    const stored = await assessed([['A', { accountNumber: ACCOUNT }], ['ME', { accountNumber: ACCOUNT }]]);
    for (const over of [{ tooLarge: true }, { status: 'unavailable', members: [], memberCount: 0, steps: 0 }]) expect(await view({ ...stored, groupPartial: false, group: { ...stored.group, ...over } }, { A: 'ACTIVE' })).toMatchObject({ notCompared: { group: true } });
  });
  it('nothing found', async () => {
    const v = await view(await assessed([['OTHER', { accountNumber: '5512340987' }, true], ['ME', { accountNumber: ACCOUNT }]]));
    expect(v).toMatchObject({ state: 'none', live: true, now: null, count: 0, sellers: [], crowds: [], notCompared: { group: false, own: false, gone: 0, kinds: [], unread: { count: 0, more: false } }, group: { count: 0, steps: 0, blockedCount: 0 } });
  });
  it('what was not compared is told: the circle, own details, sellers that are gone, kinds', async () => {
    const stored = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    const told = async (over) => (await view({ ...stored, ...over })).notCompared;
    expect(await told({ groupPartial: true })).toMatchObject({ group: true });
    expect(await told({ missing: 3 })).toMatchObject({ gone: 3 });
    expect(await told({ unreadableKinds: ['bankAccount', 'phone'] })).toMatchObject({ kinds: ['bankAccount', 'phone'] });
    expect(await told({ unreadableKinds: null })).toMatchObject({ kinds: null });
    expect(await told({ notCompared: 12 })).toMatchObject({ unread: { count: 12, more: false } });
    expect(await told({ notCompared: 7, notComparedMore: true })).toMatchObject({ unread: { count: 7, more: true } });
    expect(await told({ notCompared: 5, notComparedMore: undefined })).toMatchObject({ unread: null });
    expect(await told({ notCompared: 0, notComparedMore: null })).toMatchObject({ unread: null });
  });
  it('an assessment from before unread sellers were counted: not known, never zero', async () => {
    const { notCompared: _, notComparedMore: _more, ...before } = await assessed([['ME', { accountNumber: ACCOUNT }]]);
    for (const stored of [before, { ...before, notCompared: null, notComparedMore: null }]) expect(await view(stored)).toMatchObject({ state: 'none', notCompared: { unread: null } });
  });
  it('own details read in part only: the links stay, the answer is not known', async () => {
    const stored = await assessed([['A', { accountNumber: ACCOUNT }], ['ME', { accountNumber: ACCOUNT }]], { change: s => ({ ...s, ownOf: async (id) => ({ ...await s.ownOf(id), partial: true }) }) });
    expect(await view(stored, { A: 'ACTIVE' })).toMatchObject({ state: 'unavailable', count: 1, sellers: [{ sellerId: 'A' }], notCompared: { own: true } });
  });
  it('could not be read, or switched off: no numbers', async () => {
    const seller = { sellerId: 'ME', ...base };
    const none = { count: null, sellers: [], crowds: [], group: null, live: true, notCompared: { group: true, own: false, gone: 0, kinds: ['bankAccount'], unread: null } };   // a bank code without a number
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
  const full = async (change = () => {}) => { const world = linkWorld(); await manyLinks(world); await change(world); return { world, stored: await world.assess() }; };
  it('twenty are listed with the true number; one query; who is blocked now comes first', async () => {
    const { stored } = await full();
    const ask = reader({ ...Object.fromEntries(stored.links.map(l => [l.sellerId, 'ACTIVE'])), S045: 'BLOCKED' });
    const v = await view(stored, {}, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toHaveLength(50);
    expect(v).toMatchObject({ count: 63, now: 'linked_to_blocked' });
    expect(v.sellers).toHaveLength(20);
    expect(v.sellers.slice(0, 2).map(s => s.sellerId)).toEqual(['S045', 'S000']);
    expect(v.group).toMatchObject({ count: 63, more: true, blockedCount: 1 });
  });
  it('who is not stored was not asked about: the answer of today is not known, unless a listed one gives the strongest', async () => {
    const none = await full();
    expect(none.stored).toMatchObject({ linkCount: 63, blocked: null });
    none.world.block('S060');
    expect(await none.world.view(none.stored)).toMatchObject({ state: 'none', now: 'unknown' });
    const { world, stored } = await full(w => w.block('S001'));
    expect(await world.view(stored)).toMatchObject({ state: 'linked_to_blocked', now: null });
    world.set('S001', { status: 'ACTIVE' });
    expect(await world.view(stored)).toMatchObject({ state: 'linked_to_blocked', now: 'unknown' });
  });
  it('nor is it known when many share a detail and nobody asked about them again', async () => {
    const world = linkWorld();
    for (let i = 0; i < 11; i++) await world.add(`J${i}`, { taxId: TAX });
    await world.add('A', { accountNumber: ACCOUNT }); world.block('A');
    await world.add('ME', { taxId: TAX, accountNumber: ACCOUNT });
    const stored = await world.assess();
    world.set('A', { status: 'ACTIVE' });
    expect(await world.view(stored)).toMatchObject({ state: 'linked_to_blocked', now: 'unknown' });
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
    const world = linkWorld(); await largeGroup(world);
    expect(await world.view(await world.assess())).toMatchObject({ count: 27, group: { count: 27, steps: 1, tooLarge: true }, notCompared: { group: true } });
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
      { groupPartial: null }, { partial: null }, { missing: -1 }, { missing: null }, { notCompared: -1 }, { notCompared: 1.5 }, { notCompared: false }, { notCompared: true }, { different: null }, { different: [] }, { different: {} }, { different: { taxId: 0 } }, { notCompared: 'many' }, { notComparedMore: 'yes' }, { unreadableKinds: 'taxId' },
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
