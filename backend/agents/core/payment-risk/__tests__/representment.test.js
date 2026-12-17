// Plan P3 rulings 5, 6: the manual packet is built from available facts only and passes the check; the check rejects every
// invented-fact shape (uncited, unknown or unavailable fact, invented number, a delivery / refund / CVV / AVS / 3-D Secure
// claim without its fact, identifiers, schema drift); strength counts cited favorable facts only.
import { describe, it, expect } from 'vitest';
import { FACT_KINDS, CATEGORY_TEMPLATES, manualPacket, checkPacket, citedFactIds, evidenceStrength, isFavorable, sanitizePacket, validateEvidenceWeights, claimTextFor } from '../representment.js';
import { REASON_CATEGORIES } from '../disputes.js';
import { withCheckDigit } from './helpers/luhn.js';
import { findPanLike } from '../pan-guard.js';

const PAN = withCheckDigit('4' + '1'.repeat(14)).replace(/(\d{4})(?=\d)/g, '$1 ');   // spaced, built at runtime
const VALUES = { three_ds: ['challenge_passed', true], liability_shift: [true, true], cvv_result: ['match', true], avs_country: ['match', true], device_continuity: [3, true], shipping_continuity: [2, true], prior_undisputed: [4, true], account_age: [342, true], delivery: ['unavailable', false], item_class: ['low', true], refund_processed: [12.5, true], amount: [49.99, true], order_date: ['2026-12-10', true] };
const facts = (over = {}) => FACT_KINDS.map((kind, i) => { const [value, available] = over[kind] ?? VALUES[kind]; return { id: `F${i + 1}`, kind, field: `x.${kind}`, value, available }; });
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
