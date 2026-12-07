import { describe, it, expect } from 'vitest';
import { checkDigit, parseMrz, crossCheck } from '../media-forensics/mrz.js';

const TD3 = ['P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<', 'L898902C36UTO7408122F1204159ZE184226B<<<<<10'];
const TD1 = ['I<UTOD231458907<<<<<<<<<<<<<<<', '7408122F1204159UTO<<<<<<<<<<<6', 'ERIKSSON<<ANNA<MARIA<<<<<<<<<<'];

describe('MRZ', () => {
  it('computes ICAO check digits', () => {
    expect(checkDigit('L898902C3')).toBe('6');
    expect(checkDigit('740812')).toBe('2');
    expect(checkDigit('120415')).toBe('9');
    expect(checkDigit('ab!')).toBeNull();
  });
  it('parses and validates the TD3 specimen', () => {
    const m = parseMrz(TD3);
    expect(m.format).toBe('TD3');
    expect(m).toMatchObject({ documentNumber: 'L898902C3', dateOfBirth: '740812', expiryDate: '120415', surname: 'ERIKSSON', givenNames: 'ANNA MARIA', sex: 'F', nationality: 'UTO' });
    expect(m.valid).toBe(true);
  });
  it('parses and validates the TD1 specimen', () => {
    const m = parseMrz(TD1);
    expect(m.format).toBe('TD1');
    expect(m.documentNumber).toBe('D23145890');
    expect(m.valid).toBe(true);
  });
  it('detects a tampered date of birth', () => {
    const forged = [TD3[0], TD3[1].replace('7408122', '7508122')];
    const m = parseMrz(forged);
    expect(m.checks.dateOfBirth).toBe(false);
    expect(m.checks.composite).toBe(false);
    expect(m.valid).toBe(false);
  });
  it('tolerates whitespace, lowercase and guillemets', () => {
    const m = parseMrz(TD3.map(l => ` ${l.toLowerCase().replace(/</g, '«')} `).join('\n'));
    expect(m.valid).toBe(true);
  });
  it('returns null for non-MRZ text', () => {
    expect(parseMrz(['hello world'])).toBeNull();
  });
  it('cross-checks declared data and expiry', () => {
    const m = parseMrz(TD3);
    const ok = crossCheck(m, { firstName: 'Anna', lastName: 'Eriksson', dateOfBirth: '1974-08-12', documentNumber: 'L898902C3' }, { now: new Date('2011-01-01') });
    expect(ok).toEqual({ mismatches: [], expired: false });
    const bad = crossCheck(m, { firstName: 'John', lastName: 'Doe', dateOfBirth: '1990-01-15', documentNumber: 'X1' }, { now: new Date('2026-12-07') });
    expect(bad.mismatches.sort()).toEqual(['dateOfBirth', 'documentNumber', 'name']);
    expect(bad.expired).toBe(true);
  });
  it('handles diacritics in declared names', () => {
    const m = { surname: 'MUELLER', givenNames: 'JOERG', dateOfBirth: '740812', expiryDate: '300101', documentNumber: 'X' };
    expect(crossCheck(m, { lastName: 'Müller', firstName: 'Jörg' }).mismatches).toEqual([]);
    expect(crossCheck({ ...m, surname: 'MULLER' }, { lastName: 'Müller' }).mismatches).toEqual([]);
    expect(crossCheck(m, { lastName: 'Müller' }, {}).mismatches).toEqual([]);
    expect(crossCheck({ ...m, surname: 'SCHMIDT' }, { lastName: 'Müller' }).mismatches).toEqual(['name']);
    expect(crossCheck(m, { lastName: '', firstName: '  ' }).mismatches).toEqual([]);
  });
  it('compares surname and given names separately', () => {
    const m = parseMrz(TD3);
    expect(crossCheck(m, { lastName: 'Anna', firstName: 'Eriksson' }, { now: new Date('2011-01-01') }).mismatches).toEqual(['name']);
  });
  it('handles an invalid expiry and a null mrz', () => {
    const m = { surname: 'A', givenNames: 'B', dateOfBirth: '740812', expiryDate: '301345', documentNumber: 'X' };
    expect(crossCheck(m, {})).toEqual({ mismatches: ['expiryDate'], expired: false });
    expect(crossCheck(null, { lastName: 'x' })).toEqual({ mismatches: [], expired: false });
  });
  it('matches decomposed (NFD) diacritics', () => {
    const m = { surname: 'MUELLER', givenNames: 'JOERG', dateOfBirth: '740812', expiryDate: '300101', documentNumber: 'X' };
    expect(crossCheck(m, { lastName: 'Mu\u0308ller' }).mismatches).toEqual([]);
    expect(crossCheck({ ...m, expiryDate: undefined }, {})).toEqual({ mismatches: ['expiryDate'], expired: false });
  });
});
