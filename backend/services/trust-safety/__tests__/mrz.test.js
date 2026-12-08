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

  describe('filler-count tolerance', () => {
    const TD2 = ['I<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<', 'D231458907UTO7408122F1204159<<<<<<<6'];
    it('parses a TD3 specimen with miscounted fillers (50/46) as valid and repaired', () => {
      const l1 = TD3[0] + '<'.repeat(6), l2 = TD3[1].replace('B<<<<<10', 'B<<<<<<<10');
      expect([l1.length, l2.length]).toEqual([50, 46]);
      const m = parseMrz([l1, l2]);
      expect(m).toMatchObject({ format: 'TD3', valid: true, repaired: true, documentNumber: 'L898902C3', surname: 'ERIKSSON', givenNames: 'ANNA MARIA' });
    });
    it('collapses an over-long name separator', () => {
      const m = parseMrz([TD3[0].replace('ERIKSSON<<ANNA', 'ERIKSSON<<<ANNA'), TD3[1]]);
      expect(m).toMatchObject({ surname: 'ERIKSSON', givenNames: 'ANNA MARIA', valid: true, repaired: true });
    });
    it('returns null (absent) for an extra filler inside the document number (not a neighbour duplicate)', () => {
      expect(parseMrz([TD3[0], TD3[1].replace('L898902C3', 'L898<902C3')])).toBeNull();
    });
    it('returns null (absent) for extra fillers 3 over the format inside the document number', () => {
      expect(parseMrz([TD3[0], TD3[1].replace('L898902C3', 'L898<<<902C3')])).toBeNull();
    });
    it('parses a TD1 with 31/29/30 lines', () => {
      const m = parseMrz([TD1[0] + '<', TD1[1].replace('UTO<<<<<<<<<<<6', 'UTO<<<<<<<<<<6'), TD1[2]]);
      expect(m).toMatchObject({ format: 'TD1', valid: true, repaired: true, documentNumber: 'D23145890' });
    });
    it('reads two ~36-char lines as TD2', () => {
      expect(parseMrz(TD2)).toMatchObject({ format: 'TD2', valid: true, repaired: false });
      const m = parseMrz([TD2[0] + '<', TD2[1].replace('<<<<<<<6', '<<<<<<6')]);
      expect(m).toMatchObject({ format: 'TD2', valid: true, repaired: true });
    });
    it('leaves exact-length input untouched (repaired: false)', () => {
      expect(parseMrz(TD3)).toEqual({
        format: 'TD3', documentType: 'P', issuingState: 'UTO', documentNumber: 'L898902C3', nationality: 'UTO',
        dateOfBirth: '740812', sex: 'F', expiryDate: '120415', surname: 'ERIKSSON', givenNames: 'ANNA MARIA',
        checks: { documentNumber: true, dateOfBirth: true, expiryDate: true, personalNumber: true, composite: true },
        valid: true, repaired: false
      });
      expect(parseMrz(TD1).repaired).toBe(false);
    });
    it('rejects any line over 90 characters', () => {
      expect(parseMrz([TD3[0] + '<'.repeat(47), TD3[1]])).toBeNull();
    });
    it('returns null on name overflow and on structural failures', () => {
      expect(parseMrz([TD3[0].replace(/<+$/, '') + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', TD3[1]])).toBeNull();
      expect(parseMrz([TD3[0], TD3[1].replace('F1204159', 'Q1204159')])).toBeNull();
      expect(parseMrz([TD3[0], TD3[1].replace('ZE184226B<<<<<', 'ZE184226B<<<<<ABCDEFGHIJKLMNOP')])).toBeNull();
    });
    it('still reports a genuine checksum failure as valid:false', () => {
      const m = parseMrz([TD3[0] + '<<', TD3[1].replace('7408122', '7508122')]);
      expect(m).toMatchObject({ valid: false, repaired: true });
    });
  });

  describe('deletion-only realignment', () => {
    it('realigns a TD3 line 2 with one duplicated digit in the document number', () => {
      const m = parseMrz([TD3[0], TD3[1].replace('L898902C3', 'L8898902C3')]);
      expect(m).toMatchObject({ format: 'TD3', valid: true, repaired: true, realigned: true, documentNumber: 'L898902C3', dateOfBirth: '740812' });
    });
    it('rejects a realignment whose dates are not calendar-plausible (month 20)', () => {
      const m = parseMrz([TD3[0], TD3[1].replace('F1204159ZE184226B', 'F11204159ZE1184226B')]);
      expect(m?.expiryDate).not.toBe('112041');
      if (m) expect(m).toMatchObject({ valid: true, expiryDate: '120415' });
    });
    it('refuses an ambiguous realignment: two different neighbour-duplicate deletions both validate', () => {
      // DOB 740812 read as 74088122: deleting a duplicated '8' gives 740812 (check 2), deleting a
      // duplicated '2' gives 740881 with check digit 2 — also valid. Two distinct valid parses.
      const line = TD3[1].replace('7408122', '74088122');
      expect(parseMrz([TD3[0], line.replace('74088122', '7408122')])).toMatchObject({ valid: true, dateOfBirth: '740812' });
      expect(parseMrz([TD3[0], line.replace('74088122', '7408812')])).toMatchObject({ valid: true, dateOfBirth: '740881' });
      expect(parseMrz([TD3[0], line])).toBeNull();
      // A look-alike stutter ('B' next to '8') counts as a duplicate, so 740B8122 is the same
      // ambiguity, not a unique (wrong) 740881.
      expect(parseMrz([TD3[0], line.replace('74088122', '740B8122')])).toBeNull();
      // A non-duplicate insertion is never a candidate ('L' ≡ '1' mod 10 would otherwise collide).
      expect(parseMrz([TD3[0], TD3[1].replace('L898902C3', 'L1898902C3')])).toBeNull();
    });
    it('realigns the live gpt-4o-mini transcription (inserted digit in DOB + ERIKSS0N)', () => {
      const m = parseMrz([TD3[0].replace('ERIKSSON', 'ERIKSS0N'), TD3[1].replace('7408122', '74081222')]);
      expect(m).toMatchObject({ valid: true, repaired: true, realigned: true, surname: 'ERIKSSON', givenNames: 'ANNA MARIA', dateOfBirth: '740812', expiryDate: '120415' });
    });
    it('an overlong line whose deletions never validate is not valid:true and not realigned', () => {
      expect(parseMrz([TD3[0], TD3[1].replace('7408122', '75081222')])).toBeNull();
    });
    it('an overlong line with a structurally sound but failing normal parse keeps that failure when no deletion validates', () => {
      // Extra filler in the personal-number area (normal filler repair succeeds) plus a forged DOB:
      // realignment is attempted but cannot produce a valid parse, so the repaired failure stands.
      const m = parseMrz([TD3[0], TD3[1].replace('7408122', '7508122').replace('B<<<<<10', 'B<<<<<<10')]);
      expect(m).toMatchObject({ valid: false, repaired: true });
      expect(m.checks.dateOfBirth).toBe(false);
      expect(m.realigned).toBeUndefined();
    });
    it('does NOT realign a sound-but-failing parse: personal-number forgery + one extra filler stays valid:false (I1)', () => {
      // ZE184226B forged to ZE284226B, check digits not updated; the reader adds one '<'.
      // Before the fix, deleting a personal-number character made the checks verify.
      const m = parseMrz([TD3[0], TD3[1].replace('ZE184226B<<<<<10', 'ZE284226B<<<<<<10')]);
      expect(m).toMatchObject({ valid: false, repaired: true });
      expect(m.realigned).toBeUndefined();
    });
    it('only deletes a character that duplicates a neighbour (I2): a non-duplicate insertion stays absent', () => {
      // L8980902C3 would realign uniquely by deleting the inserted '0', but '0' sits between '8' and '9'.
      expect(parseMrz([TD3[0], TD3[1].replace('L898902C3', 'L8980902C3')])).toBeNull();
    });
    it('does NOT realign a correct-length MRZ with a wrong check digit (forgery stays certain)', () => {
      const m = parseMrz([TD3[0], TD3[1].replace('7408122', '7408123')]);
      expect(m).toMatchObject({ valid: false, repaired: false });
      expect(m.checks.dateOfBirth).toBe(false);
      expect(m.realigned).toBeUndefined();
    });
    it('does not realign a line more than 2 characters over the format length', () => {
      expect(parseMrz([TD3[0], TD3[1].replace('L898902C3', 'L898999902C3')])).toBeNull();
    });
  });

  describe('field-typed character fixes', () => {
    it('fixes 0→O in the name (ERIKSS0N) and marks repaired', () => {
      const m = parseMrz([TD3[0].replace('ERIKSSON', 'ERIKSS0N'), TD3[1]]);
      expect(m).toMatchObject({ surname: 'ERIKSSON', valid: true, repaired: true });
    });
    it('fixes letter look-alikes in issuing state and nationality', () => {
      const m = parseMrz([TD3[0].replace('P<UTO', 'P<UT0'), TD3[1].replace('C36UTO', 'C36UT0')]);
      expect(m).toMatchObject({ issuingState: 'UTO', nationality: 'UTO', valid: true, repaired: true });
    });
    it('fixes O→0 in dates and I/O in check-digit positions', () => {
      const m = parseMrz([TD3[0], TD3[1].replace('F1204159', 'F12O4159').replace('7408122', '74O8122').replace('B<<<<<10', 'B<<<<<IO')]);
      expect(m).toMatchObject({ dateOfBirth: '740812', expiryDate: '120415', valid: true, repaired: true });
    });
    it('leaves O in the document number untouched', () => {
      const m = parseMrz([TD3[0], TD3[1].replace('L898902C3', 'L8989O2C3')]);
      expect(m.documentNumber).toBe('L8989O2C3');
      expect(m.checks.documentNumber).toBe(false);
      expect(m.realigned).toBeUndefined();
    });
    it('fixes the TD1 name, dates and nationality positions', () => {
      const m = parseMrz([TD1[0], TD1[1].replace('7408122F', '74O8122F').replace('UTO<', 'UT0<'), TD1[2].replace('ERIKSSON', 'ER1KSSON')]);
      expect(m).toMatchObject({ format: 'TD1', dateOfBirth: '740812', nationality: 'UTO', surname: 'ERIKSSON', valid: true, repaired: true });
    });
  });

  describe('name separators', () => {
    it('keeps all given names when the given-name separator is over-long', () => {
      const m = parseMrz([TD3[0].replace('ANNA<MARIA<<<', 'ANNA<<<MARIA<'), TD3[1]]);
      expect(m).toMatchObject({ surname: 'ERIKSSON', givenNames: 'ANNA MARIA', valid: true });
    });
    it('collapses only the first 3+ run to the separator; later runs become single fillers', () => {
      const m = parseMrz([TD3[0].replace('ERIKSSON<<ANNA<MARIA<<<<', 'ERIKSSON<<<ANNA<<<MARIA<'), TD3[1]]);
      expect(m).toMatchObject({ surname: 'ERIKSSON', givenNames: 'ANNA MARIA', repaired: true });
    });
    it('splits a name only at the first << (exact-length line, unrepaired)', () => {
      const m = parseMrz([TD3[0].replace('ANNA<MARIA<', 'ANNA<<MARIA'), TD3[1]]);
      expect(m).toMatchObject({ surname: 'ERIKSSON', givenNames: 'ANNA MARIA', repaired: false });
    });
  });
});
