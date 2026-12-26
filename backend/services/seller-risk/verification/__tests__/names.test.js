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
  ['Dr. Ann Lee', doc('Ann', 'Lee')], ['John Smith Jr.', doc('John', 'Smith')], ['John Smith Jr.', 'John Smith Jr.'], ['John Smith III', 'John Smith'], ['John Smith', 'John Smith Sr'], ['John Smith', doc('John', 'Smith Jr')], ['Ann Lee', 'Ann Marie Lee'], ['Nguyen Van An', doc('Van An', 'Nguyen')],
]));

describe('another person', () => cases(false, [
  ['Ann Lee', doc('Ann', 'Miller')], ['Ann Lee', doc('Berta', 'Fictional')], ['Peter Lee', doc('Ann', 'Lee')], ['Jan van Dijk', doc('Jan', 'van Bergen')], ['Ann Lee', 'Berta Fictional'],
  ['Peter Kim', doc('Minjun', 'Kim')], ['Ann M Miller', doc('Ann', 'Morrison')], ['An Le', doc('An', 'Tran')], ['Ann Kim', doc('Ann', 'Lim')], ['Omar Said', doc('Omar', 'Elmasri')], ['Ana Perez', doc('Ana', 'de la Cruz')],
]));

describe('cannot be told', () => cases(null, [
  [undefined, doc('Ann', 'Lee')], ['', doc('Ann', 'Lee')], ['N/A', doc('Ann', 'Lee')], ['test test', doc('Ann', 'Lee')], ['$U-0123abcd Lee', doc('Ann', 'Lee')], [12345, doc('Ann', 'Lee')],
  ['Ann Lee', null], ['Ann Lee', doc('Ann', null)], ['Ann Lee', doc(null, 'Lee')], ['Ann Lee', doc('', '')], ['Ann', doc('Ann', 'Lee')], ['Ann', doc('Ann', null)],
  ['李 安', doc('An', 'Li')], ['An Li', doc('安', '李')], ['Анна Ли', doc('Anna', 'Li')],
  ['A Lee', doc('Ann', 'Lee')], ['Bob Smith', doc('Robert', 'Smith')], ['Alex Smith', doc('Alexander', 'Smith')], ['Marie Lee', doc('Ann Marie', 'Lee')], ['Jon Smith', doc('John', 'Smith')],
  ['Mohammed Ali', doc('Muhammad', 'Ali')], ['Ann Smith', doc('Ann', 'Smyth')], ['Ann Marie', doc('Ann Marie', 'Lee')],
  ['Ana Garcia', doc('Ana', 'Garcia Lopez')], ['Ana Smith', doc('Ana', 'Smith-Jones')], ['Ann Marie Lee', doc('Ann Rose', 'Lee')], ['John Smith Jr', doc('John', 'Smith Sr')], ['John Smith Jr', 'John Smith Sr.'], ['John Smith II', 'John Smith III'], ['John Jr', 'John Jr'],
  // the review of fix round 1: all of these are one person
  ['Tom Smith', doc('Thomas', 'Smith')], ['Dave Smith', doc('David', 'Smith')], ['Andy Smith', doc('Andrew', 'Smith')], ['Nick Smith', doc('Nicholas', 'Smith')], ['Steve Smith', doc('Stephen', 'Smith')],
  ['Jenny Smith', doc('Jennifer', 'Smith')], ['Larry Smith', doc('Lawrence', 'Smith')], ['Tony Smith', doc('Anthony', 'Smith')], ['Peggy Smith', doc('Margaret', 'Smith')], ['Hans Smith', doc('Johannes', 'Smith')],
  ['Md Rahman', doc('Mohammad', 'Rahman')], ['Md. Karim Rahman', doc('Mohammad Karim', 'Rahman')], ['Mohd Ali', doc('Mohammed', 'Ali')],
  ['Yulia Petrova', doc('Iuliia', 'Petrova')], ['Yuri Petrov', doc('Iurii', 'Petrov')], ['Julia Petrova', doc('Yulia', 'Petrova')], ['Karl Smith', doc('Carl', 'Smith')], ['Filip Smith', doc('Philip', 'Smith')],
  ['Jun Kim', doc('Minjun', 'Kim')], ['Ana Cruz', doc('Ana', 'Delacruz')], ['Omar Said', doc('Omar', 'Elsaid')], ['Omar Alsaid', doc('Omar', 'Elsaid')],
  ['Hoa Le', doc('Hoa', 'Lee')], ['Ann Li', doc('Ann', 'Lee')], ['Ana Smith', doc('Ann', 'Smith')], ['Min Rhee', doc('Min', 'Lee')],
  ['Raj Kumar', doc('FNU', 'Kumar')], ['Raj Kumar', doc('Raj', 'LNU')], ['Raj Kumar', doc('XXX', 'Kumar')], ['FNU Kumar', doc('Raj', 'Kumar')],
  ['Karim Rahman', doc('Mohammad Karim', 'Rahman')], ['Ann L', doc('Ann', 'Lee')],
  [`Ann ${'x'.repeat(300)}`, doc('Ann', 'Lee')],
]));

it('the direction does not turn a doubt into a finding', () => {
  expect(same('Ana Garcia Lopez', doc('Ana', 'Garcia'))).not.toBe(false);
  expect(same('Ann Lee Miller', doc('Ann', 'Lee'))).not.toBe(false);
});

// short forms that share no letter at the beginning; both directions
it.each([
  ['Trish', 'Patricia'], ['Patty', 'Patricia'], ['Trisha', 'Patricia'], ['Becky', 'Rebecca'], ['Betsy', 'Elizabeth'], ['Lizzie', 'Elizabeth'], ['Buffy', 'Elizabeth'], ['Nora', 'Eleanor'], ['Nell', 'Eleanor'], ['Wendy', 'Gwendolyn'],
  ['Tilly', 'Matilda'], ['Zeke', 'Ezekiel'], ['Toni', 'Antoinette'], ['Gus', 'Constantine'], ['Beto', 'Roberto'], ['Beto', 'Alberto'], ['Beto', 'Humberto'], ['Memo', 'Guillermo'], ['Lenny', 'Leonard'], ['Pip', 'Philip'],
  ['Klaus', 'Nikolaus'], ['Cuca', 'Refugio'], ['Tono', 'Antonio'], ['Nettie', 'Annette'], ['Dean', 'Konstantinos'], ['Zhora', 'Georgy'], ['Yegor', 'Georgy'],
])('%s and %s cannot be told apart', (a, b) => {
  expect([same(`${a} Smith`, doc(b, 'Smith')), same(`${b} Smith`, doc(a, 'Smith'))]).toEqual([null, null]);
});
