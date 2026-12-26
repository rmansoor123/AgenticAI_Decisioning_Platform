// The format check of an identity document. All numbers are invented. A good format proves nothing; a refused one sends the seller to a person.
import { describe, it, expect } from 'vitest';
import { verifyIdentityDeterministic } from '../free-apis.js';

const check = async (documentType, country, documentNumber) => (await verifyIdentityDeterministic({ documentType, documentNumber, country })).data;
const all = async (want, type, country, numbers) => { for (const n of numbers) expect([type, country, n, (await check(type, country, n)).verified]).toEqual([type, country, n, want]); };
const LICENCES = ['DRIVERS_LICENSE', 'DRIVER_LICENSE', 'Driver License'];
const TYPES = ['PASSPORT', 'Passport', ...LICENCES, 'NATIONAL_ID', 'National ID', 'Business License', 'OTHER', undefined, 'constructor'];

describe('identity document formats', () => {
  // the form asks for the country of the seller, not for the one that issued the document
  it('a foreign document is not refused for the country in which the seller lives', async () => {
    await all(true, 'Passport', 'US', ['P1234567']);
    await all(true, 'Passport', 'UK', ['12AB34567']);
    await all(true, 'Passport', 'DE', ['A1234567']);
    await all(true, 'Driver License', 'UK', ['B072RRE2I55']);
  });
  it('the country never changes the answer', async () => {
    for (const country of ['US', 'UK', 'GB', 'DE', 'IN', '', undefined, 'constructor']) {
      await all(true, 'Passport', country, ['123456789', 'A12345678', 'C01X00T47']);
      await all(false, 'Passport', country, ['12345', '1234567890123']);
    }
  });
  it('real British, Northern Irish and US forms pass', async () => {
    for (const type of LICENCES) await all(true, type, 'UK', ['MORGA657054SM9IJ', 'MAN99657054S99IJ', 'MORGA 657054 SM9IJ 35', '12345678']);
    for (const type of LICENCES) await all(true, type, 'US', ['D1234567', '1234567', 'WDLABC123D4E']);
    await all(true, 'PASSPORT', 'US', ['123456789', 'A12345678', 'a1234-567 8']);
  });
  it('lengths: a passport 6 to 12, everything else 5 to 20', async () => {
    for (const type of ['PASSPORT', 'Passport', 'passport', ' passport ']) {
      await all(true, type, 'US', ['1'.repeat(6), '1'.repeat(12)]);
      await all(false, type, 'US', ['1'.repeat(5), '1'.repeat(13)]);
    }
    for (const type of TYPES.slice(2)) {
      await all(true, type, 'US', ['1'.repeat(5), '1'.repeat(20)]);
      await all(false, type, 'US', ['1', '123', '1234', '1'.repeat(21)]);
    }
  });
  it('masked values, letters alone and fillers are refused for every type', async () => {
    for (const type of TYPES) await all(false, type, 'US', ['N*******1234', 'PENDING****1', '****5678', '*****', '••••5678', '####5678', 'DOE**MJ501P1',
      'UNKNOWN', 'PENDING', 'NOTGIVEN', undefined, '', '-----', '.....', '/////', 'N/A', 'n.a.n.a.', 'none/none', 'N/A 1', '1.2.3']);
  });
  it('dots, slashes and dashes only separate', async () => {
    await all(true, 'NATIONAL_ID', 'BR', ['12.345.678', '12.345.678-9', '12/345/678', '12–345–678', '123 456 789']);
    expect((await check('NATIONAL_ID', 'BR', '12.345.678-9')).documentNumber).toBe('123456789');
  });
  it('a date is no document number, one that only looks similar is', async () => {
    for (const type of TYPES) await all(false, type, 'US', ['12/12/1990', '1.2.1990', '31-12-2029', '1990-12-31', '2029/1/5', ' 12. 12. 1990 ', '12–12–1990']);
    await all(true, 'NATIONAL_ID', 'US', ['12/12/3990', '45-67-1990', '12.12/1990', '121290-1234', '12-12-19901', '1990-45-67', '12-1990-12']);
  });
  it('the answer repeats type and country as they were sent, and the messages stay', async () => {
    expect(await check('Passport', 'GB', '123 456 789')).toMatchObject({ documentType: 'Passport', country: 'GB', documentNumber: '123456789', verificationMethod: 'FORMAT_VALIDATION', issues: [], confidence: 0.75, source: 'format-validation' });
    expect(await check('Passport', 'GB', '1')).toMatchObject({ issues: ['INVALID_FORMAT'], confidence: 0.3, formatCheck: { valid: false, reason: 'Document number does not match expected format' } });
  });
});
