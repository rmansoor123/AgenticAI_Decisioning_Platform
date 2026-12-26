// seller plan S2 Task 6: "Linked sellers" on the seller page: the words for each result, what may not be said, and when S1's list stays.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { mount, stubServer, stubStorage, words } from '../../../__tests__/helpers/mini-dom.js';
import { KINDS } from '../links/kinds.js';
import { HARMLESS_REASONS } from '../links/rules.js';
import { describeDecision, honestDecision, honestDecisionV2, LINK_NOTES } from '../decision.js';
import { honestAssessmentView } from '../view.js';
import * as f from '../../../../src/components/seller-risk/linkedSellersFormat.js';

const { MemoryRouter } = await import('react-router-dom');
const { default: HonestAssessment } = await import('../../../../src/components/seller-risk/HonestAssessment.jsx');

const AT = '2026-12-25T12:00:00.000Z';
const WHOLE = { group: false, own: false, gone: 0, kinds: [], older: { count: 0, more: false } };
const linked = (over = {}) => ({ state: 'none', at: AT, simulated: false, live: true, now: null, offReason: null, because: [], notCompared: WHOLE, count: 0, sellers: [], crowds: [], group: { count: 0, steps: 0, tooLarge: false, blockedCount: 0, more: false, blocked: [] }, ...over });
const other = (over = {}) => ({ sellerId: 'SLR-2', strength: 'strong', kinds: ['bankAccount', 'email'], reasons: ['joint_account_or_same_owner', 'family_accountant_or_agency'], current: true, status: 'ACTIVE', blocked: false, blockedThen: false, gone: false, ...over });
const BLOCKED = { status: 'BLOCKED', blocked: true, blockedThen: true };
const inGroup = (over = {}) => ({ sellerId: 'SLR-2', step: 1, via: null, ...BLOCKED, gone: false, ...over });
const CLAIMS = { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true };
const DUPLICATE = { status: 'done', count: 1, weakCount: 0, more: false, sellers: [{ sellerId: 'SLR-7', kinds: ['email'], weak: false }] };
const honest = (links) => ({ status: 'ACTIVE', onboardingRiskAssessment: { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT }, honestAssessment: { ...(links ? honestDecisionV2({ checks: [], isCompany: true, links }) : honestDecision({ checks: [], isCompany: true })), at: AT, claims: CLAIMS, checks: [], duplicates: DUPLICATE } });
const READ = { groupPartial: false, notCompared: false, missing: false, at: AT };
const v1 = honestAssessmentView(honest()), v2 = honestAssessmentView(honest({ blocked: 'none', ...READ }));

let page; let server;
beforeEach(() => { stubStorage({}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => { await page?.unmount(); page = null; server?.restore(); vi.restoreAllMocks(); });
async function open(data) {
  await page?.unmount(); server?.restore();
  server = stubServer(() => data);
  page = await mount(React.createElement(MemoryRouter, { initialEntries: ['/risk-profiles'] }, React.createElement(HonestAssessment, { sellerId: 'SLR-1' })));
  return page.text();
}
const show = (over) => open({ ...v2, linked: linked(over) });
const heads = () => page.root.all(n => n.localName === 'h4').map(words);
const links = () => page.root.all(n => n.localName === 'a').map(a => [words(a), a.getAttribute('href')]);
const item = (id) => page.root.all(n => n.localName === 'li').map(words).find(t => t.startsWith(id));
const NO_ANSWER = { count: null, group: null, notCompared: { ...WHOLE, group: true, older: null } };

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
  const UNREADABLE = 'An assessment of links is stored for this seller, but it could not be read. That says nothing for or against the seller.';
  it.each([
    ['linked to a blocked seller', { state: 'linked_to_blocked', count: 1, sellers: [other(BLOCKED)] }, 'Linked to a blocked seller: they have a bank account, tax id, ID document or register number in common.'],
    ['e-mail and phone', { state: 'near_blocked', because: ['contact'] }, 'Noted only: a blocked seller has the same e-mail address and phone number, as families, accountants and agencies often do.'],
    ['a weaker link', { state: 'near_blocked', because: ['possible'] }, 'Noted only: a blocked seller has a few weaker details in common with this one.'],
    ['two steps', { state: 'near_blocked', because: ['two_steps'] }, 'Noted only: a seller linked with this one is in turn linked with a blocked seller.'],
    ['a crowd', { state: 'near_blocked', because: ['crowd'] }, 'Noted only: a detail that many sellers share is also used by a blocked seller.'],
    ['a note without a known reason', { state: 'near_blocked', because: ['new_code'] }, 'Noted only: a blocked seller is somewhere near this one.'],
    ['nothing found', {}, 'Nothing found: no other seller has enough details in common with this one.'],
    ['others, none blocked', { count: 1, sellers: [other()] }, 'No link to a blocked seller was found.'],
    ['could not be read', { state: 'unavailable', ...NO_ANSWER }, 'Whether other sellers are linked with this one could not be read. That does not mean that there are none.'],
    ['switched off', { state: 'off', offReason: 'hash_key_missing', ...NO_ANSWER }, 'The comparison with other sellers is switched off: no key for it is set up. That does not mean that there are none.'],
    ['a key that is no use', { state: 'off', offReason: 'hash_key_invalid', ...NO_ANSWER }, 'The comparison with other sellers is switched off: the key for it cannot be used. That does not mean that there are none.'],
    ['unreadable', { state: 'unreadable' }, UNREADABLE],
    ['a state from later', { state: 'new_code' }, UNREADABLE],
  ])('%s', async (_name, over, sentence) => {
    const t = await show(over);
    expect(heads()).toContain('Linked sellers');
    expect(t).toContain(sentence);
    expect(t).toContain(f.LINK_IS_NO_PROOF);
    expect(t).not.toMatch(/new.code|_/);
  });
  it('several reasons in one sentence', async () => {
    expect(await show({ state: 'near_blocked', because: ['contact', 'crowd'] })).toContain('Noted only: a blocked seller has the same e-mail address and phone number, as families, accountants and agencies often do; a detail that many sellers share is also used by a blocked seller.');
  });
  it('an answer without its parts does not break the page', async () => {
    for (const odd of [{ state: 'unreadable' }, 'text', {}]) expect(await open({ ...v2, linked: odd })).toContain(UNREADABLE);
  });
  it('the moment it holds for, whenever one is known', async () => {
    for (const over of [{}, { state: 'off', ...NO_ANSWER }, { state: 'unavailable', ...NO_ANSWER }]) expect(await show(over)).toContain('Assessed 2026-12-25 12:00:00 UTC; the result holds for that moment.');
    expect(await open({ ...v2, linked: { state: 'unreadable' } })).not.toContain('Assessed');
  });
});

describe('"nothing found" only when everything was read', () => {
  it.each([
    ['the circle', { group: true }, 'The wider circle could not be read completely.'],
    ['own details', { own: true }, 'This seller has more details than were read.'],
    ['one that is gone', { gone: 1 }, '1 seller with the same details is no longer stored, so nothing can be said about that one.'],
    ['some that are gone', { gone: 3 }, '3 sellers with the same details are no longer stored, so nothing can be said about them.'],
    ['kinds', { kinds: ['bankAccount', 'other', 'phone'] }, 'Stated by this seller but not compared, because it cannot be read: bank account, phone number and another detail.'],
    ['kinds not known', { kinds: null }, 'Which details of this seller could not be compared is not known.'],
    ['older sellers not known', { older: null }, 'Whether older sellers have still to be compared is not known.'],
  ])('%s', async (_name, over, sentence) => {
    const t = await show({ notCompared: { ...WHOLE, ...over } });
    expect(t).not.toContain('Nothing found');
    expect(t).toContain('No link was found in what could be compared.');
    expect(t).toContain(sentence);
  });
  it.each([[{ count: 12, more: false }, '12 older sellers have not been compared yet.'], [{ count: 1, more: false }, '1 older seller has not been compared yet.'], [{ count: 7, more: true }, 'At least 7 older sellers have not been compared yet.'],
    [{ count: 1, more: true }, 'At least 1 older seller has not been compared yet.'], [{ count: 0, more: true }, 'Some older sellers may not have been compared yet.'], [{ count: null, more: true }, 'Many older sellers have not been compared yet.']])('older sellers: %o', async (older, sentence) => {
    const notCompared = { ...WHOLE, older };
    expect(await show({ notCompared })).toContain(`No link found so far. ${sentence}`);
    expect(page.text()).not.toContain('Nothing found');
    expect(await show({ notCompared, count: 1, sellers: [other()] })).toContain(`No link to a blocked seller found so far. ${sentence}`);
    expect(await show({ notCompared: { ...notCompared, group: true } })).toMatch(/No link found so far\. .*The wider circle could not be read completely\./);
    const t = await show({ notCompared, state: 'linked_to_blocked', count: 1, sellers: [other(BLOCKED)] });
    expect(t.split(sentence)).toHaveLength(2); expect(t).not.toContain('so far');
  });
  it('with others found, none blocked', async () => {
    expect(await show({ count: 1, sellers: [other()], notCompared: { ...WHOLE, group: true } })).toContain('No link to a blocked seller was found in what could be compared.');
  });
  it('when the search failed or is off, the missing parts are not named as well', async () => {
    expect(await show({ state: 'off', ...NO_ANSWER })).not.toMatch(/wider circle|older sellers/);
  });
  it('own details read in part: what was found is shown, the answer is not known', async () => {
    const t = await show({ state: 'unavailable', count: 1, sellers: [other()], notCompared: { ...WHOLE, own: true } });
    expect(t).toContain('could not be read'); expect(t).toContain('more details than were read'); expect(item('SLR-2')).toBeDefined();
  });
  it('a crowd is something found', async () => {
    const t = await show({ crowds: [{ kind: 'taxId', limit: 10, blocked: false }] });
    expect(t).not.toContain('Nothing found'); expect(t).toContain('No link to a blocked seller was found.');
  });
});

describe('each linked seller', () => {
  it('link, strength, shared kinds, harmless reasons, status and whether it is still so', async () => {
    await show({ count: 2, sellers: [other(), other({ sellerId: 'S&3', strength: 'possible', kinds: ['address', 'ip'], reasons: ['shared_building', 'shared_provider_or_place'], current: false, status: 'UNDER_REVIEW' })] });
    expect(links()).toEqual([['SLR-2', '/risk-profiles?seller=SLR-2'], ['S&3', '/risk-profiles?seller=S%263']]);
    expect(item('SLR-2')).toBe('SLR-2 Strong link Same bank account and e-mail address. Can be harmless: a joint account or one owner with two shops; a family, or the same accountant or agency. Status now: Active. Both sellers still stated these details at the assessment.');
    expect(item('S&3')).toBe('S&3 Possible link Same address and internet connection. Can be harmless: a shared building; the same provider or a shared place. Status now: Under review. At least one of the two had changed some of these details before the assessment.');
  });
  it.each([
    ['blocked', BLOCKED, 'Status now: Blocked.'],
    ['blocked since', { ...BLOCKED, blockedThen: false }, 'Status now: Blocked. This has changed since the assessment.'],
    ['lifted', { status: 'ACTIVE', blocked: false, blockedThen: true }, 'Status now: Active. This has changed since the assessment, when the seller counted as blocked.'],
    ['blocked before', { status: 'ACTIVE', blocked: true, blockedThen: true }, 'Status now: Active, was blocked before.'],
    ['blocked in between', { status: 'ACTIVE', blocked: true, blockedThen: false }, 'Status now: Active, was blocked before. This has changed since the assessment.'],
    ['gone', { status: null, blocked: true, blockedThen: true, gone: true }, 'No longer stored. At the assessment the seller counted as blocked.'],
    ['gone, not blocked', { status: null, gone: true }, 'No longer stored. At the assessment the seller was not blocked.'],
    ['a status from later', { status: 'NEW_CODE' }, 'Status now: Unknown.'],
  ])('status: %s', async (_name, over, sentence) => {
    await show({ count: 1, sellers: [other(over)] });
    expect(item('SLR-2')).toContain(sentence);
  });
  it('blocked is said in a word beside the id, not only by colour', async () => {
    await show({ state: 'linked_to_blocked', count: 2, sellers: [other(BLOCKED), other({ sellerId: 'SLR-3' })] });
    expect(item('SLR-2')).toMatch(/^SLR-2 Strong link Blocked /); expect(item('SLR-3')).not.toMatch(/Blocked/);
  });
  it('when the status could not be read: the stored one with its date', async () => {
    const t = await show({ state: 'linked_to_blocked', live: false, count: 1, sellers: [other({ ...BLOCKED, status: null })] });
    expect(t).toContain('The status now could not be read. Shown is what was stored on 2026-12-25 12:00:00 UTC.');
    expect(item('SLR-2')).toContain('Status on 2026-12-25 12:00:00 UTC: blocked.');
    expect(item('SLR-2')).not.toContain('Status now');
  });
  it('unknown codes are never shown raw', async () => {
    const t = await show({ count: 1, sellers: [other({ kinds: ['taxId', 'faceprint', 'constructor'], reasons: ['new_reason', 'toString'], strength: 'sure_thing' })], crowds: [{ kind: 'faceprint', limit: 10, blocked: false }] });
    expect(item('SLR-2')).toMatch(/^SLR-2 Link Same tax id and another detail\. Status now/);
    expect(t).not.toMatch(/faceprint|constructor|new.reason|toString|sure/);
  });
  it('an id too long to show', async () => {
    await show({ count: 1, sellers: [other({ sellerId: null })] });
    expect(links()).toEqual([]); expect(item('A seller whose id is too long to show')).toBeDefined();
  });
  it('a shortened list has the true number', async () => {
    expect(await show({ count: 63, sellers: [other(), other({ sellerId: 'SLR-3' })] })).toContain('63 other sellers are linked with this one. The first 2 are listed, blocked ones first.');
    expect(await show({ count: 1, sellers: [other()] })).toContain('1 other seller is linked with this one.');
    expect(page.text()).not.toContain('are listed');
  });
});

describe('changed since the assessment', () => {
  it.each([
    ['none', 'linked_to_blocked', 'With the status that the sellers have now, this seller would be linked to a blocked seller.'],
    ['none', 'near_blocked', 'With the status that the sellers have now, a blocked seller would be noted near this one.'],
    ['linked_to_blocked', 'none', 'With the status that the sellers have now, no link to a blocked seller would be found.'],
  ])('%s -> %s', async (state, now, sentence) => { expect(await show({ state, now })).toContain(sentence); });
  it('"nothing found" is not left alone beside a seller blocked since', async () => {
    const t = await show({ now: 'linked_to_blocked', count: 1, sellers: [other({ ...BLOCKED, blockedThen: false })] });
    expect(t).toContain('No link to a blocked seller was found at the time.');
  });
});

describe('details that many share, and the group', () => {
  it('crowds by kind', async () => {
    await show({ crowds: [{ kind: 'taxId', limit: 10, blocked: true }, { kind: 'address', limit: 5, blocked: false }] });
    expect(item('Tax id')).toBe('Tax id shared by more than 10 sellers, a blocked one among them. So many prove no link.');
    expect(item('Address')).toBe('Address shared by more than 5 sellers. So many prove no link.');
  });
  it('the number of sellers, the steps and who is blocked', async () => {
    const t = await show({ state: 'linked_to_blocked', count: 1, sellers: [other(BLOCKED)], group: { count: 4, steps: 2, tooLarge: false, blockedCount: 2, more: false, blocked: [inGroup(), inGroup({ sellerId: 'SLR-9', step: 2, via: 'SLR-3' })] } });
    expect(heads()).toContain('Group over strong links');
    expect(t).toContain('4 other sellers, up to 2 steps away. 2 of them are blocked or were blocked before:');
    expect(links().map(([id]) => id)).toEqual(['SLR-2', 'SLR-2', 'SLR-9', 'SLR-3']);
    expect(item('SLR-9')).toBe('SLR-9: 2 steps away, over SLR-3');
  });
  it('one seller, none blocked, or a list that was cut', async () => {
    const group = (over) => ({ group: { count: 1, steps: 1, tooLarge: false, blockedCount: 0, more: false, blocked: [], ...over } });
    expect(await show(group({}))).toContain('1 other seller, 1 step away. Not blocked.');
    expect(await show(group({ count: 3 }))).toContain('3 other sellers, 1 step away. None of them is blocked.');
    expect(await show(group({ count: 80, steps: 3, more: true }))).toContain('80 other sellers, up to 3 steps away. None of those that were looked at is blocked.');
    expect(await show(group({ count: 80, steps: 3, more: true, blockedCount: 30, blocked: [inGroup()] }))).toContain('At least 30 of them are blocked or were blocked before; the first 1 is listed:');
    expect(await show({ ...group({ count: 3 }), live: false })).toContain('None of them was blocked at the assessment.');
  });
  it('too large to judge', async () => {
    const t = await show({ group: { count: 120, steps: 2, tooLarge: true, blockedCount: 0, more: true, blocked: [] }, notCompared: { ...WHOLE, group: true } });
    expect(t).toContain('The group is too large to judge: more than 200 sellers are connected.');
    expect(t).toContain(f.CIRCLE_PARTIAL); expect(t).not.toMatch(/None of/);
  });
  it('without a group no heading for one', async () => {
    await show(); expect(heads()).not.toContain('Group over strong links');
    await show({ group: null, notCompared: { ...WHOLE, group: true } }); expect(heads()).not.toContain('Group over strong links');
  });
});

describe('beside the section of S1', () => {
  const S1 = 'Other sellers with the same details';
  it('takes its place when links were assessed', async () => {
    await show({ count: 1, sellers: [other()] });
    expect(heads()).toContain('Linked sellers'); expect(heads()).not.toContain(S1);
    expect(page.text()).not.toContain('SLR-7');
  });
  it('without an answer about links, what S1 found stays as well', async () => {
    for (const over of [{ state: 'off', ...NO_ANSWER }, { state: 'unavailable', ...NO_ANSWER }, { state: 'unreadable' }]) {
      expect(await show(over)).toContain('SLR-7');
      expect(heads()).toEqual(expect.arrayContaining(['Linked sellers', S1]));
    }
  });
  it('a row from before keeps the section of S1 unchanged', async () => {
    const t = await open(v1);
    expect(heads()).toContain(S1); expect(heads()).not.toContain('Linked sellers');
    expect(t).toMatch(/1 other seller with the same .* SLR-7: same e-mail address This is no proof that the sellers belong together/);
  });
  it('not yet assessed: decided with links, but none are stored; or a seller without any assessment', async () => {
    expect(await open(v2)).toContain(f.NOT_ASSESSED); expect(heads()).toContain(S1);
    expect(await open({ ...v1, honest: null })).toContain(f.NOT_ASSESSED);
  });
  it('links are shown although the honest assessment is missing', async () => {
    expect(await open({ ...v1, honest: null, linked: linked({ count: 1, sellers: [other()] }) })).toContain('SLR-2');
  });
  it('simulated sellers are named so', async () => {
    expect(await show({ simulated: true })).toContain('These are simulated sellers. That says nothing about real ones.');
  });
});

describe('the honest decision v2 in words', () => {
  const said = (answer) => open(honestAssessmentView(honest(answer)));
  it('its reason', async () => {
    const t = await said({ ...READ, blocked: 'linked_to_blocked' });
    expect(t).toContain('Would go to a person');
    const [sentence] = describeDecision({ reasons: ['linked_to_blocked'], missing: [], contradicted: [], notes: [] });
    expect(sentence).toMatch(/blocked.*not proof/); expect(t).toContain(sentence);
  });
  it('its notes', async () => {
    for (const blocked of ['near_blocked', 'unavailable', 'off']) expect(await said({ ...READ, blocked })).toContain(`Noted, not decisive: ${LINK_NOTES[blocked]}.`);
    expect(await said({ ...READ, blocked: 'none', groupPartial: true })).toContain(`Noted, not decisive: ${LINK_NOTES.group_partial}.`);
  });
});
