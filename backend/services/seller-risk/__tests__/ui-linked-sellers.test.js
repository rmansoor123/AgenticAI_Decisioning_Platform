// seller plan S2 Task 6: "Linked sellers" on the seller page: the words for each result, what may not be said, and when S1's list stays. The
// answers come from the real store, assessment and view; where a test changes one, it changes the stored row and not the answer.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { mount, stubServer, stubStorage, words } from '../../../__tests__/helpers/mini-dom.js';
import { KINDS } from '../links/kinds.js';
import { HARMLESS_REASONS } from '../links/rules.js';
import { describeDecision, honestDecision, honestDecisionV2, linkAnswerOf, LINK_NOTES } from '../decision.js';
import { honestAssessmentView } from '../view.js';
import { linkedSellersView } from '../linked-view.js';
import { ACCOUNT, AT, largeGroup, linkWorld, MAIL, manyLinks, PHONE, TAX } from './helpers/link-world.js';
import * as f from '../../../../src/components/seller-risk/linkedSellersFormat.js';

const { MemoryRouter } = await import('react-router-dom');
const { default: HonestAssessment } = await import('../../../../src/components/seller-risk/HonestAssessment.jsx');

const CLAIMS = { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true };
const DUPLICATE = { status: 'done', count: 1, weakCount: 0, more: false, sellers: [{ sellerId: 'SLR-7', kinds: ['email'], weak: false }] };
/** What the route answers for a seller with this stored link assessment; rules: 1 for a row from before. */
function dataOf(linkAssessment, linked, { rules = 2 } = {}) {
  const made = rules === 1 ? honestDecision({ checks: [], isCompany: true }) : honestDecisionV2({ checks: [], isCompany: true, links: linkAnswerOf(linkAssessment) });
  const seller = { status: 'ACTIVE', onboardingRiskAssessment: { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT }, honestAssessment: { ...made, at: AT, claims: CLAIMS, checks: [], duplicates: DUPLICATE } };
  return { ...honestAssessmentView(seller), ...(linked && { linked }) };
}

let page; let server; let world;
beforeEach(() => { world = linkWorld(); stubStorage({}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => { await page?.unmount(); page = null; server?.restore(); vi.restoreAllMocks(); });
async function open(data) {
  await page?.unmount(); server?.restore();
  server = stubServer(() => data);
  page = await mount(React.createElement(MemoryRouter, { initialEntries: ['/risk-profiles'] }, React.createElement(HonestAssessment, { sellerId: 'ME' })));
  return page.text();
}
/** The page for a stored assessment, with the status that everybody has now. */
const show = async (stored) => open(dataOf(stored, await world.view(stored)));
/** The stored assessment of ME among these others: { id: details | [older details, details] }. */
async function among(others, mine = { accountNumber: ACCOUNT }, { blocked = [] } = {}) {
  for (const [id, details] of Object.entries(others)) await world.add(id, ...[details].flat());
  await world.add('ME', ...[mine].flat());
  blocked.forEach(id => world.block(id));
  return world.assess();
}
const SAME = { accountNumber: ACCOUNT };
const heads = (level = 'h4') => page.root.all(n => n.localName === level).map(words);
const links = () => page.root.all(n => n.localName === 'a').map(a => [words(a), a.getAttribute('href')]);
const item = (id) => page.root.all(n => n.localName === 'li').map(words).find(t => t.startsWith(id));
const NOTHING = 'Nothing found: no other seller has enough details in common with this one.';
const UNREADABLE = 'An assessment of links is stored for this seller, but it could not be read. That says nothing for or against the seller.';
const failing = { change: s => ({ ...s, ownOf: async () => { throw new Error('down'); } }) };
const inPart = { change: s => ({ ...s, ownOf: async (id) => ({ ...await s.ownOf(id), partial: true }) }) };

describe('the words', () => {
  it('for every kind and every harmless reason of the rules', () => {
    expect(Object.keys(f.KIND_TEXT).sort()).toEqual([...Object.keys(KINDS), 'other'].sort());
    expect(Object.keys(f.HARMLESS_TEXT).sort()).toEqual([...new Set(Object.values(HARMLESS_REASONS))].sort());
  });
  it('the fixed sentences, word for word', () => {
    expect(f.LINK_IS_NO_PROOF).toBe('A link is no proof that the sellers belong together or did anything wrong. It has no effect on the onboarding decision; it is only recorded.');
    expect(f.NOT_ASSESSED).toBe('Links to other sellers have not been assessed yet for this seller. That does not mean that there are none.');
    expect(f.CIRCLE_PARTIAL).toBe('The wider circle could not be read completely.');
  });
});

describe('one sentence for each result', () => {
  const crowd = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`J${i}`, { taxId: TAX }]));
  it.each([
    ['linked to a blocked seller', { OLD: SAME }, SAME, ['OLD'], 'Linked to a blocked seller: they have a bank account, tax id, ID document or register number in common.'],
    ['e-mail and phone', { OLD: { email: MAIL, phone: PHONE } }, { email: MAIL, phone: PHONE }, ['OLD'], 'Noted only: a blocked seller has the same e-mail address and phone number, as families, accountants and agencies often do.'],
    ['one weaker link', { OLD: { email: MAIL } }, { email: MAIL }, ['OLD'], 'Noted only: a blocked seller has the same e-mail address, which alone is a weaker link.'],
    ['several weaker links', { OLD: { email: MAIL }, OLD2: { phone: PHONE } }, { email: MAIL, phone: PHONE }, ['OLD', 'OLD2'], 'Noted only: 2 blocked sellers have weaker links with this one, over e-mail address and phone number.'],
    ['two steps', { OLD: { taxId: TAX }, MID: { taxId: TAX, ...SAME } }, SAME, ['OLD'], 'Noted only: a seller linked with this one is in turn linked with a blocked seller.'],
    ['a crowd', crowd, { taxId: TAX }, ['J3'], 'Noted only: a detail that many sellers share is also used by a blocked seller.'],
    ['nothing found', { A: { taxId: TAX } }, SAME, [], NOTHING],
    ['others, none blocked', { A: SAME }, SAME, [], 'No link to a blocked seller was found.'],
    ['nothing to compare', { A: SAME }, {}, [], 'Nothing to compare: this seller has stated no detail that can be compared.'],
  ])('%s', async (_name, others, mine, blocked, sentence) => {
    const t = await show(await among(others, mine, { blocked }));
    expect(heads()).toContain('Linked sellers');
    expect(t).toContain(sentence); expect(t).toContain(f.LINK_IS_NO_PROOF);
    if (sentence !== NOTHING) expect(t).not.toContain('Nothing found');
  });
  it('several reasons in one sentence', async () => {
    expect(await show(await among({ ...crowd, OLD: { email: MAIL } }, { taxId: TAX, email: MAIL }, { blocked: ['J3', 'OLD'] }))).toContain('Noted only: a blocked seller has the same e-mail address, which alone is a weaker link; a detail that many sellers share is also used by a blocked seller.');
  });
  it('could not be read, and switched off; the missing parts are not named as well', async () => {
    await among({ A: SAME });
    const off = await world.assess('ME', { key: null });
    for (const [stored, sentence] of [
      [await world.assess('ME', failing), 'Whether other sellers are linked with this one could not be read. That does not mean that there are none.'],
      [off, 'The comparison with other sellers is switched off: no key for it is set up. That does not mean that there are none.'],
      [{ ...off, reason: 'hash_key_invalid' }, 'The comparison with other sellers is switched off: the key for it cannot be used. That does not mean that there are none.'],
    ]) {
      const t = await show(stored);
      expect(t).toContain(sentence); expect(t).toContain('Assessed 2026-12-25 12:00:00 UTC; the result holds for that moment.');
      expect(t).not.toMatch(/wider circle could not be read|sellers? ha\w+ (still|not been compared)|_/);
    }
  });
  it('a row, or an answer, that cannot be read', async () => {
    const stored = await among({ A: SAME });
    expect(await show({ ...stored, linkCount: 9 })).toContain(UNREADABLE); expect(page.text()).not.toContain('Assessed 2026');
    for (const odd of ['text', {}, { state: 'new_code' }]) { expect(await open(dataOf(stored, odd))).toContain(UNREADABLE); expect(page.text()).not.toContain('new_code'); }
  });
  it('the moment it holds for', async () => { expect(await show(await among({}))).toContain('Assessed 2026-12-25 12:00:00 UTC; the result holds for that moment.'); });
});

describe('"nothing found" only when everything was read', () => {
  it.each([
    ['the circle', { groupPartial: true }, 'The wider circle could not be read completely.'],
    ['one that is gone', { missing: 1 }, '1 seller with the same details is no longer stored, so nothing can be said about that one.'],
    ['some that are gone', { missing: 3 }, '3 sellers with the same details are no longer stored, so nothing can be said about them.'],
    ['kinds', { unreadableKinds: ['phone', 'faceprint', 'taxId'] }, 'Stated by this seller but not compared, because it cannot be read: tax id, phone number and another detail.'],
    ['kinds not known', { unreadableKinds: null }, 'Which details of this seller could not be compared is not known.'],
    ['unread sellers not known', { notCompared: null, notComparedMore: null }, 'Whether other sellers have still to be compared is not known.'],
    ['unread sellers perhaps more', { notComparedMore: undefined }, 'Whether other sellers have still to be compared is not known.'],
  ])('%s', async (_name, over, sentence) => {
    const t = await show({ ...await among({}), ...over });
    expect(t).not.toContain('Nothing found');
    expect(t).toContain('No link was found in what could be compared.'); expect(t).toContain(sentence);
    const some = await show({ ...await among({ A: SAME }), ...over });
    expect(some).toContain('No link to a blocked seller was found in what could be compared.');
  });
  it.each([[{ notCompared: 12 }, '12 sellers have not been compared yet.'], [{ notCompared: 1 }, '1 seller has not been compared yet.'], [{ notCompared: 100, notComparedMore: true }, 'At least 100 sellers have not been compared yet.'],
    [{ notCompared: 1, notComparedMore: true }, 'At least 1 seller has not been compared yet.'], [{ notComparedMore: true }, 'Some sellers may not have been compared yet.']])('sellers never read: %o', async (over, sentence) => {
    const alone = await among({});
    expect(await show({ ...alone, ...over })).toContain(`No link found so far. ${sentence}`);
    expect(page.text()).not.toMatch(/Nothing found|older/);
    expect(await show({ ...alone, ...over, groupPartial: true })).toMatch(/No link found so far\. .*The wider circle could not be read completely\./);
    expect(await show({ ...await among({ A: SAME }), ...over })).toContain(`No link to a blocked seller found so far. ${sentence}`);
    world.block('A');
    const t = await show({ ...await world.assess(), ...over });
    expect(t.split(sentence)).toHaveLength(2); expect(t).not.toContain('so far');
  });
  it('as the store counts them', async () => {
    world.unread('U1', { taxId: TAX });
    expect(await show(await among({}))).toContain('No link found so far. 1 seller has not been compared yet.');
  });
  it('without any detail: what was stated but cannot be read is told, the rest does not matter', async () => {
    const t = await show({ ...await among({}, {}), unreadableKinds: ['taxId'], notCompared: 5, groupPartial: true });
    expect(t).toContain('Nothing to compare: this seller has stated no detail that can be compared.'); expect(t).toContain('because it cannot be read: tax id.');
    expect(t).not.toMatch(/5 sellers|wider circle could/);
  });
  it('a crowd is something found', async () => {
    const t = await show(await among(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`J${i}`, SAME]))));
    expect(t).not.toContain('Nothing found'); expect(t).toContain('No link to a blocked seller was found.');
    expect(item('Bank account')).toBe('Bank account shared by more than 10 sellers. So many prove no link.');
  });
});

describe('each linked seller', () => {
  const linkedTo = async (change) => { const stored = await among({ A: SAME }); change?.(); return show(stored); };
  it('link, strength, shared kinds, harmless reasons, status and whether it is still so', async () => {
    const both = { ...SAME, email: MAIL };
    const stored = await among({ A: both, 'S&3': [{ phone: PHONE }, {}] }, { ...both, phone: PHONE });
    world.set('S&3', { status: 'UNDER_REVIEW' });
    await show(stored);
    expect(links()).toEqual([['A', '/risk-profiles?seller=A'], ['S&3', '/risk-profiles?seller=S%263']]);
    expect(item('A ')).toBe('A Strong link Same bank account and e-mail address. Can be harmless: a joint account or one owner with two shops; a family, or the same accountant or agency. Status now: Active. Both sellers still stated these details at the assessment.');
    expect(item('S&3')).toBe('S&3 Possible link Same phone number. Can be harmless: a family, or the same accountant or agency. Status now: Under review. At least one of the two had changed some of these details before the assessment.');
  });
  it.each([
    ['blocked since', { status: 'BLOCKED' }, 'Status now: Blocked. This has changed since the assessment.'],
    ['blocked in between', { status: 'ACTIVE', blockedBefore: true }, 'Status now: Active, was blocked before. This has changed since the assessment.'],
    ['a status from later', { status: 'NEW_CODE' }, 'Status now: Unknown.'],
  ])('status: %s', async (_name, status, sentence) => { await linkedTo(() => world.set('A', status)); expect(item('A ')).toContain(sentence); });
  it.each([
    ['blocked', { status: 'BLOCKED' }, 'Status now: Blocked.', 'A Strong link Blocked Same'],
    ['blocked before', { status: 'ACTIVE', blockedBefore: true }, 'Status now: Active, was blocked before.', 'A Strong link Blocked before Same'],
    ['lifted', { status: 'ACTIVE' }, 'Status now: Active. This has changed since the assessment, when the seller was blocked or had been blocked before.', 'A Strong link Same'],
  ])('blocked at the assessment, now: %s', async (_name, status, sentence, start) => {
    const stored = await among({ A: SAME }, SAME, { blocked: ['A'] });
    world.set('A', status); await show(stored);
    expect(item('A ')).toContain(sentence); expect(item('A ').startsWith(start)).toBe(true);
  });
  it('without a status of today, "blocked before" is told as possible: gone, or not readable', async () => {
    await among({ A: SAME, B: SAME }); world.set('A', { status: 'ACTIVE', blockedBefore: true });
    const stored = await world.assess();
    const down = await linkedSellersView({ linkAssessment: stored }, { blockStatusOf: async () => { throw new Error('down'); } });
    expect(await open(dataOf(stored, down))).toContain('The status now could not be read. Shown is what was stored on 2026-12-25 12:00:00 UTC.');
    expect(item('A ')).toMatch(/^A Strong link Blocked or blocked before Same .*Status on 2026-12-25 12:00:00 UTC: blocked or blocked before\./);
    expect(item('B ')).toContain('Status on 2026-12-25 12:00:00 UTC: not blocked.'); expect(page.text()).not.toContain('Status now:');
    world.remove('A'); world.remove('B'); await show(stored);
    expect(item('A ')).toMatch(/^A Strong link Blocked or blocked before Same .*No longer stored\. At the assessment the seller was blocked or had been blocked before\./);
    expect(item('B ')).toContain('No longer stored. At the assessment the seller was not blocked.');
  });
  it('unknown codes are never shown raw', async () => {
    const stored = await among({ A: SAME });
    const t = await show({ ...stored, links: [{ ...stored.links[0], kinds: ['taxId', 'faceprint', 'constructor'], reasons: ['new_reason', 'toString'] }], crowds: [{ kind: 'faceprint', count: 40, reason: null }], crowdCount: 1 });
    expect(item('A ')).toMatch(/^A Strong link Same tax id and another detail\. Status now/);
    expect(item('Another detail')).toBeDefined(); expect(t).not.toMatch(/faceprint|constructor|new.reason|toString/);
  });
  it('an id too long to show', async () => {
    await show(await among({ ['x'.repeat(101)]: SAME }));
    expect(links()).toEqual([]); expect(item('A seller whose id is too long to show')).toBeDefined();
  });
  it('one alone: no word about a shortened list', async () => { expect(await linkedTo()).toContain('1 other seller is linked with this one.'); expect(page.text()).not.toContain('are listed'); });
});

describe('changed since the assessment', () => {
  it('now linked to a blocked seller; "nothing found" is not left alone beside it', async () => {
    const stored = await among({ A: SAME }); world.block('A');
    const t = await show(stored);
    expect(t).toContain('With the status that the sellers have now, this seller would be linked to a blocked seller.'); expect(t).toContain('No link to a blocked seller was found at the time.');
  });
  it('now near one', async () => {
    const stored = await among({ A: { email: MAIL } }, { email: MAIL }); world.block('A');
    expect(await show(stored)).toContain('With the status that the sellers have now, a blocked seller would be noted near this one.');
  });
  it('now none', async () => {
    const stored = await among({ A: SAME }, SAME, { blocked: ['A'] }); world.set('A', { status: 'ACTIVE' });
    expect(await show(stored)).toContain('With the status that the sellers have now, no link to a blocked seller would be found.');
  });
  it('a list that was cut: the true number, and that the result of today is not known', async () => {
    await manyLinks(world); world.block('S001');
    const stored = await world.assess(); world.set('S001', { status: 'ACTIVE' });
    const t = await show(stored);
    expect(t).toContain('63 other sellers are linked with this one. The first 20 are listed, blocked ones first.');
    expect(t).toContain('What the result would be with the status that the sellers have now is not known, because not all of them were asked about.');
    expect(t).not.toContain('With the status that the sellers have now');
  });
});

describe('details that many share, and the group', () => {
  const GROUP = 'Group over strong links';
  it('crowds by kind', async () => {
    const stored = await among({}, SAME);
    await show({ ...stored, blocked: 'near_blocked', crowds: [{ kind: 'taxId', count: 40, reason: 'crowd_with_blocked' }, { kind: 'address', count: 7, reason: null }], crowdCount: 2 });
    expect(item('Tax id')).toBe('Tax id shared by more than 10 sellers, a blocked one among them. So many prove no link.');
    expect(item('Address')).toBe('Address shared by more than 5 sellers. So many prove no link.');
  });
  it('the number of sellers, the steps and who is blocked, under a heading of its own level', async () => {
    const t = await show(await among({ A: SAME, MID: { ...SAME, taxId: TAX }, FAR: { taxId: TAX } }, SAME, { blocked: ['A', 'FAR'] }));
    expect(heads('h5')).toEqual([GROUP]); expect(heads()).not.toContain(GROUP);
    expect(t).toContain('3 other sellers, up to 2 steps away. 2 of them are blocked or were blocked before:');
    expect(item('FAR')).toBe('FAR: 2 steps away, over MID');
  });
  it('none blocked', async () => {
    expect(await show(await among({ A: SAME }))).toContain('1 other seller, 1 step away. Not blocked.');
    expect(await show(await among({ B: SAME }))).toContain('2 other sellers, 1 step away. None of them is blocked.');
  });
  it('a group that was cut', async () => {
    await manyLinks(world); expect(await show(await world.assess())).toContain('63 other sellers, 1 step away. None of those that were looked at is blocked.');
    for (let i = 0; i < 30; i++) world.block(`S${String(i).padStart(3, '0')}`);
    expect(await show(await world.assess())).toContain('At least 30 of them are blocked or were blocked before; the first 20 are listed:');
  });
  it('too large to judge', async () => {
    await largeGroup(world);
    const stored = await world.assess();
    for (const s of [stored, { ...stored, groupPartial: false }]) {
      const t = await show(s);
      expect(t).toContain('The group is too large to judge: more than 200 sellers are connected.');
      expect(t).toContain(f.CIRCLE_PARTIAL); expect(t).not.toMatch(/None of|Not blocked/);
    }
  });
  it('without a group no heading for one', async () => { await show(await among({})); expect(heads('h5')).toEqual([]); });
});

describe('beside the section of S1', () => {
  const S1 = 'Other sellers with the same details';
  it('takes its place when there is an answer about links', async () => {
    await show(await among({ A: SAME }));
    expect(heads()).toContain('Linked sellers'); expect(heads()).not.toContain(S1); expect(page.text()).not.toContain('SLR-7');
  });
  it('without an answer what S1 found stays, also when some links were found before it broke off', async () => {
    const whole = await among({ A: SAME });
    const part = await world.assess('ME', inPart);
    expect(part).toMatchObject({ status: 'unavailable', linkCount: 1 });
    for (const stored of [await world.assess('ME', { key: null }), await world.assess('ME', failing), { ...whole, linkCount: 9 }, part]) {
      expect(await show(stored)).toContain('SLR-7'); expect(heads()).toEqual(expect.arrayContaining(['Linked sellers', S1]));
    }
    expect(page.text()).toContain('This seller has more details than were read.'); expect(item('A ')).toBeDefined();
  });
  it('a row from before keeps the section of S1 unchanged', async () => {
    const t = await open(dataOf(null, null, { rules: 1 }));
    expect(heads()).toContain(S1); expect(heads()).not.toContain('Linked sellers');
    expect(t).toMatch(/1 other seller with the same .* SLR-7: same e-mail address This is no proof that the sellers belong together/);
  });
  it('not yet assessed: decided with links, but none are stored; or a seller without any assessment', async () => {
    expect(await open(dataOf(null, null))).toContain(f.NOT_ASSESSED); expect(heads()).toContain(S1);
    expect(await open(honestAssessmentView({ status: 'ACTIVE' }))).toContain(f.NOT_ASSESSED);
  });
  it('links are shown although the honest assessment is missing', async () => {
    const linked = await world.view(await among({ A: SAME }));
    await open({ ...honestAssessmentView({ status: 'ACTIVE' }), linked }); expect(item('A ')).toBeDefined();
  });
  it('simulated sellers are named so', async () => {
    world = linkWorld({ simulated: true });
    expect(await show(await among({ A: SAME }))).toContain('These are simulated sellers. That says nothing about real ones.');
  });
});

describe('the honest decision v2 in words', () => {
  it('its reason', async () => {
    const t = await show(await among({ A: SAME }, SAME, { blocked: ['A'] }));
    const [sentence] = describeDecision({ reasons: ['linked_to_blocked'], missing: [], contradicted: [], notes: [] });
    expect(sentence).toMatch(/blocked.*not proof/); expect(t).toContain(sentence); expect(t).toContain('Would go to a person');
  });
  it('every note that it can have', async () => {
    const none = await among({});
    const rows = {
      near_blocked: { ...none, blocked: 'near_blocked', crowds: [{ kind: 'taxId', count: 40, reason: 'crowd_with_blocked' }], crowdCount: 1 },
      unavailable: await world.assess('ME', failing), off: await world.assess('ME', { key: null }),
      group_partial: { ...none, groupPartial: true }, not_all_compared: { ...none, notCompared: 2 }, sellers_missing: { ...none, missing: 1 },
    };
    expect(Object.keys(rows).sort()).toEqual(Object.keys(LINK_NOTES).sort());
    for (const [note, stored] of Object.entries(rows)) expect(await show(stored)).toContain(`Noted, not decisive: ${LINK_NOTES[note]}.`);
  });
});
