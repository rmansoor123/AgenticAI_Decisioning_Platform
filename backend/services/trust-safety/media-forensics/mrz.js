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

const MAX_LINE = 90;
const LINE_CHARS = /^[A-Z0-9<]+$/;
const DATE6 = /^\d{6}$/;
const CHECK_POS = /^[0-9<]$/;
const SEX = /^[MFX<]$/;

/** Vision models miscount '<' fillers. Repair a name field: collapse runs of 3+ fillers
 *  before a letter to the '<<' separator, drop trailing fillers, re-pad. Overflow → null. */
function repairName(field, len) {
  const core = field.replace(/<{3,90}(?=[A-Z])/g, '<<').replace(/<{1,90}$/, '');
  return core.length > len ? null : core.padEnd(len, '<');
}
/** Fixed head + optional field (trailing fillers stripped, re-padded) + fixed tail. */
function repairOptional(line, head, optLen, tail) {
  if (line.length < head + tail) return null;
  const opt = line.slice(head, line.length - tail).replace(/<{1,90}$/, '');
  if (opt.length > optLen) return null;
  return line.slice(0, head) + opt.padEnd(optLen, '<') + line.slice(line.length - tail);
}

function repairLines(l) {
  if (l.length === 3) {
    const [a, b, c] = l;
    if (a.length < 5) return null;
    const a2 = repairOptional(a, 15, 15, 0), b2 = repairOptional(b, 18, 11, 1);
    const c2 = repairName(c, 30);
    return a2 && b2 && c2 ? { format: 'TD1', lines: [a2, b2, c2] } : null;
  }
  if (l.length !== 2) return null;
  const [a, b] = l;
  let format;
  if (a.length === 44 && b.length === 44) format = 'TD3';
  else if (a.length === 36 && b.length === 36) format = 'TD2';
  else format = a.startsWith('P') || Math.max(a.length, b.length) >= 40 ? 'TD3' : 'TD2';
  const len = format === 'TD3' ? 44 : 36;
  if (a.length < 5) return null;
  const name = repairName(a.slice(5), len - 5);
  const b2 = format === 'TD3' ? repairOptional(b, 28, 14, 2) : repairOptional(b, 28, 7, 1);
  return name && b2 ? { format, lines: [a.slice(0, 5) + name, b2] } : null;
}

/** Structural sanity before any checksum: a transcription that fails this is "absent",
 *  never a checksum failure (which would read as forgery). */
function structurallySound(format, [a, b]) {
  if (format === 'TD1') {
    return DATE6.test(b.slice(0, 6)) && DATE6.test(b.slice(8, 14)) && SEX.test(b[7])
      && [a[14], b[6], b[14], b[29]].every(c => CHECK_POS.test(c));
  }
  const checkIdx = format === 'TD3' ? [9, 19, 27, 42, 43] : [9, 19, 27, 35];
  return DATE6.test(b.slice(13, 19)) && DATE6.test(b.slice(21, 27)) && SEX.test(b[20])
    && checkIdx.every(i => CHECK_POS.test(b[i]));
}

/** Parse an MRZ. Tolerates miscounted '<' fillers (result carries repaired: true when any
 *  line was adjusted); returns null for anything that is not structurally an MRZ. */
export function parseMrz(input) {
  const l = normalize(input);
  if (l.some(x => x.length > MAX_LINE || !LINE_CHARS.test(x))) return null;
  const fixed = repairLines(l);
  if (!fixed || !structurallySound(fixed.format, fixed.lines)) return null;
  const repaired = fixed.lines.some((x, i) => x !== l[i]);
  const parsed = fixed.format === 'TD1' ? parseTd1(fixed.lines) : parseTd3or2(fixed.lines, fixed.format, fixed.format === 'TD3' ? 44 : 36);
  return { ...parsed, repaired };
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
