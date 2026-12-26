// seller plan S1 Task 3: the honest assessment of one agent run. The sanctions list is invented (the cache file is stubbed); the tools
// and the adapter are the real ones, the database is a stub.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { assessSeller, duplicateFinder, runOf } from '../assess.js';
import { unknownResult } from '../checks/result.js';
import { honestAssessmentView } from '../view.js';
import { screenWatchlistFree, verifyBankAccountFree, verifyIdentityDeterministic } from '../../../agents/tools/free-apis.js';
import { initOFACScreening } from '../../../agents/tools/ofac-screening.js';

vi.mock('fs', async (original) => {
  const fs = await original();
  const isCache = (f) => String(f).endsWith('ofac-sdn-cache.json');
  const entries = Array.from({ length: 12000 }, (_, i) => ({ name: `QX${i.toString(36).toUpperCase().padStart(4, 'Z')} VKJ`, sdnType: 'Entity', programs: [] }));
  entries.push({ name: 'ZORAN MALDOVIC', sdnType: 'Individual', programs: ['X'] });
  const text = JSON.stringify({ downloadedAt: new Date(Date.now() - 3600000).toISOString(), entryCount: entries.length, entries });
  return { ...fs, existsSync: (f) => isCache(f) || fs.existsSync(f), readFileSync: (f, ...a) => (isCache(f) ? text : fs.readFileSync(f, ...a)), writeFileSync: () => {}, mkdirSync: () => {} };
});
beforeAll(async () => { vi.spyOn(console, 'log').mockImplementation(() => {}); await initOFACScreening(); });

const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const AT = '2026-12-25T11:59:00.000Z';
const SELLER = Object.freeze({ sellerId: 'SLR-1', businessName: 'Bluebird Trading Ltd', accountHolderName: 'Ann Example', email: 'ann@example.com', phone: '+15550100', taxId: '987654321', country: 'GB', registrationNumber: '00102498',
  address: '1 High Street', documentNumber: 'A12345678', routingNumber: '021000021', accountNumber: '12345678', ipAddress: '203.0.113.7' });
const screenPerson = (name) => screenWatchlistFree({ name });
const none = async () => [];
const NOT_RUN = ['identity', 'bank'].map(c => unknownResult(c, 'not_run'));
/** Every case of this file also with outside checks that were not run: byte for byte the same (seller verification Task 3). */
const assess = async (over = {}) => {
  const input = { sellerData: SELLER, evidence: [], screenPerson, findDuplicates: none, now: () => NOW, ...over };
  // the screening has a clock of its own, so the second run hears the same answer
  let said;
  const a = await assessSeller({ ...input, screenPerson: (name) => (said = input.screenPerson(name)) });
  const b = await assessSeller({ ...input, screenPerson: () => said, verified: NOT_RUN, hashKey: 'ab'.repeat(32) });
  expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  return a;
};
const ev = (source, result) => ({ source, data: result?.data, success: result?.success !== false, ...(result?.provenance ? { provenance: result.provenance } : {}) });
const screened = async (over = {}) => ev('screen_watchlist', await screenWatchlistFree({ businessName: SELLER.businessName, country: 'GB', ...over }));
const of = (a, check) => a.checks.filter(c => c.check === check).map(c => `${c.outcome}/${c.reason}`);
const register = (over = {}, data = {}) => ({ source: 'verify_business', success: true, data: { isRegistered: true, source: 'opencorporates', verifiedAt: AT, ...data }, provenance: { asAnswered: { companyNumber: '00102498', jurisdiction: 'gb', status: 'Active', inactive: false, ...over } } });

describe('assessSeller', () => {
  it('has the fields of the brief, frozen all the way down, and no name or number', async () => {
    const evidence = [ev('verify_identity', await verifyIdentityDeterministic(SELLER)), ev('verify_bank_account', await verifyBankAccountFree({ ...SELLER, country: 'US' })), await screened(), register()];
    const a = await assess({ evidence, findDuplicates: async () => [{ seller_id: 'SLR-2', email: SELLER.email, phone: SELLER.phone, taxId: SELLER.taxId, businessName: null }] });
    expect(Object.keys(a)).toEqual(['version', 'at', 'action', 'reasons', 'missing', 'contradicted', 'notes', 'simulated', 'claims', 'checks', 'duplicates']);
    const frozen = (v) => v === null || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(frozen));
    expect(frozen(a)).toBe(true);
    expect(a).toMatchObject({ version: 'seller-honest-v1', at: '2026-12-25T12:00:00.000Z', action: 'REVIEW', simulated: false });
    expect(JSON.stringify(a)).not.toMatch(/bluebird|ann|high street|00102498|12345678|987654321|021000021|15550100|203\.0|example/i);
    expect(JSON.parse(JSON.stringify(a))).toEqual(a);
    expect([of(a, 'identity'), of(a, 'bank'), of(a, 'business'), of(a, 'sanctions')]).toEqual([['unknown/format_only'], ['unknown/format_only'], ['confirmed/registered'], ['confirmed/not_listed']]);
  });

  it('without evidence every check is not run, except the screening of the person', async () => {
    for (const evidence of [[], undefined, null, 'x', [null, {}, { source: 'check_duplicates', data: {} }]]) {
      const a = await assess({ evidence });
      for (const c of ['identity', 'business', 'address', 'fraud_lists', 'bank', 'credit', 'email', 'ip']) expect(of(a, c)).toEqual(['unknown/not_run']);
      // the company itself was not screened by the agent
      expect(of(a, 'sanctions')).toEqual(['confirmed/not_listed', 'unknown/not_run']);
      expect(a.missing).toContainEqual({ check: 'sanctions', reason: 'not_run' });
    }
  });

  it('a denied, withheld or failed tool call is unknown', async () => {
    // observe() keeps no error text of a failed call: data undefined, success false; an unknown tool has success true and no data
    for (const e of [{ success: false, data: undefined }, { success: false, data: { verified: true, source: 'opencorporates' } }, { success: true, data: undefined }]) {
      expect(of(await assess({ evidence: [{ source: 'verify_business', ...e }] }), 'business')).toEqual(['unknown/unavailable']);
    }
  });

  it('a second round repeats a tool: the worse result counts, equal ones are listed once', async () => {
    const failed = { source: 'verify_business', success: false };
    for (const evidence of [[register(), failed], [failed, register()]]) {
      const a = await assess({ evidence });
      expect(of(a, 'business').sort()).toEqual(['confirmed/registered', 'unknown/unavailable']);
      expect(a.missing).toContainEqual({ check: 'business', reason: 'unavailable' });
    }
    expect(of(await assess({ evidence: [register(), register({}, { verifiedAt: '2026-12-25T11:59:30.000Z' })] }), 'business')).toEqual(['confirmed/registered']);
  });

  it('takes no result about somebody else: the model picks the parameters of a call', async () => {
    const mail = (email) => ({ source: 'verify_email', success: true, data: { email, source: 'emailrep', verifiedAt: AT }, provenance: { asAnswered: { deliverable: true, disposable: false, suspicious: false, reputation: 'high' } } });
    expect(of(await assess({ evidence: [mail('Ann@Example.com ')] }), 'email')).toEqual(['confirmed/deliverable']);
    expect(of(await assess({ evidence: [mail('other@example.com')] }), 'email')).toEqual(['unknown/not_run']);
    expect(of(await assess({ evidence: [mail('ann@example.com')], sellerData: { ...SELLER, email: undefined } }), 'email')).toEqual(['unknown/not_run']);
    const place = (address) => ({ source: 'verify_address', success: true, data: { address, source: 'nominatim', verifiedAt: AT }, provenance: { asAnswered: { country: 'gb', road: 'x', houseNumber: '1', type: 'house' } } });
    expect(of(await assess({ evidence: [place('1 High Street')] }), 'address')).toEqual(['confirmed/address_exists']);
    for (const other of ['2 Low Street', { road: 'x' }]) expect(of(await assess({ evidence: [place(other)] }), 'address')).toEqual(['unknown/not_run']);
    const network = (ipAddress) => ({ source: 'check_ip_reputation', success: true, data: { ipAddress, source: 'ip-api', checkedAt: AT }, provenance: { asAnswered: { proxy: false, hosting: false } } });
    expect(of(await assess({ evidence: [network(SELLER.ipAddress)] }), 'ip')).toEqual(['confirmed/no_anonymous_network']);
    expect(of(await assess({ evidence: [network('198.51.100.9')] }), 'ip')).toEqual(['unknown/not_run']);
    const id = ev('verify_identity', await verifyIdentityDeterministic({ documentNumber: 'X1', documentType: 'PASSPORT', country: 'US' }));
    expect(of(await assess({ evidence: [id] }), 'identity')).toEqual(['unknown/not_run']);
    const other = await screened({ name: 'Zoran Maldovic' });
    expect(of(await assess({ evidence: [other] }), 'sanctions')).toEqual(['confirmed/not_listed', 'unknown/not_run']);
  });
});

describe('the register number', () => {
  const { registrationNumber: _own, ...FORM } = SELLER;
  const business = async (over, entry) => of(await assess({ sellerData: { ...FORM, ...over }, evidence: [register(entry)] }), 'business');
  it('counts under the name that the onboarding forms use, and under the one of the tools', async () => {
    expect(await business({ businessRegistrationNumber: '00102498' })).toEqual(['confirmed/registered']);
    expect(await business({ businessRegistrationNumber: '001 024-98', registrationNumber: '' })).toEqual(['confirmed/registered']);
    expect(await business({ businessRegistrationNumber: ' ', registrationNumber: '00102498' })).toEqual(['confirmed/registered']);
    expect(await business({ businessRegistrationNumber: 102498, registrationNumber: undefined }, { companyNumber: '102498' })).toEqual(['confirmed/registered']);
  });
  it('another one confirms nothing, and none is missing information', async () => {
    expect(await business({ businessRegistrationNumber: '999' })).toEqual(['unknown/unavailable']);
    // two different ones: the one of the form
    expect(await business({ businessRegistrationNumber: '999', registrationNumber: '00102498' })).toEqual(['unknown/unavailable']);
    expect(await business({})).toEqual(['unknown/not_provided']);
  });
});

describe('"not provided" is said of the seller, never of a call that left something out', () => {
  const only = async (source, tool, sellerData = SELLER) => assess({ sellerData, evidence: [ev(source, await tool)] });
  const bank = (params, over) => only('verify_bank_account', verifyBankAccountFree({ country: 'US', accountHolderName: SELLER.accountHolderName, ...params }), { ...SELLER, ...over });
  const { routingNumber, accountNumber } = SELLER;
  it('bank: numbers that the seller stated and the call lacks', async () => {
    for (const params of [{}, { routingNumber }, { accountNumber }, { routingNumber: '', accountNumber: '' }]) {
      const a = await bank(params);
      expect(of(a, 'bank')).toEqual(['unknown/not_run']);
      expect(a.missing).toContainEqual({ check: 'bank', reason: 'not_run' });
      // a check that was not made with the seller's data names no source and no time
      expect(a.checks.find(c => c.check === 'bank')).toMatchObject({ source: null, checkedAt: null });
      expect(JSON.stringify(a)).not.toMatch(/021000021|12345678|1234/);
    }
  });
  it('bank: a number that the seller did not state is not provided, whatever the call lacks', async () => {
    for (const over of [{ routingNumber: undefined }, { accountNumber: '' }, { routingNumber: ' - ' }, { routingNumber: null, accountNumber: null }]) expect(of(await bank({}, over), 'bank')).toEqual(['unknown/not_provided']);
    expect(of(await bank({ routingNumber }, { accountNumber: undefined }), 'bank')).toEqual(['unknown/not_provided']);
  });
  it('bank: the shortened account number of the answer is not a missing one', async () => {
    const answer = await verifyBankAccountFree({ routingNumber, accountNumber, country: 'US' });
    expect(answer.data.accountNumber).toBe('1234****');
    expect(of(await only('verify_bank_account', answer), 'bank')).toEqual(['unknown/format_only']);
    expect(of(await only('verify_bank_account', verifyBankAccountFree({ routingNumber: '021000022', accountNumber, country: 'US' }), { ...SELLER, routingNumber: '021000022' }), 'bank')).toEqual(['contradicted/malformed']);
  });
  it('identity: the document number', async () => {
    const call = verifyIdentityDeterministic({ documentType: 'PASSPORT', country: 'US' });
    expect(of(await only('verify_identity', call), 'identity')).toEqual(['unknown/not_run']);
    expect(of(await only('verify_identity', call, { ...SELLER, documentNumber: '' }), 'identity')).toEqual(['unknown/not_provided']);
  });
  it('an error that something is required', async () => {
    const FIELD = { verify_email: ['email', 'email'], check_ip_reputation: ['ip', 'ipAddress'], check_fraud_databases: ['fraud_lists', 'email'], verify_address: ['address', 'address'], verify_identity: ['identity', 'documentNumber'], verify_business: ['business', 'registrationNumber'] };
    for (const [source, [check, field]] of Object.entries(FIELD)) {
      const evidence = [{ source, success: false, error: 'It is required' }];
      expect([check, of(await assess({ evidence }), check)]).toEqual([check, ['unknown/not_run']]);
      expect([check, of(await assess({ evidence, sellerData: { ...SELLER, [field]: undefined } }), check)]).toEqual([check, ['unknown/not_provided']]);
    }
  });
  it('business and address: the country and the number are read from the seller', async () => {
    for (const over of [{ country: '' }, { registrationNumber: undefined }]) expect(of(await assess({ evidence: [register()], sellerData: { ...SELLER, ...over } }), 'business')).toEqual(['unknown/not_provided']);
    const place = { source: 'verify_address', success: true, data: { address: SELLER.address, source: 'nominatim', verifiedAt: AT }, provenance: { asAnswered: { country: 'gb', road: 'x', houseNumber: '1', type: 'house' } } };
    expect(of(await assess({ evidence: [place], sellerData: { ...SELLER, country: undefined } }), 'address')).toEqual(['unknown/not_provided']);
  });
  it('sanctions: a call without the names leaves the business not run, and the person is screened here', async () => {
    const call = [await screened({ businessName: undefined })];
    expect(of(await assess({ evidence: call }), 'sanctions')).toEqual(['confirmed/not_listed', 'unknown/not_run']);
    expect(of(await assess({ evidence: call, sellerData: { ...SELLER, businessName: '' } }), 'sanctions')).toEqual(['confirmed/not_listed', 'unknown/not_provided']);
    expect(of(await assess({ evidence: call, sellerData: { ...SELLER, accountHolderName: undefined } }), 'sanctions')).toEqual(['unknown/not_provided', 'unknown/not_run']);
  });
  it('an answer that does not say whom it is about confirms nothing, and keeps what speaks against', async () => {
    const mail = (disposable) => [{ source: 'verify_email', success: true, data: { source: 'emailrep', verifiedAt: AT }, provenance: { asAnswered: { deliverable: true, disposable, suspicious: false, reputation: 'high' } } }];
    expect(of(await assess({ evidence: mail(false) }), 'email')).toEqual(['unknown/not_run']);
    expect(of(await assess({ evidence: mail(false), sellerData: { ...SELLER, email: undefined } }), 'email')).toEqual(['unknown/not_provided']);
    expect(of(await assess({ evidence: mail(true) }), 'email')).toEqual(['contradicted/disposable']);
  });
  it('a repeated call without the data does not disappear behind a good one', async () => {
    const bad = { source: 'verify_email', success: false, error: 'Email is required' };
    const good = { source: 'verify_email', success: true, data: { email: SELLER.email, source: 'emailrep', verifiedAt: AT }, provenance: { asAnswered: { deliverable: true, disposable: false, suspicious: false, reputation: 'high' } } };
    expect(of(await assess({ evidence: [good, bad] }), 'email')).toEqual(['confirmed/deliverable', 'unknown/not_run']);
  });
});

describe('a run that failed', () => {
  const failed = (evidence, over = {}) => assess({ ...runOf({ error: 'llm down', actions: [{}], result: { success: false, error: 'llm down', ...(evidence && { evidence }) } }), ...over });
  it('checks without evidence are unavailable, never "not run"', async () => {
    const a = await failed();
    for (const c of ['identity', 'business', 'address', 'fraud_lists', 'bank', 'credit', 'email', 'ip']) expect(of(a, c)).toEqual(['unknown/unavailable']);
    // the person was screened here; the business by nobody
    expect(of(a, 'sanctions')).toEqual(['confirmed/not_listed', 'unknown/unavailable']);
    expect(a).toMatchObject({ version: 'seller-honest-v1', action: 'REVIEW', reasons: ['required_check_missing'] });
    expect(JSON.stringify(a)).not.toMatch(/not_run|llm/);
    expect(honestAssessmentView({ honestAssessment: JSON.parse(JSON.stringify(a)) }).honest).toMatchObject({ action: 'REVIEW', missing: a.missing });
  });
  it('evidence that there is still counts', async () => {
    const a = await failed([register()]);
    expect([of(a, 'business'), of(a, 'bank')]).toEqual([['confirmed/registered'], ['unknown/unavailable']]);
  });
  it('is told by an error, by success false, or by no evidence at all', () => {
    const evidence = [];
    expect(runOf({ result: { success: true, evidence } })).toEqual({ evidence, runFailed: false });
    expect(runOf({ result: { evidence } }).runFailed).toBe(false);
    for (const r of [undefined, null, {}, { result: null }, { result: { success: true } }, { error: 'x', result: { evidence } }, { result: { error: 'x', evidence } }, { result: { success: false, evidence } }]) expect(runOf(r).runFailed).toBe(true);
  });
});

describe('sanctions of the person and the company', () => {
  it('a name of more than 200 characters is not screened, and unknown', async () => {
    const asked = vi.fn(screenPerson);
    const holder = (n) => ({ ...SELLER, accountHolderName: 'Ann '.repeat(n / 4) });
    for (const sellerData of [holder(204), holder(50000), { ...SELLER, name: 'x'.repeat(201) }]) {
      const a = await assess({ screenPerson: asked, evidence: [await screened()], sellerData });
      expect(of(a, 'sanctions')).toEqual(['unknown/not_supported']);
      expect(a).toMatchObject({ action: 'REVIEW', missing: expect.arrayContaining([{ check: 'sanctions', reason: 'not_supported' }]) });
    }
    expect(asked).not.toHaveBeenCalled();
    await assess({ screenPerson: asked, sellerData: holder(200) });
    expect(asked).toHaveBeenCalledTimes(1);
  });
  it('screens the person, by name or else by account holder', async () => {
    const asked = vi.fn(screenPerson);
    await assess({ screenPerson: asked });
    await assess({ screenPerson: asked, sellerData: { ...SELLER, name: 'Bea Example' } });
    expect(asked.mock.calls).toEqual([['Ann Example'], ['Bea Example']]);
    const hit = await assess({ evidence: [await screened()], sellerData: { ...SELLER, accountHolderName: 'Zoran Maldovic' } });
    expect(hit).toMatchObject({ action: 'REVIEW', reasons: expect.arrayContaining(['sanctions_contradicted']) });
    const missing = await assess({ evidence: [await screened()], sellerData: { ...SELLER, accountHolderName: ' ' }, screenPerson: asked });
    expect(of(missing, 'sanctions')).toEqual(['unknown/not_provided']);
    expect(asked).toHaveBeenCalledTimes(2);
  });
  it('a company under a listed name is found by the screening of the agent', async () => {
    const seller = { ...SELLER, businessName: 'Zoran Maldovic' };
    const a = await assess({ sellerData: seller, evidence: [await screened({ businessName: 'Zoran Maldovic' })] });
    expect(of(a, 'sanctions')).toContain('contradicted/list_match');
  });
  it('the name of the business in place of a person counts for a sole trader only', async () => {
    const own = { ...SELLER, businessName: 'Ann Example' };
    const evidence = [await screened({ businessName: 'Ann Example' })];
    expect(of(await assess({ sellerData: own, evidence }), 'sanctions')).toEqual(['unknown/not_provided']);
    for (const businessType of ['Sole Proprietor', 'SOLE_TRADER', 'individual', 'sole proprietorship']) {
      const a = await assess({ sellerData: { ...own, businessType }, evidence });
      expect(of(a, 'sanctions')).toEqual(['confirmed/not_listed']);
      expect(a.claims.isCompany).toBe(false);
      expect(a.missing.map(m => m.check)).toEqual(['identity', 'bank']);
    }
    // a run that named the person too
    const named = [await screened({ businessName: 'Ann Example', name: 'Ann Example' })];
    expect(of(await assess({ sellerData: { ...own, businessType: 'individual' }, evidence: named }), 'sanctions')).toEqual(['confirmed/not_listed']);
    expect(of(await assess({ sellerData: own, evidence: named }), 'sanctions')).toEqual(['unknown/not_provided']);
  });
  it('anything else or nothing is a company', async () => {
    for (const businessType of [undefined, null, '', 'LLC', 'individuals united', 7, {}]) expect((await assess({ sellerData: { ...SELLER, businessType } })).claims.isCompany).toBe(true);
  });
});

describe('claims', () => {
  it('are listed and confirm nothing', async () => {
    const sellerData = { ...SELLER, kycVerified: true, bankVerified: 'yes', _preQualified: true, idVerification: { isValid: true, extractedData: { firstName: 'John' } } };
    const evidence = ['verify_identity', 'verify_business', 'verify_bank_account'].map(source => ({ source, success: true, data: { verified: true, isRegistered: true, ownershipMatch: true, source: 'pre-qualified', verifiedAt: AT } }));
    const a = await assess({ sellerData, evidence });
    expect(a.claims).toEqual({ kycVerified: true, bankVerified: true, preQualified: true, idVerification: true, isCompany: true });
    for (const c of ['identity', 'business', 'bank']) expect(of(a, c)).toEqual(['unknown/claim_only']);
    expect((await assess()).claims).toEqual({ kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true });
  });
});

describe('duplicates', () => {
  const row = (seller_id, over) => ({ seller_id, email: null, phone: null, taxId: null, businessName: null, ...over });
  it('names other sellers and the kinds, never the values, and decides nothing', async () => {
    const rows = [row('SLR-1', { email: SELLER.email }), row('SLR-2', { email: SELLER.email, phone: SELLER.phone }), row('SLR-3', { businessName: SELLER.businessName }), row('SLR-4', { email: 'other@example.com' }), row('SLR-5', { taxId: SELLER.taxId, businessName: SELLER.businessName })];
    const before = await assess();
    const a = await assess({ findDuplicates: async () => rows });
    expect(a.duplicates).toEqual({ status: 'done', count: 3, weakCount: 1, more: false, sellers: [{ sellerId: 'SLR-2', kinds: ['email', 'phone'], weak: false }, { sellerId: 'SLR-3', kinds: ['businessName'], weak: true }, { sellerId: 'SLR-5', kinds: ['taxId', 'businessName'], weak: false }] });
    for (const k of ['action', 'reasons', 'missing', 'contradicted', 'notes']) expect(a[k]).toEqual(before[k]);
  });
  it('empty values are no match', async () => {
    const sellerData = { sellerId: 'SLR-1', email: '', phone: ' ', taxId: null };
    const ask = vi.fn(async () => [row('SLR-2', { email: '', phone: ' ', taxId: null })]);
    expect((await assess({ sellerData, findDuplicates: ask })).duplicates.count).toBe(0);
  });
  it('the finder asks for equal values of other sellers only, with parameters, and not for whole rows', async () => {
    const raw = vi.fn(async () => []);
    const find = duplicateFinder({ raw }, { isPostgres: () => true });
    await find({ sellerId: 'SLR-1', email: "a'b@example.com", phone: '', taxId: undefined, businessName: 'B' });
    const [sql, params] = raw.mock.calls[0];
    expect(sql).toMatch(/data->>'email' = \? OR data->>'businessName' = \?/);
    expect(sql).toMatch(/seller_id <> \?/);
    expect(sql).not.toMatch(/\*|SELECT data,|a'b/);
    expect(params.slice(0, 3)).toEqual(['SLR-1', "a'b@example.com", 'B']);
    expect(await find({ sellerId: 'SLR-1', email: ' ' })).toEqual([]);
    expect(raw).toHaveBeenCalledTimes(1);
  });
  it('an answer that is not that of the query is unavailable, never "none"', async () => {
    const good = row('SLR-2', { email: SELLER.email });
    const NONE = { status: 'unavailable', count: 0, weakCount: 0, more: false, sellers: [] };
    const ask = (answer, isPostgres = () => true) => assess({ findDuplicates: duplicateFinder({ raw: async () => answer }, { isPostgres }) }).then(a => a.duplicates);
    expect(await ask([good])).toMatchObject({ status: 'done', count: 1 });
    expect(await ask([])).toMatchObject({ status: 'done', count: 0 });
    const { businessName: _b, ...lacking } = good;
    // whole rows of the fallback, a missing column, the seller itself, a row that matches nothing, no list
    for (const rows of [[{ data: SELLER }], [good, { data: SELLER }], [lacking], [good, row('SLR-1', { email: SELLER.email })], [good, row('SLR-3', { email: 'x@example.com' })], [null], [row('', { email: SELLER.email })], null, {}]) expect(await ask(rows)).toEqual(NONE);
    await expect(duplicateFinder({ raw: async () => [lacking] }, { isPostgres: () => true })(SELLER)).rejects.toThrow('not_the_query');
    // another backend answers a failed statement with an empty list; without a set-up database it is not Postgres either
    expect(await ask([], () => false)).toEqual(NONE);
    expect((await assess({ findDuplicates: duplicateFinder({ raw: async () => [] }) })).duplicates).toEqual(NONE);
    for (const rows of [[{ data: SELLER }], [lacking]]) expect((await assess({ findDuplicates: async () => rows })).duplicates).toEqual(NONE);
  });
  it('keeps the list short', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => row(`SLR-X${i}`, { email: SELLER.email }));
    const { duplicates } = await assess({ findDuplicates: async () => rows });
    expect(duplicates).toMatchObject({ count: 100, more: true });
    expect(duplicates.sellers).toHaveLength(20);
  });
});

describe('failing dependencies', () => {
  it('are unknown, whether they throw, reject, hang or answer nonsense', async () => {
    const bad = [() => { throw new Error('secret Ann'); }, async () => { throw new Error('secret Ann'); }, () => new Promise(() => {}), async () => null, async () => 7, undefined];
    for (const fn of bad) {
      const a = await assess({ evidence: [await screened()], screenPerson: fn, findDuplicates: fn, limitMs: 20 });
      expect(of(a, 'sanctions')).toEqual(['unknown/unavailable']);
      expect(a.duplicates).toEqual({ status: 'unavailable', count: 0, weakCount: 0, more: false, sellers: [] });
      expect(JSON.stringify(a)).not.toMatch(/secret/);
    }
  });
});

it('a placeholder in the field for the person is nobody, for the agent and here, and the row stays readable', async () => {
  for (const accountHolderName of ['N/A', 'unknown', 'x']) {
    const sellerData = { ...SELLER, accountHolderName };
    const a = await assess({ sellerData, evidence: [await screened({ name: accountHolderName })] });
    expect(of(a, 'sanctions')).toEqual(['unknown/not_provided']);
    expect(a.missing).toContainEqual({ check: 'sanctions', reason: 'not_provided' });
    const view = honestAssessmentView(JSON.parse(JSON.stringify({ honestAssessment: a, onboardingRiskAssessment: { decision: 'REVIEW', evaluatedAt: a.at } })));
    expect(view.honest?.action).toBe('REVIEW');
  }
  expect(of(await assess({ sellerData: { ...SELLER, accountHolderName: 'Li Wu' }, evidence: [await screened({ name: 'Li Wu' })] }), 'sanctions')).toEqual(['confirmed/not_listed']);
});
