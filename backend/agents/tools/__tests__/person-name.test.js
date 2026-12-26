import { describe, it, expect } from 'vitest';
import { namesPerson } from '../person-name.js';

describe('namesPerson', () => {
  it('a placeholder, a single letter or signs name nobody, however they are written', () => {
    for (const n of ['N/A', 'n/a', 'NA', 'n.a.', 'N / A', 'None', ' NONE ', 'unknown', 'Unknown Unknown', 'UNKNOWN, unknown', 'test', 'Test Test', 'null', 'undefined', 'Not applicable', 'not provided', 'TBD', 'tbd', 'T.B.D.', 'TBD TBD', 'xx', 'xxx', 'XXX XXX', 'x-x-x', 'aaaa', 'xxx yyy', 'test xxx', '-', '--', '...', 'x', 'X X', 'J. R.', 'A-B', 'A1B2', '', ' ', null, undefined, 7, {}, ['Ann']]) expect([n, namesPerson(n, 'Bluebird')]).toEqual([n, false]);
  });

  it('short and unusual real names stay names, also those that contain such a word', () => {
    for (const n of ['Li Wu', 'Bo Ek', 'Na Li', 'Na Na', 'Li', 'Wu', 'J. Li', "D'Arcy O'Neil", 'Ng', 'U Nu', 'Nona Testa', 'Test Averin', 'Ana None', 'Aaa Smith', 'Anna Xxx', 'Oo Ee', 'Tbdov', 'Ødegård', 'Łukasz', 'Зоран', '王伟']) expect([n, namesPerson(n, 'Bluebird')]).toEqual([n, true]);
  });
});
