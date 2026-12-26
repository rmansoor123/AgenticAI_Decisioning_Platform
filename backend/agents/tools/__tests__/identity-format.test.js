// The format check of an identity document. All numbers are invented. A good format proves nothing; a refused one sends the seller to a person.
import { describe, it, expect } from 'vitest';
import { verifyIdentityDeterministic } from '../free-apis.js';

const check = async (documentType, country, documentNumber) => (await verifyIdentityDeterministic({ documentType, documentNumber, country })).data;
const all = async (want, type, country, numbers) => { for (const n of numbers) expect([type, country, n, (await check(type, country, n)).verified]).toEqual([type, country, n, want]); };

describe('identity document formats', () => {
  it('US passports: nine digits, or a letter and eight digits', async () => {
    await all(true, 'PASSPORT', 'US', ['123456789', 'A12345678', 'C12345678', 'a1234-567 8']);
    await all(false, 'PASSPORT', 'US', ['12345678', '1234567890', 'AB1234567', 'A1', '1']);
  });
  it('British passports: nine characters, the first may be a letter', async () => {
    await all(true, 'PASSPORT', 'UK', ['123456789', 'P12345678']);
    await all(false, 'PASSPORT', 'UK', ['12345678', 'PP1234567']);
  });
  it('German passports: nine characters, and what the machine-readable line adds', async () => {
    await all(true, 'PASSPORT', 'DE', ['C01X00T47', '123456789', 'C01X00T478', 'C01X00T478D']);
    await all(false, 'PASSPORT', 'DE', ['C01X00T4', 'C01X00T47811', 'A01X00T47']);
  });
  it('British driving licences: 16 characters with 9 as filler, with or without the issue number; eight digits in Northern Ireland', async () => {
    await all(true, 'DRIVERS_LICENSE', 'UK', ['MORGA657054SM9IJ', 'MAN99657054S99IJ', 'MORGA 657054 SM9IJ 35', '12345678']);
    await all(false, 'DRIVERS_LICENSE', 'UK', ['MORGA657054SM9I', '1234567', '123456789', '99999657054SM9IJ', 'MORGA657054SM9IJ3']);
  });
  it('US licences: one to seven digits (Delaware), the older ones of Washington with *', async () => {
    await all(true, 'DRIVERS_LICENSE', 'US', ['7', '1234', '1234567', 'D1234567', 'WDLABC123D4E', 'DOE**MJ501P1', 'LEE**J*501P1']);
    await all(false, 'DRIVERS_LICENSE', 'US', ['', 'AB1', '****', '*****', '****5678', '************', 'A'.repeat(21)]);
  });
  it('every spelling that the forms, the scan and the tools send means the same rule', async () => {
    for (const type of ['PASSPORT', 'Passport', 'passport', ' passport ']) await all(false, type, 'US', ['AB1234567']);
    for (const type of ['DRIVERS_LICENSE', 'DRIVER_LICENSE', 'Driver License', "Driver's License", 'driving licence']) for (const country of ['UK', 'GB', 'gb', ' uk ']) {
      await all(true, type, country, ['MORGA657054SM9IJ']);
      await all(false, type, country, ['MORGA657054SM9I']);
    }
    for (const type of ['NATIONAL_ID', 'National ID', 'Business License', 'OTHER', undefined, 'constructor']) await all(true, type, 'constructor', ['AB123456']);
  });
  it('dots, slashes and dashes are separators in a number, and no number is made of a text', async () => {
    await all(true, 'NATIONAL_ID', 'BR', ['12.345.678', '12.345.678-9', '12/345/678', '12–345–678']);
    await all(false, 'NATIONAL_ID', 'BR', [undefined, '', '-----', '.....', '/////', 'N/A', 'n.a.n.a.', 'none/none', '1.2.3']);
  });
  it('the answer repeats type and country as they were sent, and the messages stay', async () => {
    expect(await check('Passport', 'GB', '123 456 789')).toMatchObject({ documentType: 'Passport', country: 'GB', documentNumber: '123456789', verificationMethod: 'FORMAT_VALIDATION', issues: [], confidence: 0.75, source: 'format-validation' });
    expect(await check('Passport', 'GB', '1')).toMatchObject({ issues: ['INVALID_FORMAT'], confidence: 0.3, formatCheck: { valid: false, reason: 'Document number does not match expected format' } });
  });
});
