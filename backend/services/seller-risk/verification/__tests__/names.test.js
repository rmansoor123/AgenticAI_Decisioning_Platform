// seller verification Task 1: the stated name against the one on the document. false is a finding against a person, so doubt is null.
import { describe, it, expect } from 'vitest';
import { samePersonName as same } from '../names.js';

const doc = (firstName, lastName) => ({ firstName, lastName });
const cases = (expected, list) => it.each(list)(`%s | %o -> ${expected}`, (stated, verified) => expect(same(stated, verified)).toBe(expected));

describe('the same person', () => cases(true, [
  ['Ann Lee', doc('Ann', 'Lee')], ['ann  LEE', doc('ANN', 'LEE')], ['Lee, Ann', doc('Ann', 'Lee')], ['Lee Ann', doc('Ann', 'Lee')],
  ['Ann Lee', doc('Ann Marie', 'Lee')], ['Ann Marie Lee', doc('Ann', 'Lee')], ['Ann M. Lee', doc('Ann Marie', 'Lee')], ['Ann Marie Lee', doc('Ann M', 'Lee')],
  ['José Núñez', doc('JOSE', 'NUNEZ')], ['Jörg Müller', doc('JOERG', 'MUELLER')], ['Jorg Muller', doc('Jörg', 'Müller')],
  ["Sean O'Brien", doc('Sean', 'OBrien')], ['Ana de la Cruz', doc('Ana', 'Delacruz')], ['Ana Delacruz', doc('Ana', 'De La Cruz')], ['Mary-Ann Lee', doc('Maryann', 'Lee')],
  ['Dr. Ann Lee', doc('Ann', 'Lee')], ['John Smith Jr.', doc('John', 'Smith')], ['Ann Lee', 'Ann Marie Lee'], ['Nguyen Van An', doc('Van An', 'Nguyen')],
]));

describe('another person', () => cases(false, [
  ['Ann Lee', doc('Ann', 'Miller')], ['Ann Lee', doc('Berta', 'Fictional')], ['Peter Lee', doc('Ann', 'Lee')], ['Jan van Dijk', doc('Jan', 'van Bergen')], ['Ann Lee', 'Berta Fictional'],
]));

describe('cannot be told', () => cases(null, [
  [undefined, doc('Ann', 'Lee')], ['', doc('Ann', 'Lee')], ['N/A', doc('Ann', 'Lee')], ['test test', doc('Ann', 'Lee')], ['$U-0123abcd Lee', doc('Ann', 'Lee')], [12345, doc('Ann', 'Lee')],
  ['Ann Lee', null], ['Ann Lee', doc('Ann', null)], ['Ann Lee', doc(null, 'Lee')], ['Ann Lee', doc('', '')], ['Ann', doc('Ann', 'Lee')], ['Ann', doc('Ann', null)],
  ['李 安', doc('An', 'Li')], ['An Li', doc('安', '李')], ['Анна Ли', doc('Anna', 'Li')],
  ['A Lee', doc('Ann', 'Lee')], ['Bob Smith', doc('Robert', 'Smith')], ['Alex Smith', doc('Alexander', 'Smith')], ['Marie Lee', doc('Ann Marie', 'Lee')], ['Jon Smith', doc('John', 'Smith')],
  ['Mohammed Ali', doc('Muhammad', 'Ali')], ['Ann Smith', doc('Ann', 'Smyth')], ['Ann Marie', doc('Ann Marie', 'Lee')],
  ['Ana Garcia', doc('Ana', 'Garcia Lopez')], ['Ana Smith', doc('Ana', 'Smith-Jones')], ['Ann Marie Lee', doc('Ann Rose', 'Lee')], ['John Smith Jr', doc('John', 'Smith Sr')],
  [`Ann ${'x'.repeat(300)}`, doc('Ann', 'Lee')],
]));

it('the direction does not turn a doubt into a finding', () => {
  expect(same('Ana Garcia Lopez', doc('Ana', 'Garcia'))).not.toBe(false);
  expect(same('Ann Lee Miller', doc('Ann', 'Lee'))).not.toBe(false);
});
