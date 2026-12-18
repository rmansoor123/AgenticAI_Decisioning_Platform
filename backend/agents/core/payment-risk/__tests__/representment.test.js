// Plan P3 rulings 5, 6: the manual packet is built from available facts only and passes the check; the check rejects every
// invented-fact shape (uncited, unknown or unavailable fact, invented number, a delivery / refund / CVV / AVS / 3-D Secure
// claim without its fact, identifiers, schema drift); strength counts cited favorable facts only.
import { describe, it, expect } from 'vitest';
import { FACT_KINDS, CATEGORY_TEMPLATES, manualPacket as manualPacketWith, checkPacket as checkPacketWith, citedFactIds, evidenceStrength, isFavorable, sanitizePacket, validateEvidenceWeights, validateValuePhrases, claimTextFor } from '../representment.js';
import { REASON_CATEGORIES } from '../disputes.js';
import { withCheckDigit } from './helpers/luhn.js';
import { findPanLike } from '../pan-guard.js';

const PAN = withCheckDigit('4' + '1'.repeat(14)).replace(/(\d{4})(?=\d)/g, '$1 ');   // spaced, built at runtime
const VALUES = { three_ds: ['challenge_passed', true], liability_shift: [true, true], cvv_result: ['match', true], avs_country: ['match', true], device_continuity: [3, true], shipping_continuity: [2, true], prior_undisputed: [4, true], account_age: [342, true], delivery: ['unavailable', false], item_class: ['low', true], refund_processed: [12.5, true], amount: [49.99, true], order_date: ['2026-12-10', true] };
const facts = (over = {}) => FACT_KINDS.map((kind, i) => { const [value, available] = over[kind] ?? VALUES[kind]; return { id: `F${i + 1}`, kind, field: `x.${kind}`, value, available }; });
// The value-phrase table (fix round 1, ruling I3): a fixture of the committed config's shape (services config is not imported by core tests).
const PHRASES = validateValuePhrases({
  three_ds: { not_attempted: ['not attempted'], frictionless: ['frictionless'], challenge_passed: ['challenge passed'], challenge_failed: ['challenge failed'], abandoned: ['abandoned'] },
  liability_shift: { true: ['liability shifted to the issuer', 'liability shift applies'], false: ['liability not shifted to the issuer', 'no liability shift', 'liability did not shift'] },
  cvv_result: { match: ['CVV check: match', 'CVV matched', 'CVV match'], mismatch: ['CVV check: mismatch', 'CVV mismatch', 'CVV did not match'] },
  avs_country: { match: ['billing country matches the card issuing country', 'AVS match'], mismatch: ['billing country differs from the card issuing country', 'AVS mismatch'] },
  delivery: { digital_goods: ['digital goods'], unavailable: ['no proof of delivery', 'delivery proof unavailable'] }
});
const checkPacket = (p, fs) => checkPacketWith(p, fs, { phrases: PHRASES });
const manualPacket = (fs, c) => manualPacketWith(fs, c, { phrases: PHRASES });
const F = Object.fromEntries(facts().map(f => [f.kind, f.id]));
const one = (text, cites) => ({ sections: [{ heading: 'Order', claims: [{ text, cites }] }] });
const WEIGHTS = { fraud: { three_ds: 3, liability_shift: 2, cvv_result: 1, avs_country: 1, device_continuity: 2, shipping_continuity: 1, prior_undisputed: 2, account_age: 1 }, not_received: { delivery: 4, device_continuity: 1, prior_undisputed: 1, shipping_continuity: 1 }, not_as_described: { prior_undisputed: 2, device_continuity: 1, account_age: 1 }, credit_not_processed: { refund_processed: 5, prior_undisputed: 1 } };

describe('manual packet', () => {
  it.each(REASON_CATEGORIES)('%s: every claim cites one available fact and the packet passes the check', (category) => {
    const p = manualPacket(facts(), category);
    expect(checkPacket(p, facts())).toEqual({ ok: true, codes: [], claims: expect.any(Array) });
    for (const s of p.sections) for (const c of s.claims) expect(c.cites).toHaveLength(1);
    expect(p.sections.map(s => s.heading)).toEqual(CATEGORY_TEMPLATES[category].map(s => s.heading).filter(h => !(h === 'Delivery')));
  });
  it('never cites an unavailable fact (delivery proof for physical goods); digital goods cite the delivery fact', () => {
    expect(citedFactIds(manualPacket(facts(), 'not_received'))).not.toContain(F.delivery);
    const digital = facts({ delivery: ['digital_goods', true] });
    expect(citedFactIds(manualPacket(digital, 'not_received'))).toContain(F.delivery);
    expect(checkPacket(manualPacket(digital, 'not_received'), digital).ok).toBe(true);
  });
  it('claim texts carry only their fact value', () => {
    expect(claimTextFor({ kind: 'amount', value: 49.99 })).toBe('Order amount: $49.99.');
    expect(claimTextFor({ kind: 'device_continuity', value: 1 })).toBe('1 earlier approved order from the same device.');
    expect(claimTextFor({ kind: 'refund_processed', value: 12.5 })).toBe('Refund already processed: $12.50.');
  });
});

describe('checkPacket rejects invented facts', () => {
  it.each([
    ['an uncited claim', one('The order looks legitimate.', []), 'uncited_claim'],
    ['an unknown fact id', one('Order amount: $49.99.', ['F99']), 'unknown_fact'],
    ['a cited unavailable fact', one('Proof of delivery is attached.', [F.delivery]), 'cites_unavailable_fact'],
    ['an invented number', one('The customer ordered 7 times before.', [F.prior_undisputed]), 'invented_number'],
    ['an invented amount', one('Order amount: $99.00.', [F.amount]), 'invented_number'],
    ['invented delivery proof', one('The parcel was delivered with tracking and a signature.', [F.amount]), 'unsupported_delivery_claim'],
    ['an invented refund', one('A refund was issued to the cardholder.', [F.amount]), 'unsupported_refund_claim'],
    ['an invented CVV result', one('The CVV matched.', [F.amount]), 'unsupported_cvv_claim'],
    ['an invented AVS result', one('The billing address matched (AVS).', [F.amount]), 'unsupported_avs_claim'],
    ['an invented authentication', one('The cardholder was authenticated with 3-D Secure.', [F.amount]), 'unsupported_authentication_claim'],
    ['an invented liability shift', one('Liability sits with the issuer.', [F.amount]), 'unsupported_liability_claim'],
    ['an order id', one('Order CHK-TEST-000001 was approved.', [F.amount]), 'identity_in_text'],
    ['an account id', one('Account BYR-ABCDEFGHIJ placed it.', [F.amount]), 'identity_in_text'],
    ['an e-mail address', one('Contact cardholder at someone@example.test.', [F.amount]), 'identity_in_text'],
    ['a PAN-like run', one(`Card ${PAN} was used.`, [F.amount]), 'identity_in_text']
  ])('%s', (_n, packet, code) => {
    const r = checkPacket(packet, facts());
    expect(r.ok).toBe(false);
    expect(r.codes).toContain(code);
  });
  it.each([
    ['an extra top-level key', { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount] }] }], confidence: 0.9 }],
    ['an extra claim key', { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount], source: 'llm' }] }] }],
    ['no sections', { sections: [] }],
    ['seven sections', { sections: Array.from({ length: 7 }, () => ({ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount] }] })) }],
    ['a claim over 300 characters', one('a'.repeat(301), [F.amount])],
    ['not an object', 'sections']
  ])('schema: %s', (_n, packet) => {
    expect(checkPacket(packet, facts()).codes).toContain('schema_invalid');
  });
  it('headings carry no digits; the 3-D Secure phrase is not a number; equal numbers in other forms are accepted', () => {
    expect(checkPacket({ sections: [{ heading: 'Order 1', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount] }] }] }, facts()).codes).toEqual(['heading_has_number']);
    expect(checkPacket(one('3-D Secure result: challenge passed.', [F.three_ds]), facts()).ok).toBe(true);
    expect(checkPacket(one('Refund already processed: $12.50 on 2026-12-10.', [F.refund_processed, F.order_date]), facts()).ok).toBe(true);
  });
});

// Fix round 1 (review I1-I4, controller rulings): the review's probe strings, each accepted before the fix.
describe('checkPacket fix round 1: no invented fact through Unicode, dates, contradictions or topic synonyms', () => {
  const BAD = facts({ three_ds: ['challenge_failed', true], liability_shift: [false, true], avs_country: ['mismatch', true], device_continuity: [0, true], shipping_continuity: [0, true], prior_undisputed: [0, true], account_age: [3, true] });
  const B = Object.fromEntries(BAD.map(f => [f.kind, f.id]));
  const rejects = (packet, code, fs = BAD) => { const r = checkPacket(packet, fs); expect(r.ok).toBe(false); expect(r.codes).toContain(code); };
  it.each([
    ['full-width digit (NFKC to 7: invented)', 'The buyer placed \uff17 earlier orders.', 'invented_number'],
    ['Arabic-Indic digit', '\u0667 earlier orders', 'non_ascii_text'],
    ['zero-width inside CVV', 'The C\u200bVV matched.', 'non_ascii_text'],
    ['zero-width inside delivered', 'The parcel was deli\u200bvered.', 'non_ascii_text'],
    ['Cyrillic e in refund', 'A r\u0435fund was issued.', 'non_ascii_text'],
    ['zero-width inside an order id', 'Order C\u200bHK-TEST-ABCDEF placed.', 'non_ascii_text'],
    ['en-dash account id', 'Account BYR\u2013ABCDEFGHIJ', 'non_ascii_text'],
    ['full-width account id (NFKC to BYR-)', 'Account \uff22\uff39\uff32-ABCDEFGHIJ placed it.', 'identity_in_text'],
    ['full-width at sign (NFKC to @)', 'Contact someone\uff20example.test.', 'identity_in_text'],
    ['zero-width inside a device key', 'Device d\u200bvk_abcdef.', 'non_ascii_text'],
    ['IPv6 address', 'From ::ffff:ab:cd host.', 'identity_in_text']
  ])('I1 %s', (_n, text, code) => rejects(one(text, [B.amount]), code));
  it('I1 a non-ASCII heading is rejected too', () => rejects({ sections: [{ heading: 'Or\u200bder', claims: [{ text: 'Order amount: $49.99.', cites: [B.amount] }] }] }, 'non_ascii_text'));
  it.each([
    ['a count borrowed from the order date', '12 earlier approved orders with no dispute.', ['order_date']],
    ['an age borrowed from the order date', 'Account age at the time of the order: 10 days.', ['order_date']],
    ['a different date', 'Order date: 2026-12-11.', ['order_date']],
    ['a date with no date fact cited', 'Refund already processed: $12.50 on 2026-12-10.', ['refund_processed']]
  ])('I2 %s', (_n, text, kinds) => rejects(one(text, kinds.map(k => B[k])), 'invented_number'));
  it('I2 the whole cited date token is accepted', () => {
    expect(checkPacket(one('Order date: 2026-12-10.', [B.order_date]), BAD).ok).toBe(true);
  });
  it.each([
    ['3-D Secure passed vs failed', '3-D Secure result: challenge passed.', 'three_ds'],
    ['liability shifted vs not', 'Liability shifted to the issuer: yes.', 'liability_shift'],
    ['AVS matched vs mismatch', 'The billing address matched (AVS).', 'avs_country'],
    ['both values stated', '3-D Secure result: challenge failed, then challenge passed.', 'three_ds']
  ])('I3 %s', (_n, text, kind) => rejects(one(text, [B[kind]]), 'contradicts_fact'));
  it('I3 a value phrase without its fact is an unsupported claim; the stated cited value passes', () => {
    rejects(one('The challenge passed.', [B.amount]), 'unsupported_authentication_claim');
    expect(checkPacket(one('3-D Secure result: challenge failed.', [B.three_ds]), BAD).ok).toBe(true);
    expect(checkPacket(one('AVS (country level): billing country differs from the card issuing country.', [B.avs_country]), BAD).ok).toBe(true);
  });
  it.each([
    ['All deliveries were completed.', 'unsupported_delivery_claim'],
    ['Proof of delivering the parcel was kept.', 'unsupported_delivery_claim'],
    ['The order is refundable.', 'unsupported_refund_claim'],
    ['We are refunding nothing.', 'unsupported_refund_claim'],
    ['Signatures were collected.', 'unsupported_delivery_claim'],
    ['Liabilities rest with the issuer.', 'unsupported_liability_claim'],
    ['The item was shipped by courier and the cardholder confirmed receipt.', 'unsupported_delivery_claim'],
    ['Tracking shows it arrived.', 'unsupported_delivery_claim'],
    ['Address verification passed; zip code matched.', 'unsupported_avs_claim'],
    ['The postal code matched.', 'unsupported_avs_claim'],
    ['Many earlier orders came from the same trusted device and address.', 'unsupported_device_claim'],
    ['Many earlier orders came from the same trusted device and address.', 'unsupported_history_claim'],
    ['The customer has never disputed an order and is a long-time account holder.', 'unsupported_history_claim'],
    ['No chargebacks were filed on previous orders.', 'unsupported_history_claim']
  ])('I4 %s -> %s', (text, code) => rejects(one(text, [B.amount]), code));
  it('I4 headings are topic-checked against the section\'s cited facts', () => {
    const r = checkPacket({ sections: [{ heading: 'Delivered with tracking and signature; refund issued', claims: [{ text: 'Order amount: $49.99.', cites: [B.amount] }] }] }, BAD);
    expect(r.codes).toEqual(expect.arrayContaining(['unsupported_delivery_claim', 'unsupported_refund_claim']));
    expect(checkPacket({ sections: [{ heading: 'Refund', claims: [{ text: 'Refund already processed: $12.50.', cites: [B.refund_processed] }] }] }, BAD).ok).toBe(true);
  });
  const NO_ISSUER = facts({ three_ds: [null, false], liability_shift: [null, false], cvv_result: [null, false] });
  const DIGITAL = facts({ delivery: ['digital_goods', true] });
  it.each(REASON_CATEGORIES.flatMap(c => [[c, 'favorable', facts()], [c, 'unfavorable', BAD], [c, 'no issuer result', NO_ISSUER], [c, 'digital goods', DIGITAL]]))('the %s manual packet (%s facts) passes its own check', (category, _n, fs) => {
    expect(checkPacket(manualPacket(fs, category), fs)).toEqual({ ok: true, codes: [], claims: expect.any(Array) });
  });
  it('a check without the phrase table is refused (fail closed)', () => {
    expect(() => checkPacketWith(one('Order amount: $49.99.', [B.amount]), BAD)).toThrow(expect.objectContaining({ code: 'value_phrases_required' }));
  });
  it('the phrase table is validated: every value covered, no phrase of one value inside another\'s, no digits', () => {
    const bad = (over) => () => validateValuePhrases({ ...PHRASES, ...over });
    expect(bad({ three_ds: { ...PHRASES.three_ds, abandoned: undefined } })).toThrow(expect.objectContaining({ code: 'value_phrases_invalid' }));
    expect(bad({ cvv_result: { match: ['match'], mismatch: ['no match'] } })).toThrow(expect.objectContaining({ code: 'value_phrases_invalid' }));
    expect(bad({ delivery: { digital_goods: ['digital 2 goods'], unavailable: ['none'] } })).toThrow(expect.objectContaining({ code: 'value_phrases_invalid' }));
  });
  it('sanitizePacket normalises before redacting (zero-width and full-width identifiers)', () => {
    const out = sanitizePacket({ sections: [{ heading: 'Order', claims: [{ text: 'C\u200bHK-TEST-ABCDEF; mail a\uff20b.test', cites: ['F1'] }] }] }).sections[0].claims[0].text;
    expect(out).not.toMatch(/CHK|ABCDEF|a@b|b\.test/);
    expect(out).toMatch(/^[\x20-\x7E]*$/);
  });
});

describe('evidence strength', () => {
  it('counts cited, available, favorable facts of the category, once per kind', () => {
    const fs = facts();
    expect(evidenceStrength({ facts: fs, citedIds: [], category: 'fraud', weights: WEIGHTS })).toBe(0);
    expect(evidenceStrength({ facts: fs, citedIds: [F.three_ds], category: 'fraud', weights: WEIGHTS })).toBe(0.2308);
    expect(evidenceStrength({ facts: fs, citedIds: citedFactIds(manualPacket(fs, 'fraud')), category: 'fraud', weights: WEIGHTS })).toBe(1);
    const weak = facts({ three_ds: ['not_attempted', true], liability_shift: [false, true], device_continuity: [0, true], prior_undisputed: [1, true], account_age: [3, true] });
    expect(evidenceStrength({ facts: weak, citedIds: citedFactIds(manualPacket(weak, 'fraud')), category: 'fraud', weights: WEIGHTS })).toBe(0.2308);   // cvv + avs + shipping = 3 of 13
    expect(evidenceStrength({ facts: fs, citedIds: [F.amount], category: 'fraud', weights: WEIGHTS })).toBe(0);
    expect(isFavorable({ kind: 'delivery', value: 'unavailable', available: false })).toBe(false);
  });
  it('weights validation', () => {
    expect(() => validateEvidenceWeights({ version: 'v', weights: { ...WEIGHTS, fraud: { teleport: 1 } } })).toThrow(expect.objectContaining({ code: 'evidence_weights_invalid' }));
    expect(() => validateEvidenceWeights({ version: 'v', weights: { fraud: WEIGHTS.fraud } })).toThrow(expect.objectContaining({ code: 'evidence_weights_invalid' }));
    expect(validateEvidenceWeights({ version: 'dispute-evidence-test', weights: WEIGHTS }).weights.fraud.three_ds).toBe(3);
  });
  it('sanitizePacket keeps the schema shape, bounds strings and redacts identifiers', () => {
    const s = sanitizePacket({ sections: [{ heading: 'Order', claims: [{ text: 'See CHK-TEST-000001 ' + 'x'.repeat(400), cites: ['F1', 7, 'F2'], extra: 1 }], note: 'x' }], confidence: 1 });
    expect(Object.keys(s)).toEqual(['sections']);
    expect(Object.keys(s.sections[0])).toEqual(['heading', 'claims']);
    expect(s.sections[0].claims[0].text.length).toBeLessThanOrEqual(300);
    expect(s.sections[0].claims[0].text).not.toMatch(/CHK-/);
    expect(s.sections[0].claims[0].cites).toEqual(['F1', 'F2']);
    expect(sanitizePacket('nope')).toBeNull();
  });
  it('sanitizePacket redacts the whole identifier token, e-mail address, IP address and PAN-like run (not only the prefix)', () => {
    const text = `Account BYR-ABCDEFGHIJ, token ctok_abcdefghabcdefgh, mail someone@example.test, ip 100.72.1.9, card ${PAN}.`;
    const out = sanitizePacket({ sections: [{ heading: 'Order', claims: [{ text, cites: ['F1'] }] }] }).sections[0].claims[0].text;
    for (const leaked of ['ABCDEFGHIJ', 'abcdefgh', 'someone', 'example.test', '100.72', PAN.slice(0, 9)]) expect(out).not.toContain(leaked);
    expect(findPanLike(out)).toBeNull();
    expect(out).toMatch(/^Account \[redacted\], token \[redacted\], mail \[redacted\], ip \[redacted\], card \[redacted\]\.$/);
  });
});
