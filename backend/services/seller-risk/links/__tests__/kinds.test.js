// seller plan S2 Task 1: which details are compared and when two spellings are the same value.
import { describe, it, expect, vi } from 'vitest';
import { KINDS, detailsOf } from '../kinds.js';
import { SIMULATED_SCAN } from '../../../business/seller-onboarding/simulated-scan.js';
import { verifyIdWorkflow } from '../../../business/seller-onboarding/id-verification.js';
import { COUNTRIES } from '../../simulator/catalog.js';
import { planSellers } from '../../simulator/plan.js';

const valuesOf = (seller, kind) => detailsOf(seller).filter(d => d.kind === kind).map(d => d.value);
const same = (kind, ...sellers) => {
  const all = sellers.map(s => valuesOf(s, kind));
  all.forEach((v, i) => expect([sellers[i], v.length]).toEqual([sellers[i], 1]));
  expect(new Set(all.map(v => v[0])).size).toBe(1);
};
const different = (kind, ...sellers) => {
  const all = sellers.map(s => valuesOf(s, kind));
  all.forEach((v, i) => expect([sellers[i], v.length]).toEqual([sellers[i], 1]));
  expect(new Set(all.map(v => v[0])).size).toBe(sellers.length);
};
const nothing = (kind, ...sellers) => sellers.forEach(s => expect([s, valuesOf(s, kind)]).toEqual([s, []]));
const as = (field, ...values) => values.map(v => ({ [field]: v }));

it('has the kinds of the design with their strength, and nothing about country, nationality or person name', () => {
  expect(KINDS).toEqual({ taxId: 'strong', bankAccount: 'strong', document: 'strong', register: 'strong', email: 'medium', phone: 'medium', address: 'weak', website: 'weak', ip: 'weak', businessName: 'weak' });
  expect(Object.isFrozen(KINDS)).toBe(true);
  expect(detailsOf({ country: 'US', nationality: 'US', accountHolderName: 'Ann Example', bankName: 'First Example Bank', kycVerified: true, businessCategory: 'Fashion' })).toEqual([]);
});

describe('numbers', () => {
  it('ignores case, spaces, signs, other digits and invisible characters', () => {
    same('taxId', ...as('taxId', '12-3459876', '123459876', ' 12 345 9876 ', '12.345.9876', '12–345–9876', '１２３４５９８７６', '١٢٣٤٥٩٨٧٦', '12345\u200b9876'));
    same('document', ...as('documentNumber', 'ab 948372', 'AB-948372', 'AB948372'));
    same('register', { country: 'UK', businessRegistrationNumber: 'sc 204981' }, { country: 'GB', registrationNumber: 'SC204981' }, { country: 'United Kingdom', registrationNumber: 'SC-204981' });
  });
  it('keeps what makes a number another one', () => {
    different('taxId', ...as('taxId', '123459876', '0123459876', 'TAX-123459876', '123459867', '1234598726'));
    different('document', ...as('documentNumber', 'O9483720', '09483720', 'А9483720', 'A9483720', 'TBC9483720', 'ı9483720', 'I9483720'));
    nothing('taxId', ...as('taxId', '1234598²76', '1234598½'));
  });
  it('a register number counts within its country only', () => {
    different('register', { country: 'UK', registrationNumber: '04981772' }, { country: 'NG', registrationNumber: '04981772' });
    nothing('register', { registrationNumber: '04981772' }, { country: 'DE', registrationNumber: 'HRB 49817' }, { country: 'Germany', registrationNumber: 'HRB 49817 B' });
    different('register', { country: 'DE', registrationNumber: 'HRB 49817 Hamburg' }, { country: 'DE', registrationNumber: 'HRB 49817 Leipzig' });
  });
  it('takes both names of the register field', () => {
    expect(valuesOf({ country: 'US', businessRegistrationNumber: 'N/A', registrationNumber: '5049817' }, 'register')).toHaveLength(1);
    expect(valuesOf({ country: 'US', businessRegistrationNumber: '5049817', registrationNumber: '504-9817' }, 'register')).toHaveLength(1);
    expect(valuesOf({ country: 'US', businessRegistrationNumber: '5049817', registrationNumber: '5049818' }, 'register')).toHaveLength(2);
  });
  it('placeholders, masks, test values, prose, wrong lengths and other types give none', () => {
    const bad = ['', '   ', '-', 'N/A', 'none', 'unknown', 'TBD', 'not provided', '1234****', '****1234', 'XXXXX9482', 'xxx-xx-9482', '•••••9482', '…39482771', '.....39482771', '----39482771', '____39482771', '000000', '0000000000',
      '111111111', '123456789', '1234567890', '987654321', '0123456789', '123123123', 'TAX-123456', 'DOC123456', 'REG-123456', 'A12345678', 'P-00000000', 'TEST-948372', 'sample 948372', 'see attachment 948372', 'applied for 2026-12', 'pending 948372', 'ending in 9482', 'last4 9482771',
      '9482', '9', '9'.repeat(5) + '1'.repeat(80), '\ud8009483720', '94837\u000020', '$U-0a1b2c3d', 'x $U-0a1b2c3d', 94837201, 948372n, true, null, undefined, [], ['94837201'], {}, { value: '94837201' }, Symbol('x'), () => '94837201', NaN];
    for (const field of ['taxId', 'documentNumber', 'registrationNumber']) for (const v of bad) expect([field, detailsOf({ country: 'US', [field]: v })]).toEqual([field, []]);
    for (const v of bad) nothing('bankAccount', { routingNumber: '021000021', accountNumber: v }, { routingNumber: v, accountNumber: '4837201955' });
    nothing('taxId', ...as('taxId', 'XAXX010101000', 'TAX-001', '948372'));   // the last is short and has no country
  });
});

describe('bank account', () => {
  const bank = (routingNumber, accountNumber) => ({ routingNumber, accountNumber });
  it('is code and number together', () => {
    same('bankAccount', bank('99-48-12', '4837 2019'), bank('994812', '48372019'));
    different('bankAccount', bank('994812', '48372019'), bank('994813', '48372019'), bank('994812', '48372018'), bank('9948124', '8372019'), bank('994812', '048372019'));
    nothing('bankAccount', bank(undefined, '48372019'), bank('994812', undefined), bank('', '48372019'), bank('994812', ' '), bank('Chase Bank', '48372019'), bank('BARCLAYS', '48372019'), bank('994812', '4837'));
  });
  it('a real code of repeated pairs is no test value', () => { expect(valuesOf(bank('20-20-20', '48372019'), 'bankAccount')).toHaveLength(1); });
  it('a valid IBAN holds both, whatever stands in the field for the code', () => {
    const iban = 'NL91ABNA0417164300';
    same('bankAccount', bank('', iban), bank('ABNANL2A', 'nl91 abna 0417 1643 00'), bank('994812', iban));
    nothing('bankAccount', bank('', 'NL92ABNA0417164300'), bank('', 'DE89370400440532013000'), bank('', 'NL91ABNA******4300'));
  });
});

describe('e-mail and phone', () => {
  it('e-mail: case, +tag, and the dots of Gmail', () => {
    same('email', ...as('email', 'ann.lee@shop.example', ' Ann.Lee@SHOP.example ', 'ann.lee+news@shop.example', 'ann.lee+a+b@shop.example.'));
    same('email', ...as('email', 'ann.lee@gmail.com', 'annlee@googlemail.com', 'a.n.nlee+x@gmail.com'));
    same('email', ...as('email', 'ann@bücher.example', 'ann@xn--bcher-kva.example'));
    different('email', ...as('email', 'ann.lee@shop.example', 'annlee@shop.example', 'ann-lee@shop.example', 'ann.lee@shop2.example', 'ann.lee@mail.shop.example', 'ännlee@shop.example'));
    nothing('email', ...as('email', '', 'ann', '@shop.example', 'ann@', 'ann@shop', '+tag@shop.example', 'a@b@shop.example', 'an**@shop.example', 'a…@shop.example', 'Ann <ann@shop.example>', 'ann@shop.example, bob@shop.example',
      'seller@example.com', 'test@test.com', 'none@none.com', 'n/a', 'noemail@shop.example', '$U-0a1b2c3d', 'x@$U-0a1b2c3d.example', `${'a'.repeat(250)}@shop.example`, 5, {}));
  });
  it('phone: with and without the country code', () => {
    const uk = (phone, country = 'UK') => ({ phone, country });
    same('phone', uk('+44-20-7946-0123'), uk('020 7946 0123'), uk('(020) 7946/0123'), uk('0044 20 7946 0123', 'DE'), uk('+44 (0)20 7946 0123', 'FR'), uk('+44 020 79460123'), uk('442079460123'), uk('2079460123'), uk('+44 20 7946 0123', undefined));
    same('phone', { phone: '(212) 555-0123', country: 'US' }, { phone: '+1-212-555-0123' }, { phone: '1 212 555 0123', country: 'CA' }, { phone: '011 1 212 555 0123', country: 'US' });
    same('phone', { phone: '030 23125 123', country: 'DE' }, { phone: '+49-30-23125-123' }, { phone: '493023125123', country: 'DE' });
    same('phone', { phone: '55 91834 5678', country: 'BR' }, { phone: '+55 55 91834-5678' });
  });
  it('phone: the same digits in two countries are two numbers, and an unclear one is none', () => {
    different('phone', { phone: '020 7946 0123', country: 'UK' }, { phone: '020 7946 0123', country: 'JP' }, { phone: '+1 207 946 0123' }, { phone: '+44 20 7946 0124' });
    nothing('phone', { phone: '020 7946 0123' }, { phone: '2079460123' }, { phone: '23125123', country: 'DE' }, { phone: '020 7946 0123', country: 'Atlantis' },
      ...as('phone', '+1-555-123-4567', '+1 555 555 5555', '+10000000000', '+0 20 7946 0123', '+44 20 **** 0123', '+44 20 7946 0123 ext 5', '+44 20 7946 0123 / +44 20 7946 0124', '+1-800-FLOWERS', '+4420', `+${'4'.repeat(9)}820794601`, 442079460123, null));
  });
});

describe('weak details', () => {
  const at = (address, country = 'US') => ({ address, country });
  const parts = { street: '700 Commerce St', city: 'Austin', state: 'TX', zip: '73301', country: 'US' };
  it('address: as text or in parts', () => {
    same('address', at('700 Commerce St, Austin, TX 73301'), at('700 commerce street  Austin TX 73301.'), at('700 Commerce St., Austin, TX, 73301, USA'), at(parts), at(parts, undefined), at({ ...parts, line2: '' }));
    same('address', at('12 - 14 Pepperwick Way, Leeds', 'UK'), at('12–14 PEPPERWICK WAY, LEEDS, UK', 'GB'));
  });
  it('address: numbers that are written together or apart are not the same', () => {
    different('address', ...['12/3 Tinsel Street, Perth', '1/23 Tinsel Street, Perth', '12 3 Tinsel Street, Perth', '123 Tinsel Street, Perth', '12-3 Tinsel Street, Perth', '12.3 Tinsel Street, Perth', '12. 33 Tinsel Street, Perth', '12.33 Tinsel Street, Perth', '12½ Tinsel Street, Perth', '121/2 Tinsel Street, Perth', '12A Tinsel Street, Perth', '12 Tinsel Road, Perth'].map(a => at(a, 'AU')));
    different('address', at('5 High St, Perth', 'UK'), at('5 High St, Perth', 'AU'), at('5 High St, Perth', undefined));
    different('address', at(parts), at({ ...parts, line2: 'Unit 4' }), at({ ...parts, zip: '73302' }));
  });
  it('address: unusable ones give none', () => {
    nothing('address', at(''), at('n/a'), at('Austin'), at('12 Main'), at('123 Main St, City, State, ZIP'), at('123 Main St, City, State'), at('123 Main Street, New York, NY 10001'), at('7** Commerce St, Austin'), at('$U-0a1b2c3d'), at('700 '.repeat(100)),
      at({ ...parts, zip: 73301 }), at({ ...parts, floor: '3' }), at({ street: '700 Commerce Street' }), at({ city: 'Austin', zip: '73301' }), at({ ...parts, street: '$U-0a1b2c3d' }), at([parts]), at(7));
  });
  it('website: the host', () => {
    same('website', ...as('website', 'https://shop-one.example', 'HTTP://www.Shop-One.example/about?x=1', 'shop-one.example', 'shop-one.example:8080/'));
    different('website', ...as('website', 'shop-one.example', 'shopone.example', 'uk.shop-one.example', 'shop-one.test2'));
    nothing('website', ...as('website', '', 'none', 'coming soon', 'https://example.com', 'www.example.com', 'https://gmail.com', 'https://www.facebook.com/shopone', 'https://etsy.com/shop/one', 'http://203.0.113.7', 'localhost', 'ftp://shop-one.example', 'mailto:a@shop-one.example', 'https://***.example', 'https://', '$U-0a1b2c3d', {}));
  });
  it('does not take the mail domain for a website', () => nothing('website', { email: 'ann@shop-one.example' }));
  it('internet address: public ones only', () => {
    same('ip', ...as('ipAddress', '198.18.4.9', ' 198.18.4.9 ', '::ffff:198.18.4.9'));
    same('ip', ...as('ipAddress', '2A00:1450:4001:0000:0000:0000:0000:0001', '2a00:1450:4001::1'));
    different('ip', ...as('ipAddress', '198.18.4.9', '198.18.49.1', '2a00:1450:4001::1', '2a00:1450:4001::2'));
    nothing('ip', ...as('ipAddress', '192.168.1.1', '10.0.0.50', '172.20.1.1', '127.0.0.1', '100.64.1.1', '169.254.1.1', '0.0.0.0', '255.255.255.255', '8.8.8.8', '203.0.113.7', '::1', '::', 'fe80::1', 'fd00::1', '2001:db8::1', '::ffff:10.0.0.1', '198.18.4', '198.18.4.300', '198.18.4.***', '198.18.4.9, 198.18.4.8', 'fe80::1%eth0', 3323069449, null));
  });
  it('business name: signs and the short form of the company, not the kind of company', () => {
    same('businessName', ...as('businessName', 'Amber Crate Ltd', 'AMBER  CRATE LTD.', 'Amber-Crate Limited', '"Amber Crate", Ltd'));
    same('businessName', ...as('businessName', "O'Dell & Sons", 'ODell and Sons', 'O’Dell & Sons'));
    different('businessName', ...as('businessName', 'Amber Crate', 'Amber Crate Ltd', 'Amber Crate Inc', 'Ambercrate', 'Amber Crate 1.5', 'Amber Crate 15', 'Amber Cráte', 'C++ Tutors', 'C# Tutors', 'C Tutors', 'Straße 7', 'Strasse 7'));
    nothing('businessName', ...as('businessName', '', 'N/A', 'Unknown', 'Test', 'Acme Corporation', 'My Company', 'ab', '---', 'Am*** Crate', '$U-0a1b2c3d', '0000', 'A'.repeat(201), 77, ['Amber Crate']));
  });
});

describe('an ID scan in the request', () => {
  const typed = { country: 'US', documentNumber: 'DL7KQ2M9XA', address: '700 Commerce St, Austin, TX 73301', taxId: '948372019' };
  const extractedData = { ...typed };
  it('switches nothing off and adds nothing', () => {
    const plain = detailsOf(typed);
    expect(plain.map(d => d.kind)).toEqual(['taxId', 'document', 'address']);
    for (const scan of [{ extractedData }, { extractedData: { documentNumber: 'X94837201' } }, { isValid: true }, null, 'x', []]) {
      for (const from of [{ idVerification: scan }, { _idVerification: scan }, { extractedData }, { kycVerified: true, _preQualified: true, idVerification: scan }]) {
        expect(detailsOf({ ...typed, ...from })).toEqual(plain);
        expect(detailsOf(from)).toEqual([]);
      }
    }
  });
  it('the address that the simulated scan reads from every card is none, in any spelling and country', () => {
    const { address } = SIMULATED_SCAN;
    nothing('address', { address }, { address, country: 'US' }, { address, country: 'DE' }, { address: `${address.toUpperCase()}, USA`, country: 'US' }, { address: address.replace('Street', 'St.') },
      { address: { street: '123 Main St', city: 'New York', state: 'NY', zip: '10001', country: 'US' } });
    expect(valuesOf({ address: address.replace('123', '125'), country: 'US' }, 'address')).toHaveLength(1);
  });
  it('the simulated scan uses that constant', async () => {
    vi.useFakeTimers();
    try {
      const run = verifyIdWorkflow('selfie', 'card');
      await vi.runAllTimersAsync();
      expect((await run).assessment.extractedData.address).toBe(SIMULATED_SCAN.address);
    } finally { vi.useRealTimers(); }
  });
});

describe('short document and tax numbers', () => {
  const fill = (format) => { let n = 0; return format.replace(/[#@]/g, c => (c === '@' ? 'KRWHV'[n++ % 5] : '4837201956'[n++ % 10])); };
  it('all document formats of the twelve countries: under 8 characters within the country, from 8 without it', () => {
    const short = [];
    for (const { code, documents } of COUNTRIES) for (const [type, format] of Object.entries(documents)) {
      const documentNumber = fill(format);
      const length = documentNumber.replace(/[^A-Z0-9]/g, '').length;
      const other = code === 'US' ? 'FR' : 'US';
      if (length < 8) {
        short.push(`${code} ${type}`);
        different('document', { country: code, documentNumber }, { country: other, documentNumber });
        nothing('document', { documentNumber }, { country: 'Atlantis', documentNumber });
      } else same('document', { country: code, documentNumber }, { country: other, documentNumber }, { documentNumber });
    }
    expect(COUNTRIES).toHaveLength(12);
    expect(short).toEqual(['CA NATIONAL_ID']);
  });
  it('the limit is 8 characters without separators, for both kinds', () => {
    for (const [kind, field] of [['taxId', 'taxId'], ['document', 'documentNumber']]) {
      same(kind, { country: 'UK', [field]: '483-72-01' }, { country: 'GB', [field]: '4837201' });
      different(kind, { country: 'UK', [field]: '483-72-01' }, { country: 'AU', [field]: '483-72-01' });
      nothing(kind, { [field]: '483-72-01' }, { country: 'UK', [field]: '48372' });
      same(kind, { country: 'UK', [field]: '483-72-019' }, { country: 'AU', [field]: '48372019' }, { [field]: '48372019' });
    }
    for (const { code } of COUNTRIES) same('taxId', { country: code, taxId: 'TAX-00-4837201' }, { taxId: 'TAX-00-4837201' });
  });
});

it('covers the formats of all twelve countries of the simulator and merges none of its values', () => {
  const FIELDS = { taxId: ['taxId'], document: ['documentNumber'], bankAccount: ['routingNumber', 'accountNumber'], register: ['businessRegistrationNumber'], phone: ['phone'], address: ['address'], ip: ['ipAddress'], email: ['email'], website: ['website'], businessName: ['businessName'] };
  const { sellers } = planSellers({ seed: 41, count: 400 });
  expect(new Set(sellers.map(s => s.sellerData.country)).size).toBe(12);
  for (const [kind, fields] of Object.entries(FIELDS)) {
    const raw = new Map();
    const stated = sellers.map(s => s.sellerData).filter(s => fields.every(f => s[f] !== ''));
    let missing = 0;
    for (const s of stated) {
      const [value] = valuesOf(s, kind);
      if (value === undefined) { missing++; continue; }
      raw.set(value, (raw.get(value) ?? new Set()).add(fields.map(f => s[f]).join('|')));
    }
    expect([kind, missing]).toEqual([kind, 0]);
    expect([kind, [...raw.values()].filter(v => v.size > 1)]).toEqual([kind, []]);
  }
});
