// seller plan S2 Task 1: which details are compared and when two spellings are the same value.
import { describe, it, expect, vi } from 'vitest';
import { KINDS, detailsOf, unreadableKinds } from '../kinds.js';
import { SIMULATED_SCAN } from '../../../business/seller-onboarding/simulated-scan.js';
import { verifyIdWorkflow } from '../../../business/seller-onboarding/id-verification.js';
import { COUNTRIES } from '../../simulator/catalog.js';
import { planSellers } from '../../simulator/plan.js';

const valuesOf = (seller, kind) => detailsOf(seller).filter(d => d.kind === kind).map(d => d.value);
/** All have the same values, one or more. */
const same = (kind, ...sellers) => {
  const all = sellers.map(s => valuesOf(s, kind).sort());
  all.forEach((v, i) => expect([sellers[i], v]).toEqual([sellers[i], all[0]]));
  expect(all[0].length).toBeGreaterThan(0);
};
/** No two share a value. */
const different = (kind, ...sellers) => {
  const all = sellers.map(s => valuesOf(s, kind));
  all.forEach((v, i) => expect([sellers[i], v.length > 0]).toEqual([sellers[i], true]));
  expect(new Set(all.flat()).size).toBe(all.flat().length);
};
const meet = (kind, a, b) => valuesOf(a, kind).some(v => valuesOf(b, kind).includes(v));
/** Stated, not comparable, and said so. */
const unreadable = (kind, ...sellers) => sellers.forEach(s => expect([s, valuesOf(s, kind), unreadableKinds(s)]).toEqual([s, [], [kind]]));
/** Nothing stated that could be compared. */
const silent = (kind, ...sellers) => sellers.forEach(s => expect([s, valuesOf(s, kind), unreadableKinds(s)]).toEqual([s, [], []]));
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
    different('taxId', ...as('taxId', '123459876', '0123459876', 'ZZ-123459876', '123459867', '1234598726'));
    different('document', ...as('documentNumber', 'O9483720', '09483720', 'A9483720', 'TBC9483720', 'ı9483720', 'I9483720'));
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
  const PLACEHOLDERS = ['', '   ', '-', '---', '\u200b', 'N/A', 'none', 'unknown', 'TBD', 'not provided', 'pending', 'applied for', '000000', '0000000000', '111111111', '123456789', '1234567890', '987654321', '0123456789', '123123123', 'TAX-123456', 'REG-123456', 'A12345678', 'P-00000000',
    'test', 'sample 123456', '$U-0a1b2c3d', ' $U-0a1b2c3d ', 0, null, undefined, [], {}];
  const UNREADABLE = ['1234****', '****1234', '*****', 'XXXXX9482', 'xxx-xx-9482', '•••••9482', '…39482771', '.....39482771', '----39482771', '____39482771', '94---8372019', 'see attachment 948372', '94-8372019 abc def', '94-8372019 none', 'TEST-948372', 'ending in 9482', 'last4 9482771', '9482', '9', 'yes',
    `99999${'1'.repeat(80)}`, '\ud8009483720', '948372019 $U-0a1b2c3d', '1234598²76', '1234598½', 'А9483720', 'Ρ9483720', -94837201, 9483720.5, 2 ** 53, NaN, Infinity, 948372n, true, false, ['94837201'], { value: '94837201' }, Symbol('x'), () => '94837201'];
  const NUMBER_FIELDS = [['taxId', 'taxId'], ['document', 'documentNumber'], ['register', 'registrationNumber'], ['register', 'businessRegistrationNumber']];
  it('placeholders, test values and quarantine references are nothing, and are not reported', () => {
    for (const [kind, field] of NUMBER_FIELDS) silent(kind, ...PLACEHOLDERS.map(v => ({ country: 'US', [field]: v })));
    silent('bankAccount', ...PLACEHOLDERS.flatMap(v => [{ country: 'US', routingNumber: v, accountNumber: v }, { country: 'US', accountNumber: v }, { country: 'US', routingNumber: v }]));
    silent('taxId', ...as('taxId', 'XAXX010101000', 'EIN', 'Tax ID:'));
  });
  it('what is stated and cannot be read is reported by its kind', () => {
    for (const [kind, field] of NUMBER_FIELDS) unreadable(kind, ...UNREADABLE.map(v => ({ country: 'US', [field]: v })));
    unreadable('bankAccount', ...UNREADABLE.flatMap(v => [{ country: 'US', routingNumber: '021000021', accountNumber: v }, { country: 'US', routingNumber: v, accountNumber: '4837201955' }]));
    unreadable('taxId', ...as('taxId', 'TAX-001', '948372', 'ABCDEF123'));   // the second is short and has no country, the third has three digits
    expect(unreadableKinds({ country: 'US', taxId: '94-83*****', documentNumber: 'P94837201', email: 'ann', address: 'Austin', website: 'https://', ipAddress: '1.2.3', businessName: 'ab', phone: '5' })).toEqual(['taxId', 'email', 'phone', 'address', 'website', 'ip', 'businessName']);
    expect(unreadableKinds({ country: 'US', registrationNumber: '5049817', businessRegistrationNumber: '50****' })).toEqual(['register']);
    for (const s of [undefined, null, 'x', 5, [], {}]) expect(unreadableKinds(s)).toEqual([]);
  });

  it('a JSON number is its digits', () => {
    for (const [kind, field] of NUMBER_FIELDS) same(kind, { country: 'US', [field]: 948372019 }, { country: 'US', [field]: '948372019' });
    same('phone', { phone: 442079460123, country: 'UK' }, { phone: '+44 20 7946 0123' }, { phone: 2079460123, country: 'UK' });
    same('bankAccount', { country: 'US', routingNumber: 121000248, accountNumber: 4837201955 }, { country: 'US', routingNumber: '121000248', accountNumber: '4837201955' });
    for (const field of ['email', 'website', 'ipAddress', 'businessName', 'address']) expect(unreadableKinds({ [field]: 948372019 })).toHaveLength(1);
  });
  it('no sign, invisible character, label or script hides a number', () => {
    const plain = '948372019';
    const invisible = ['\u00ad', '\u034f', '\u061c', '\u180e', '\u200b', '\u200c', '\u200d', '\u200e', '\u202a', '\u202c', '\u202e', '\u2060', '\u2064', '\u2066', '\u3164', '\ufe0f', '\ufeff', '\ufff9', '\u{e0020}'];
    const signs = [...'+|;~"!%&=<>[]{}^`$€·§°.,:/\\_#()\'’«»–—―', '\u0000', '\u001b', '\u0301', '\u00a0', '\u3000'];
    const labels = ['EIN 94-8372019', 'EIN: 94-8372019', '94-8372019 (EIN)', 'EIN948372019', 'Tax ID 948372019', 'TAX-948372019', 'tax id no. 948372019', 'TIN#948372019', 'VAT number: 948 372 019', 'Employer Identity Number 948372019'.replace('Identity ', '')];
    const scripts = ['๙๔๘๓๗๒๐๑๙', '𝟗𝟒𝟖𝟑𝟕𝟐𝟎𝟏𝟗', '𝟿𝟺𝟾𝟹𝟽𝟸𝟶𝟷𝟿', '۹۴۸۳۷۲۰۱۹', '९४८३७२०१९', '９４８３７２０１９', '᠙᠔᠘᠓᠗᠒᠐᠑᠙'];
    same('taxId', ...as('taxId', plain, ...[...invisible, ...signs].flatMap(c => [`94${c}8372019`, `94837201${c}9`]), ...labels, ...scripts, ...invisible.flatMap(c => [`${c}${plain}`, `${plain}${c}`])));
    same('document', ...as('documentNumber', 'P94837201', 'Passport P94837201', 'PASSPORT NO: P94837201', 'P94837201<', 'Ｐ94837201', '𝐏94837201', 'p\u200d94837201'));
    same('document', ...as('documentNumber', '94837201', "Driver's License 94837201".replace("'", ''), 'driving licence number 94837201', 'PASSPORT94837201'));
    same('register', ...['REG-2019-48213', 'Registration No. 2019 48213', '2019-48213', 'Company number 201948213'].map(registrationNumber => ({ country: 'US', registrationNumber })));
    same('email', ...as('email', 'ann.lee@shop.example', 'ann.lee@shop.example\u200d', '\u202aann.lee\u202c@shop.example'));
    same('phone', ...as('phone', '+1 212 555 0123', 'Tel: +1 (212) 555-0123', '+1~212|555;0123', '(+1) 212.555.0123', '\u202d+12125550123\u202c'));
  });
  it('a label is no part of a number only where it stands apart or before digits alone', () => {
    different('document', ...as('documentNumber', 'NO948372', 'ID948372', 'DL948372', 'SC948372', 'XY948372'));
    different('document', { country: 'MX', documentNumber: 'DOC948372' }, { country: 'MX', documentNumber: '948372' });
    different('taxId', ...as('taxId', 'TAXB948372', 'TAXC948372'));
  });
  it('German tax numbers: other parts are another number, without the slashes it is both', () => {
    const [a, b, c] = ['133/815/08159', '133/8150/8159', '13381508159'].map(taxId => ({ taxId }));
    different('taxId', a, b);
    expect([meet('taxId', a, c), meet('taxId', b, c), meet('taxId', a, { country: 'FR', taxId: 13381508159 }), meet('taxId', a, { taxId: '1338/1508/159' })]).toEqual([true, true, true, true]);
    same('taxId', a, { taxId: 'Steuernummer: 133 / 815 / 08159' });
    same('taxId', { taxId: '21/815/08150' }, { taxId: '2181508150' });
    different('taxId', c, { taxId: '13381508158' }, { taxId: '1338150815' });
  });
});

describe('country', () => {
  const at = (country) => ({ country, registrationNumber: 'SC204981' });
  it('has one code for its usual names', () => {
    same('register', ...['UK', 'GB', 'gbr', 'U.K.', 'England', 'Scotland', 'Great Britain', 'United Kingdom', 'The United Kingdom', ' uk\u200b'].map(at));
    same('register', ...['US', 'USA', 'U.S.A.', 'U.S.', 'United States', 'the United States of America'].map(at));
    for (const names of [['DE', 'DEU', 'Germany', 'Deutschland'], ['CA', 'CAN', 'Canada'], ['FR', 'FRA', 'France'], ['AU', 'AUS', 'Australia'], ['IN', 'IND', 'India'], ['NG', 'NGA', 'Nigeria'], ['BR', 'BRA', 'Brazil', 'Brasil'], ['MX', 'MEX', 'Mexico', 'México'], ['JP', 'JPN', 'Japan'], ['ZA', 'ZAF', 'South Africa']]) same('register', ...names.map(at));
  });
  it('unknown, it makes a register or short number unreadable', () => {
    const none = ['Atlantis', 'ZZ', 'XX', '', null, undefined, 5, 'x'.repeat(100)];
    unreadable('register', ...none.map(at));
    unreadable('document', ...none.map(country => ({ country, documentNumber: '483-720' })));
    different('register', at('NL'), at('ES'), at('UK'), at('NO'), at('NA'));
  });
  it('a German HRB number needs its court, before or after', () => {
    const de = (registrationNumber) => ({ country: 'DE', registrationNumber });
    same('register', de('HRB 49817 Hamburg'), de('Amtsgericht Hamburg, HRB 49817'), de('Hamburg HRB-49817'));
    unreadable('register', de('HRB 49817'), de('HRB 49817 B'));
  });
});

describe('bank account', () => {
  const bank = (routingNumber, accountNumber) => ({ routingNumber, accountNumber });
  const us = (routingNumber, accountNumber = '4837201955', country = 'US') => ({ routingNumber, accountNumber, country });
  it('is code and number together', () => {
    same('bankAccount', bank('99-48-12', '4837 2019'), bank('994812', '48372019'), bank('Sort code 99-48-12', 'A/C 48372019'), bank('994812', 'Account no. 48372019'));
    different('bankAccount', bank('994812', '48372019'), bank('994813', '48372019'), bank('994812', '48372018'), bank('9948124', '8372019'), bank('994812', '048372019'));
    unreadable('bankAccount', bank(undefined, '48372019'), bank('', '48372019'), bank('Chase Bank', '48372019'), bank('BARCLAYS', '48372019'), bank('BARCGB22', '48372019'), bank('994812', '4837'), bank('994812', '48372'), bank('341', '48372019'), bank('994812US', '48372019'), bank('', '021000021 4837201955'), bank('021000021', '021000021 4837201955'));
  });
  it('a US code is known by its check digit, whatever country is stated', () => {
    same('bankAccount', us('021000021'), us('ABA 021000021'), us('021000021', '4837201955', 'NG'), us('0210-0002-1', 4837201955, undefined), us(21000021), us('21000021'));
    expect(valuesOf(us(21000022), 'bankAccount').some(v => v.startsWith('US'))).toBe(false);
  });
  it('another code counts within the stated country, or within each one that has codes of this length', () => {
    const at = (country, routingNumber = '994812') => us(routingNumber, '48372019', country);
    different('bankAccount', at('UK'), at('AU'), at('NG'), at('MX'), at('ZA'));
    for (const c of ['UK', 'AU', 'NG', 'MX', 'ZA']) for (const other of [null, 'DE', 'Atlantis', 'US', 'IN', 'ES']) expect([c, other, meet('bankAccount', at(c), at(other))]).toEqual([c, other, true]);
    expect(valuesOf(at('ES', '99481'), 'bankAccount')).toHaveLength(1);   // no code of the twelve has this length
    unreadable('bankAccount', at('ES', '341'), at('US', '99481'));
    different('bankAccount', at('DE', '99481234'), at('CA', '99481234'), at('DE', '99481235'));
  });
  it('a zero that a JSON number lost comes back only where it is certain', () => {
    const at = (country, routingNumber) => us(routingNumber, '48372019', country);
    same('bankAccount', at('UK', 70116), at('UK', '07-01-16'));
    same('bankAccount', at('JP', 1009), at('JP', '0001009'));
    expect(valuesOf(at('CA', 99481234), 'bankAccount').sort()).toEqual([...valuesOf(at('CA', '099481234'), 'bankAccount'), ...valuesOf(at('CA', '99481234'), 'bankAccount')].sort());
    expect(meet('bankAccount', at('UK', '70116'), at('UK', '070116'))).toBe(false);
  });
  it('Indian codes may have a branch that looks like a test value', () => {
    const at = (code, country) => us(code, '30048372019', country);
    same('bankAccount', at('SBIN0001234', 'IN'), at('sbin 0001234', 'UK'), at('IFSC: SBIN0001234'));
    different('bankAccount', at('SBIN0001234'), at('HDFC0000001'), at('HDFC0000053'), at('ICIC0000006'));
    unreadable('bankAccount', at('SBIN0000000'), at('SBIN1001234'));
  });
  it('a CLABE holds code and number', () => {
    same('bankAccount', bank('', '032180000118359719'), bank('032180', '0321 8000 0118 3597 19'), us('', 'CLABE 032180000118359719', 'UK'), us('032180', '00011835971', 'MX'));
    unreadable('bankAccount', bank('', '032180000118359718'));
  });
  it('a real code of repeated pairs is no test value', () => { expect(valuesOf(us('20-20-20', '48372019', 'UK'), 'bankAccount')).toHaveLength(1); });
  it('a valid IBAN holds both, whatever stands in the field for the code', () => {
    const iban = 'NL91ABNA0417164300';
    same('bankAccount', bank('', iban), bank('ABNANL2A', 'nl91 abna 0417 1643 00'), bank('994812', iban), us('021000021', iban, 'BR'), bank('$U-0a1b2c3d', `IBAN: ${iban}`), bank('', `IBAN${iban}`));
    unreadable('bankAccount', bank('', 'NL92ABNA0417164300'), bank('', 'NL91ABNA******4300'));
    silent('bankAccount', bank('', 'DE89370400440532013000'));
  });
});

describe('details of several parts', () => {
  const MISSING = { 'not there': undefined, null: null, empty: '', blank: '  ', zero: 0, zeros: '0000000000', 'a reference': '$U-0a1b2c3d', none: 'none', 'N/A': 'N/A', 'a test value': '123456789', 'an empty object': {} };
  const ADDRESS = { street: '700 Commerce St', city: 'Austin', zip: '73301' };
  const DETAILS = {
    bankAccount: { real: { routingNumber: '021000021', accountNumber: '4837201955' }, wrap: v => ({ country: 'US', ...v }) },
    address: { real: ADDRESS, wrap: address => ({ country: 'US', address }) },
  };
  const isMissing = (kind, name) => kind !== 'address' || name !== 'a test value';   // an address has no test numbers
  for (const [kind, { real, wrap }] of Object.entries(DETAILS)) {
    it(`${kind}: one real part is enough to be stated, whatever is missing beside it`, () => {
      expect(unreadableKinds(wrap(real))).toEqual([]);
      expect(valuesOf(wrap(real), kind)).toHaveLength(1);
      for (const stated of Object.keys(real)) for (const [name, missing] of Object.entries(MISSING)) {
        if (!isMissing(kind, name)) continue;
        const only = Object.fromEntries(Object.keys(real).map(part => [part, part === stated ? real[part] : missing]));
        expect([stated, name, valuesOf(wrap(only), kind), unreadableKinds(wrap(only))]).toEqual([stated, name, [], [kind]]);
      }
    });
    it(`${kind}: with no real part it is not stated`, () => {
      for (const [a, one] of Object.entries(MISSING)) for (const [b, two] of Object.entries(MISSING)) {
        if (!isMissing(kind, a) || !isMissing(kind, b)) continue;
        const parts = Object.keys(real);
        const s = wrap(Object.fromEntries(parts.map((p, i) => [p, i % 2 ? one : two])));
        expect([a, b, valuesOf(s, kind), unreadableKinds(s)]).toEqual([a, b, [], []]);
      }
    });
    it(`${kind}: a part that is stated and cannot be read makes it unreadable, alone or beside others`, () => {
      for (const part of Object.keys(real)) for (const odd of ['48****', true, ['x'], '$U-0a1b2c3d 48372']) {
        unreadable(kind, wrap({ ...real, [part]: odd }), wrap({ [part]: odd }));
      }
    });
  }
  it('address: a part that may be missing is no part when it is a placeholder, and unclear when it is a reference', () => {
    const at = (more) => ({ country: 'US', address: { ...ADDRESS, ...more } });
    same('address', at({}), at({ line2: 'N/A' }), at({ line2: 'none', state: '' }), at({ floor: null }), at({ floor: 'n/a' }));
    unreadable('address', at({ line2: '$U-0a1b2c3d' }), at({ floor: '$U-0a1b2c3d' }), at({ floor: '3' }));
  });
  it('the country is no part of a detail: alone it states nothing', () => {
    for (const field of ['registrationNumber', 'documentNumber', 'taxId', 'phone']) for (const missing of Object.values(MISSING)) if (field !== 'phone' || missing !== '123456789') expect([field, missing, unreadableKinds({ country: 'US', [field]: missing })]).toEqual([field, missing, []]);
    expect(unreadableKinds({ country: 'US', address: { country: 'US' } })).toEqual([]);
  });
});

it('a label written together with the number goes only when the whole is no number itself', () => {
  different('taxId', ...as('taxId', 'PAN850101123', 'TAX850101123', '850101123', 'PAN8501011A3'));
  same('taxId', ...as('taxId', 'PAN-948372019', 'PAN948372019', '948372019', '948372019EIN'));
  same('taxId', ...as('taxId', 'TAX 850101123', '850101123', 'EIN: 85-0101123'));
  const at = (routingNumber) => ({ routingNumber, accountNumber: '30048372019' });
  different('bankAccount', at('BANK0123987'), at('SORT0123987'));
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
  it('phone: the exit codes of the countries, and local numbers', () => {
    same('phone', { phone: '0011 44 20 7946 0123', country: 'AU' }, { phone: '010 44 20 7946 0123', country: 'JP' }, { phone: '011 44 20 7946 0123', country: 'CA' }, { phone: '+44 20 7946 0123' });
    unreadable('phone', { phone: '8031934567', country: 'NG' }, { phone: '3023125123', country: 'DE' }, { phone: '+44 20 **** 0123' }, { phone: '020 7946 0123' }, { phone: '+44 20 7946 0123 ext 5' });
    silent('phone', { phone: '+1-555-123-4567' }, { phone: 'n/a' }, { phone: '0000000000' });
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
    same('address', at('700 Commerce St, Austin, TX 73301'), at('700 commerce street  Austin TX 73301.'), at('700 Commerce St., Austin, TX, 73301, USA'), at(parts), at(parts, undefined), at({ ...parts, line2: '' }), at({ ...parts, zip: 73301 }), at('700 Commerce St, Austin, TX 73301, U.S.A.'));
    same('address', at('12 - 14 Pepperwick Way, Leeds', 'UK'), at('12–14 PEPPERWICK WAY, LEEDS, UK', 'GB'));
  });
  it('address: numbers that are written together or apart are not the same', () => {
    different('address', ...['12/3 Tinsel Street, Perth', '1/23 Tinsel Street, Perth', '12 3 Tinsel Street, Perth', '123 Tinsel Street, Perth', '12-3 Tinsel Street, Perth', '12.3 Tinsel Street, Perth', '12. 33 Tinsel Street, Perth', '12.33 Tinsel Street, Perth', '12½ Tinsel Street, Perth', '121/2 Tinsel Street, Perth', '12A Tinsel Street, Perth', '12 Tinsel Road, Perth'].map(a => at(a, 'AU')));
    different('address', at('5 High St, Perth', 'UK'), at('5 High St, Perth', 'AU'), at('5 High St, Perth', undefined));
    different('address', at(parts), at({ ...parts, line2: 'Unit 4' }), at({ ...parts, zip: '73302' }));
  });
  it('address: unusable ones give none', () => {
    nothing('address', at(''), at('n/a'), at('Austin'), at('12 Main'), at('123 Main St, City, State, ZIP'), at('123 Main St, City, State'), at('123 Main Street, New York, NY 10001'), at('7** Commerce St, Austin'), at('$U-0a1b2c3d'), at('700 '.repeat(100)),
      at({ ...parts, floor: '3' }), at({ street: '700 Commerce Street' }), at({ city: 'Austin', zip: '73301' }), at({ ...parts, street: '$U-0a1b2c3d' }), at([parts]), at(7));
  });
  it('address: the short words of a street', () => {
    for (const [short, long] of [['St', 'Street'], ['Rd', 'Road'], ['Ave', 'Avenue'], ['Blvd', 'Boulevard'], ['Ln', 'Lane'], ['Dr', 'Drive']]) same('address', at(`700 Candlewood ${short}, Austin`), at(`700 Candlewood ${long}, Austin`));
    different('address', ...['Street', 'Road', 'Avenue', 'Boulevard', 'Lane', 'Line', 'Drive'].map(w => at(`700 Candlewood ${w}, Austin`)));
  });
  it('address: parts that are not understood are reported, examples and references are not', () => {
    unreadable('address', at({ ...parts, floor: '3' }), at({ street: '700 Commerce Street' }), at([parts]), at('7** Commerce St, Austin'));
    silent('address', at({}), at([]), at({ street: '', city: '' }), at('123 Main St, City, State, ZIP'));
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
