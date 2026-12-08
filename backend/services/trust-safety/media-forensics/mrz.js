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
/** Split at the FIRST '<<' only, so every given name survives ("ANNA<<MARIA" → "ANNA MARIA"). */
function names(field) {
  const i = field.indexOf('<<');
  const surname = i < 0 ? field : field.slice(0, i), given = i < 0 ? '' : field.slice(i + 2);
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

/** Vision models miscount '<' fillers. Repair a name field: collapse the FIRST run of 3+
 *  fillers before a letter to the '<<' surname/given separator; after it, runs of 2+ fillers
 *  before a letter become a single '<'; drop trailing fillers, re-pad. Overflow → null. */
function repairName(field, len) {
  let core = field.replace(/<{1,90}$/, '');
  const sep = /<{3,90}(?=[A-Z])/.exec(core);
  if (sep) {
    core = core.slice(0, sep.index) + '<<' + core.slice(sep.index + sep[0].length).replace(/<{2,90}(?=[A-Z])/g, '<');
  }
  return core.length > len ? null : core.padEnd(len, '<');
}

/** Field-typed look-alike fixes. Letter-only fields (names, issuing state, nationality) map
 *  digits to letters; digit-only fields (dates, check digits) map letters to digits. Document
 *  and optional/personal-number fields are alphanumeric and never touched. Check digits are
 *  never used to choose a substitution. */
const TO_LETTER = { 0: 'O', 1: 'I', 5: 'S', 8: 'B' };
const TO_DIGIT = { O: '0', I: '1', S: '5', B: '8' };
const toLetters = (s) => s.replace(/[0158]/g, (c) => TO_LETTER[c]);
const toDigits = (s) => s.replace(/[OISB]/g, (c) => TO_DIGIT[c]);
/** Per format, per line: [start, end) ranges of letter-only and digit-only fields (names are
 *  fixed before filler repair, in repairLines). */
const TYPED_FIELDS = {
  TD3: [{ letters: [[2, 5]], digits: [] }, { letters: [[10, 13]], digits: [[9, 10], [13, 20], [21, 28], [42, 44]] }],
  TD2: [{ letters: [[2, 5]], digits: [] }, { letters: [[10, 13]], digits: [[9, 10], [13, 20], [21, 28], [35, 36]] }],
  TD1: [{ letters: [[2, 5]], digits: [[14, 15]] }, { letters: [[15, 18]], digits: [[0, 7], [8, 15], [29, 30]] }, { letters: [], digits: [] }]
};
function fixTyped(format, lines) {
  return lines.map((line, i) => {
    const { letters, digits } = TYPED_FIELDS[format][i];
    let out = line;
    for (const [from, to] of letters) out = out.slice(0, from) + toLetters(out.slice(from, to)) + out.slice(to);
    for (const [from, to] of digits) out = out.slice(0, from) + toDigits(out.slice(from, to)) + out.slice(to);
    return out;
  });
}
/** Fixed head + optional field (trailing fillers stripped, re-padded) + fixed tail. */
function repairOptional(line, head, optLen, tail) {
  if (line.length < head + tail) return null;
  const opt = line.slice(head, line.length - tail).replace(/<{1,90}$/, '');
  if (opt.length > optLen) return null;
  return line.slice(0, head) + opt.padEnd(optLen, '<') + line.slice(line.length - tail);
}

function formatOf(l) {
  if (l.length === 3) return 'TD1';
  if (l.length !== 2) return null;
  const [a, b] = l;
  if (a.length === 44 && b.length === 44) return 'TD3';
  if (a.length === 36 && b.length === 36) return 'TD2';
  return a.startsWith('P') || Math.max(a.length, b.length) >= 40 ? 'TD3' : 'TD2';
}
const FORMAT_LEN = { TD1: 30, TD2: 36, TD3: 44 };

function repairLines(l) {
  if (l.length === 3) {
    const [a, b, c] = l;
    if (a.length < 5) return null;
    const a2 = repairOptional(a, 15, 15, 0), b2 = repairOptional(b, 18, 11, 1);
    const c2 = repairName(toLetters(c), 30);
    return a2 && b2 && c2 ? { format: 'TD1', lines: [a2, b2, c2] } : null;
  }
  if (l.length !== 2) return null;
  const [a, b] = l;
  const format = formatOf(l);
  const len = FORMAT_LEN[format];
  if (a.length < 5) return null;
  const name = repairName(toLetters(a.slice(5)), len - 5);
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

/** One pass of the pipeline: filler repair → field-typed fixes → structural guard → parse. */
function attempt(l) {
  const fixed = repairLines(l);
  if (!fixed) return null;
  const lines = fixTyped(fixed.format, fixed.lines);
  if (!structurallySound(fixed.format, lines)) return null;
  const parsed = fixed.format === 'TD1' ? parseTd1(lines) : parseTd3or2(lines, fixed.format, FORMAT_LEN[fixed.format]);
  return { parsed: { ...parsed, repaired: lines.some((x, i) => x !== l[i]) }, key: lines.join('\n') };
}

const MAX_REALIGN = 2;
/** A realigned candidate must carry calendar-plausible dates (MM 01-12, DD 01-31). */
const plausibleDate = (d) => { const m = Number(d.slice(2, 4)), day = Number(d.slice(4, 6)); return m >= 1 && m <= 12 && day >= 1 && day <= 31; };
/** Deletion-only realignment for a line 1-2 characters longer than its format: the observed
 *  vision-model stutter, a character transcribed twice ("74081222"). Only a character equal to
 *  one of its immediate neighbours in the raw line (look-alikes O/0, I/1, S/5, B/8 count as
 *  equal) may be deleted. Every distinct deletion of up
 *  to the excess (never more: extra deletions only add chance collisions) runs through the normal
 *  pipeline with the other lines unchanged; accepted only when EXACTLY ONE distinct result (by
 *  fixed lines) is fully valid. It can only ever yield a valid parse, never a checksum failure. */
function realign(l) {
  const format = formatOf(l);
  if (!format) return null;
  const len = FORMAT_LEN[format];
  const valid = new Map();
  l.forEach((line, i) => {
    if (line.length <= len || line.length > len + MAX_REALIGN) return;
    // Look-alikes count as equal (a stutter can be read as "8B"), so the field-typed fixes cannot
    // turn a non-duplicate deletion into the only valid candidate.
    const same = (x, y) => y !== undefined && (TO_DIGIT[x] ?? x) === (TO_DIGIT[y] ?? y);
    const dup = (k) => same(line[k], line[k - 1]) || same(line[k], line[k + 1]);
    const del = (...ks) => [...line].filter((_, k) => !ks.includes(k)).join('');
    const candidates = new Set();
    for (let x = 0; x < line.length; x++) {
      if (!dup(x)) continue;
      candidates.add(del(x));
      if (line.length - len < 2) continue;
      for (let y = x + 1; y < line.length; y++) if (dup(y)) candidates.add(del(x, y));
    }
    for (const c of candidates) {
      const r = attempt(l.map((x, j) => (j === i ? c : x)));
      if (r && r.parsed.valid && r.parsed.format === format) valid.set(r.key, r.parsed);
    }
  });
  if (valid.size !== 1) return null;
  // Checked after uniqueness, so an implausible candidate still counts towards ambiguity.
  const [only] = valid.values();
  return plausibleDate(only.dateOfBirth) && plausibleDate(only.expiryDate) ? only : null;
}

/** Parse an MRZ. Tolerates miscounted '<' fillers, look-alike characters in letter-only and
 *  digit-only fields (repaired: true when any line was adjusted) and, when the normal path is not
 *  structurally an MRZ, a line with 1-2 duplicated characters (realigned: true, only when exactly
 *  one realignment is fully valid); returns null for anything that is not structurally an MRZ. */
export function parseMrz(input) {
  const l = normalize(input);
  if (l.some(x => x.length > MAX_LINE || !LINE_CHARS.test(x))) return null;
  const base = attempt(l);
  // A structurally sound result (valid or failing a check) is final: realigning a sound failure
  // could turn a correct-length forgery read with one extra filler into a valid parse.
  // A repaired result must also carry calendar-plausible dates: filler repair on an overlong line
  // can shift digits into a checksum-valid but impossible date (e.g. expiry month 20).
  const plausible = (p) => plausibleDate(p.dateOfBirth) && plausibleDate(p.expiryDate);
  if (base && (!base.parsed.repaired || plausible(base.parsed))) return base.parsed;
  const realigned = realign(l);
  return realigned ? { ...realigned, repaired: true, realigned: true } : null;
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
