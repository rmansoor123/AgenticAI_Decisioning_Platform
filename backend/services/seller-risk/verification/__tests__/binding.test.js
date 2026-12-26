// seller verification Task 2: what a check was about, as keyed fingerprints.
import { describe, it, expect } from 'vitest';
import { bindingOf, isSameBinding, isSameKey, personOf } from '../binding.js';

const key = 'ab'.repeat(32);
const SELLER = Object.freeze({ sellerId: 'SLR-1', name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', routingNumber: '110000000', accountNumber: '1111222233', country: 'US' });
const same = (check, change) => isSameBinding(bindingOf(SELLER, check, key), bindingOf({ ...SELLER, ...change }, check, key));

describe('bindingOf', () => {
  it('holds keyed values only', () => {
    expect(Object.keys(bindingOf(SELLER, 'identity', key))).toEqual(['person', 'business', 'document', 'key']);
    expect(Object.keys(bindingOf(SELLER, 'bank', key))).toEqual(['person', 'business', 'account', 'key']);
    for (const check of ['identity', 'bank']) for (const v of Object.values(bindingOf(SELLER, check, key))) expect(v).toMatch(/^sl[kv]_[a-p]{32}$/);
    expect(bindingOf(SELLER, 'bank', 'cd'.repeat(32)).person).not.toBe(bindingOf(SELLER, 'bank', key).person);
    for (const bad of [null, undefined, 'x']) expect(bindingOf(SELLER, 'bank', bad)).toBeNull();
  });
  it('the same details in another spelling are the same', () => {
    expect(same('identity', { name: ' ann  INVENTED ', documentNumber: 'p-948 37201' })).toBe(true);
    expect(same('bank', { accountNumber: 'Acct 1111-222233', routingNumber: 110000000 })).toBe(true);
  });
  it('each other detail is another one', () => {
    for (const change of [{ name: 'Berta Fictional' }, { name: undefined }, { businessName: 'Other Ltd' }, { documentNumber: 'P94837202' }, { documentNumber: undefined }]) expect(same('identity', change)).toBe(false);
    for (const change of [{ name: 'Berta Fictional' }, { businessName: 'Other Ltd' }, { accountNumber: '1111222234' }, { accountNumber: '****2233' }, { routingNumber: '220000000' }]) expect(same('bank', change)).toBe(false);
  });
  it('a check is not about the details of the other one', () => {
    expect(same('identity', { accountNumber: '1111222234' })).toBe(true);
    expect(same('bank', { documentNumber: 'P94837202' })).toBe(true);
  });
  it('a document number that the fingerprints cannot read is still told apart', () => {
    const [a, b] = ['****1111', '****2222'].map(documentNumber => bindingOf({ ...SELLER, documentNumber }, 'identity', key));
    expect(a.document).toMatch(/^slv_/);
    expect(isSameBinding(a, b)).toBe(false);
  });
  it('nothing equals a binding that is missing or broken', () => {
    const b = bindingOf(SELLER, 'bank', key);
    for (const other of [null, undefined, {}, [], 'x', { ...b, more: 1 }]) { expect(isSameBinding(b, other)).toBe(false); expect(isSameBinding(other, b)).toBe(false); }
    expect(isSameBinding(null, null)).toBe(false);
    expect(isSameBinding({}, {})).toBe(false);
  });
  it('tells another key from other details', () => {
    const b = bindingOf(SELLER, 'identity', key);
    expect(isSameKey(b, key)).toBe(true);
    expect(isSameKey(b, 'cd'.repeat(32))).toBe(false);
    expect(isSameKey(bindingOf({ ...SELLER, name: 'Berta Fictional' }, 'identity', key), key)).toBe(true);
    expect(isSameKey({}, key)).toBe(false);
  });
  it('the person is the name, or else the account holder', () => {
    expect([personOf(SELLER), personOf({ name: ' ', accountHolderName: 'Berta Fictional' }), personOf({})]).toEqual(['Ann Invented', 'Berta Fictional', null]);
  });
});
