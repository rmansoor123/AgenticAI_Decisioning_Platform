// backend/services/payments/__tests__/ui-payments-format.test.js — R8: pure UI helpers; static checks on the pages.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { BAND_CLASS, fmtUsd, paymentsBinBand, issuerText, shippingText, checkoutsQuery, THREE_DS_LABELS, errorText, POLICY_LABELS, OUTCOME_LABELS, CARRIER_LABELS, policyShort, actionsText, agentText, AMOUNT_CARRIER_LABELS, platformAtRisk, carrierAmountsText } from '../../../../src/components/payments/paymentsFormat.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/payments/PaymentsStatusCard.jsx', 'components/payments/PaymentsScoresCard.jsx', 'components/payments/IssuerOutcomesCard.jsx', 'components/payments/CheckoutsTable.jsx', 'pages/payments/PaymentsOverview.jsx', 'pages/payments/Checkouts.jsx', 'components/payments/PreventionCard.jsx'];

describe('payments UI helpers', () => {
  it('colours all four bands and histogram bins by the reported bounds', () => {
    expect(Object.keys(BAND_CLASS)).toEqual(['low', 'grey', 'high', 'critical']);
    const b = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
    const bin = (from) => ({ from, to: from === 90 ? 100 : from + 9 });
    expect([0, 20, 30, 50, 60, 80, 90].map(f => paymentsBinBand(bin(f), b))).toEqual(['low', 'low', 'grey', 'grey', 'high', 'high', 'critical']);
    expect(paymentsBinBand(bin(10), null)).toBeNull();
  });
  it('formats money, issuer results, 3-D Secure and shipping', () => {
    expect(fmtUsd(1234.5)).toBe('$1,234.50');
    expect(fmtUsd(null)).toBe('—');
    expect(issuerText({ decision: 'declined', responseCode: '14' })).toBe('declined (14)');
    expect(issuerText({ decision: 'not_authorized', responseCode: null })).toBe('not authorized');
    expect(issuerText(null)).toBe('pending');
    expect(THREE_DS_LABELS.challenge_failed).toBe('challenge failed');
    expect(shippingText({ shipping: 'cross_border', billingCountry: 'US', shippingCountry: 'DE' })).toBe('US → DE (cross-border)');
    expect(shippingText({ shipping: 'none', billingCountry: 'US', shippingCountry: 'US' })).toBe('US (billing address)');
  });
  it('renders an unknown shipping kind as unknown and points a rejected token to the Review Queue', () => {
    expect(shippingText({ shipping: null, billingCountry: 'US', shippingCountry: null })).toBe('unknown');
    expect(shippingText({ shipping: 'same_country', billingCountry: 'US', shippingCountry: 'US' })).toBe('US (other address)');
    expect(errorText({ status: 403, message: 'Forbidden' })).toMatch(/Review Queue/);
    expect(errorText({ status: 401, adminRequired: true, message: 'x' })).toMatch(/Review Queue/);
    expect(errorText({ status: 500, message: 'boom' })).toBe('boom');
  });
  it('builds only documented query strings', () => {
    expect(checkoutsQuery({ hours: 24, band: 'high', limit: 50, offset: 0 })).toBe('?hours=24&band=high&limit=50&offset=0');
    expect(checkoutsQuery({ hours: 24, band: 'all', limit: 50, offset: 100 })).toBe('?hours=24&limit=50&offset=100');
  });
});

describe('payments pages (static)', () => {
  it('render text as React children only and never read card or address identifiers', () => {
    for (const f of FILES) {
      const src = read(f);
      expect(src, f).not.toMatch(/dangerouslySetInnerHTML/);
      expect(src, f).not.toMatch(/cardToken|cardFingerprint|billingHash|shippingHash|deviceKey|ipKey|keyId|\bbin\b/);
    }
  });
  it('the Overview offers exactly the API snap windows', () => {
    expect(read('pages/payments/PaymentsOverview.jsx')).toMatch(/\[\[1, '1 h'\], \[6, '6 h'\], \[24, '24 h'\], \[168, '7 d'\], \[720, '30 d'\]\]/);
  });
  it('the Checkouts page asks for the admin token before any request; the sidebar and routes exist', () => {
    expect(read('components/payments/CheckoutsTable.jsx')).toMatch(/hasAdminToken\(\)/);
    const layout = read('components/Layout.jsx');
    const ts = layout.slice(layout.indexOf("name: 'Trust & Safety'"), layout.indexOf("name: 'AI Training Lab'"));
    expect(ts).toContain("{ name: 'Payments Overview', href: '/payments' }");
    expect(ts).toContain("{ name: 'Payment Checkouts', href: '/payments/checkouts' }");
    const app = read('App.jsx');
    expect(app).toContain('<Route path="/payments" element={<PaymentsOverview />} />');
    expect(app).toContain('<Route path="/payments/checkouts" element={<Checkouts />} />');
  });
});

describe('prevention UI helpers (plan P2 ruling 21)', () => {
  it('labels cover the four policies, four outcomes and four carriers', () => {
    expect(Object.keys(POLICY_LABELS)).toEqual(['TS-PAY-3DS', 'TS-PAY-DECLINE', 'TS-PAY-VELOCITY-HOLD', 'TS-PAY-REVIEW']);
    expect(Object.keys(OUTCOME_LABELS)).toEqual(['would_have', 'flagged', 'review_queued', 'executed']);
    expect(Object.keys(CARRIER_LABELS)).toEqual(['issuer', 'merchant', 'none', 'pending']);
    expect(policyShort('TS-PAY-VELOCITY-HOLD')).toBe('hold');
    expect(policyShort('TS-OTHER')).toBe('TS-OTHER');
  });
  it('actionsText and agentText', () => {
    expect(actionsText(null)).toBe('—');
    expect(actionsText([])).toBe('none');
    expect(actionsText([{ policyId: 'TS-PAY-3DS', outcome: 'would_have', carrier: 'issuer' }, { policyId: 'TS-PAY-VELOCITY-HOLD', outcome: 'executed', carrier: 'pending', holds: [{ kind: 'device' }] }])).toBe('3DS would have (issuer) · hold executed (pending, device)');
    expect(agentText(null)).toBe('—');
    expect(agentText({ status: 'done', verdict: 'BLOCK', band: 'high', raised: true })).toBe('BLOCK → high');
    expect(agentText({ status: 'done', verdict: 'CHALLENGE', band: 'grey', raised: false })).toBe('CHALLENGE');
    expect(agentText({ status: 'done', verdict: 'BLOCK', escalated: true, band: 'grey', raised: false })).toBe('BLOCK (escalated, not raised)');
    expect(agentText({ status: 'skipped' })).toBe('skipped');
    expect(agentText({ status: 'failed' })).toBe('failed');
    expect(agentText({ status: 'timeout' })).toBe('timeout');
    expect(agentText({})).toBe('unknown');
    expect(agentText({ status: 'done', verdict: 'BLOCK', band: null, raised: true })).toBe('BLOCK → —');
    expect(agentText({ status: 'done', verdict: 'BLOCK', raised: true })).not.toMatch(/null|undefined/);
    expect(actionsText([{ policyId: 'TS-PAY-VELOCITY-HOLD', outcome: 'would_have', carrier: 'issuer', holds: [{ kind: 'bin' }] }])).toBe('hold would have (issuer, BIN)');
  });
  it('the Overview renders the prevention card with the A18 subtitle; the Checkouts table has Actions and Agent columns', () => {
    expect(read('pages/payments/PaymentsOverview.jsx')).toMatch(/<PreventionCard data=\{data\} error=\{error\} \/>/);
    expect(read('pages/payments/PaymentsOverview.jsx')).toContain('P2 adds checkout-friction policies in shadow: would-have records only.');
    const table = read('components/payments/CheckoutsTable.jsx');
    expect(table).toMatch(/<th>Actions<\/th><th>Agent<\/th>/);
    expect(read('components/payments/PreventionCard.jsx')).toMatch(/shadow/i);
  });
});

describe('amount at risk by carrier (final fix M1)', () => {
  it('the headline is the platform-carried (merchant) amount; the split names every carrier in a fixed order', () => {
    const by = { issuer: 20.5, merchant: 100, none: 7, pending: 3, mixed: 0 };
    expect(platformAtRisk(by)).toBe('$100.00');
    expect(platformAtRisk(null)).toBe('—');
    expect(Object.keys(AMOUNT_CARRIER_LABELS)).toEqual(['merchant', 'issuer', 'none', 'pending', 'mixed']);
    expect(carrierAmountsText(by)).toBe('platform (merchant of record) $100.00 · issuer (3-D Secure shift) $20.50 · none (not authorised) $7.00 · awaiting issuer $3.00');
    expect(carrierAmountsText({ merchant: 0, issuer: 0 })).toBe('none');
    expect(carrierAmountsText(undefined)).toBe('—');
  });
  it('the Prevention card labels its headline tile as platform-carried and shows the split', () => {
    const src = readFileSync(new URL('../../../../src/components/payments/PreventionCard.jsx', import.meta.url), 'utf8');
    expect(src).toContain('label="Platform-carried amount at risk" value={platformAtRisk(p.amountAtRiskByCarrierUsd)}');
    expect(src).toContain('carrierAmountsText(p.amountAtRiskByCarrierUsd)');
    expect(src).not.toMatch(/label="Amount at risk"/);
  });
});
