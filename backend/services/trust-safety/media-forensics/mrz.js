// backend/services/trust-safety/media-forensics/mrz.js
/** ICAO 9303 machine-readable zone parsing and check digits (TD1, TD2, TD3). Deterministic. */
const WEIGHTS = [7, 3, 1];
const charValue = (c) => (c === '<' ? 0 : c >= '0' && c <= '9' ? c.charCodeAt(0) - 48 : c >= 'A' && c <= 'Z' ? c.charCodeAt(0) - 55 : -1);

export function checkDigit(s) {
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    const v = charValue(s[i]);
    if (v < 0) return null;
    sum += v * WEIGHTS[i % 3];
  }
  return String(sum % 10);
}

const ok = (field, digit) => checkDigit(field) === digit;
const strip = (s) => s.replace(/</g, '');
function names(field) {
  const [surname = '', given = ''] = field.split('<<');
  return { surname: surname.replace(/</g, ' ').trim(), givenNames: given.replace(/</g, ' ').replace(/\s{2,}/g, ' ').trim() };
}

function normalize(lines) {
  const arr = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
  return arr.map(l => String(l).toUpperCase().replace(/«/g, '<').replace(/\s/g, '')).filter(Boolean);
}

export function parseMrz(input) {
  const l = normalize(input);
  if (l.length === 2 && l[0].length === 44 && l[1].length === 44) return parseTd3or2(l, 'TD3', 44);
  if (l.length === 2 && l[0].length === 36 && l[1].length === 36) return parseTd3or2(l, 'TD2', 36);
  if (l.length === 3 && l.every(x => x.length === 30)) return parseTd1(l);
  return null;
}

function parseTd3or2([a, b], format, len) {
  const docNum = b.slice(0, 9), dob = b.slice(13, 19), exp = b.slice(21, 27);
  const checks = {
    documentNumber: ok(docNum, b[9]),
    dateOfBirth: ok(dob, b[19]),
    expiryDate: ok(exp, b[27])
  };
  if (format === 'TD3') {
    const personal = b.slice(28, 42);
    checks.personalNumber = b[42] === '<' && /^<+$/.test(personal) ? true : ok(personal, b[42]);
    checks.composite = ok(b.slice(0, 10) + b.slice(13, 20) + b.slice(21, 43), b[43]);
  } else {
    checks.composite = ok(b.slice(0, 10) + b.slice(13, 20) + b.slice(21, 35), b[35]);
  }
  return {
    format, documentType: strip(a.slice(0, 2)), issuingState: strip(a.slice(2, 5)),
    documentNumber: strip(docNum), nationality: strip(b.slice(10, 13)), dateOfBirth: dob, sex: b[20],
    expiryDate: exp, ...names(a.slice(5, len)), checks, valid: Object.values(checks).every(Boolean)
  };
}

function parseTd1([a, b, c]) {
  const docNum = a.slice(5, 14), dob = b.slice(0, 6), exp = b.slice(8, 14);
  const checks = {
    documentNumber: ok(docNum, a[14]),
    dateOfBirth: ok(dob, b[6]),
    expiryDate: ok(exp, b[14]),
    composite: ok(a.slice(5, 30) + b.slice(0, 7) + b.slice(8, 15) + b.slice(18, 29), b[29])
  };
  return {
    format: 'TD1', documentType: strip(a.slice(0, 2)), issuingState: strip(a.slice(2, 5)),
    documentNumber: strip(docNum), nationality: strip(b.slice(15, 18)), dateOfBirth: dob, sex: b[7],
    expiryDate: exp, ...names(c), checks, valid: Object.values(checks).every(Boolean)
  };
}

const TRANSLIT = { 'Ä': 'AE', 'Ö': 'OE', 'Ü': 'UE', 'ß': 'SS', 'Ø': 'OE', 'Å': 'AA', 'Æ': 'AE' };
const yymmdd = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(String(iso || '')) ? `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}` : null);
const onlyAZ = (s) => s.replace(/[^A-Z]/g, '');

/** Both accepted forms of a declared name: ICAO transliteration and plain diacritic stripping. */
function nameForms(raw) {
  const upper = String(raw || '').normalize('NFC').toUpperCase();
  // Transliterate precomposed letters before NFD would split them.
  const translit = onlyAZ(upper.replace(/[ÄÖÜßØÅÆ]/g, (c) => TRANSLIT[c]).normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
  const plain = onlyAZ(upper.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
  return [...new Set([translit, plain].filter(Boolean))];
}
const nameMatches = (declared, mrzField) => {
  const forms = nameForms(declared);
  if (forms.length === 0) return true; // empty after normalisation: skipped
  const target = onlyAZ(String(mrzField || '').toUpperCase());
  return forms.some(f => target.includes(f));
};

export function crossCheck(mrz, declared = {}, { now = new Date() } = {}) {
  if (!mrz) return { mismatches: [], expired: false };
  declared = declared || {};
  const mismatches = [];
  if (!nameMatches(declared.lastName, mrz.surname) || !nameMatches(declared.firstName, mrz.givenNames)) mismatches.push('name');
  const dob = yymmdd(declared.dateOfBirth);
  if (dob && dob !== mrz.dateOfBirth) mismatches.push('dateOfBirth');
  if (declared.documentNumber && String(declared.documentNumber).toUpperCase().replace(/[^A-Z0-9]/g, '') !== mrz.documentNumber) mismatches.push('documentNumber');
  const exp = yymmdd(declared.expiryDate);
  if (exp && exp !== mrz.expiryDate) mismatches.push('expiryDate');
  const expStr = typeof mrz.expiryDate === 'string' ? mrz.expiryDate : '';
  const yy = Number(expStr.slice(0, 2)), mm = Number(expStr.slice(2, 4)), dd = Number(expStr.slice(4, 6));
  if (!/^\d{6}$/.test(expStr) || mm < 1 || mm > 12 || dd < 1 || dd > 31) {
    if (!mismatches.includes('expiryDate')) mismatches.push('expiryDate');
    return { mismatches, expired: false };
  }
  const expiry = new Date(Date.UTC(2000 + yy, mm - 1, dd, 23, 59, 59));
  return { mismatches, expired: Number.isFinite(expiry.getTime()) && expiry < now };
}
