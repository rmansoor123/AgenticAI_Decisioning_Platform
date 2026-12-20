import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { escapeHtml, toGraphData, benchmarkRows, METRIC_COLUMNS, campaignClosedText, infraText, pct, usd, INFRA_KIND_LABEL, patternRows, thresholdBadge, thresholdClass, reportLabel, fairnessSubject, fairnessDims } from '../../../../src/components/payments/intelligence/intelligenceFormat.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/payments/intelligence/CampaignGraph.jsx', 'components/payments/intelligence/IntelligenceCard.jsx', 'pages/payments/Campaigns.jsx', 'pages/payments/PaymentsBenchmark.jsx'];

describe('payments intelligence UI helpers (R8)', () => {
  it('escapes tooltip labels and builds graph data from prefixes only', () => {
    expect(escapeHtml('<b>&"\'')).toBe('&lt;b&gt;&amp;&quot;&#39;');
    const g = toGraphData({ nodes: [{ id: 'pia_aaaaaaaaaaaa', kind: 'account' }, { id: 'pis_bbbbbbbbbbbb', kind: 'shipping' }], links: [{ member: 'pia_aaaaaaaaaaaa', infra: 'pis_bbbbbbbbbbbb' }] });
    expect(g.nodes).toHaveLength(2);
    expect(g.links).toEqual([{ source: 'pia_aaaaaaaaaaaa', target: 'pis_bbbbbbbbbbbb' }]);
    expect(toGraphData(null)).toEqual({ nodes: [], links: [] });
  });
  it('formats rows for every stored configuration and flags unverified thresholds', () => {
    const rows = benchmarkRows([{ config: 'rules', metrics: { fraudBlockedUsd: { total: 1234.5 }, threeDsPer1000Legit: { all: 50.7 }, falseDeclines: { count: 3, per1000: 1.2 }, chargebackRate: { rate: 0.0123 }, disputeWinRate: { rate: 0.31 } } }]);
    expect(rows[0].config).toBe('rules');
    expect(rows[0].cells).toHaveLength(METRIC_COLUMNS.length);
    expect(rows[0].cells[0]).toBe('$1,234.50');
    expect(pct(0.0123)).toBe('1.23%');
    expect(usd(1234.5)).toBe('$1,234.50');
    expect(pct(null)).toBe('—');
    expect(campaignClosedText({ status: 'CLOSED', closedReason: 'superseded', supersededBy: 'PCX-ABCDEFGHIJKLMNOP' })).toMatch(/superseded/);
    expect(infraText({ kind: 'shipping', prefix: 'pis_aaaaaaaaaaaa' })).toBe(`${INFRA_KIND_LABEL.shipping} pis_aaaaaaaaaaaa…`);
    expect(thresholdBadge({ verification: 'unverified' })).toBe('unverified');
    expect(thresholdBadge({ verification: null })).toBe('unverified');
    expect(thresholdBadge({ verification: 'verified' })).toBe('verified');
  });
  it('pattern rows give rate and label counts per configuration; missing cells are dashes', () => {
    const reports = [{ config: 'rules', metrics: { detectionByPattern: { card_testing: { labels: 6, detected: 3, rate: 0.5 } } } }, { config: 'rules_model', metrics: {} }];
    const rows = patternRows(reports);
    expect(rows).toEqual([{ pattern: 'card_testing', cells: ['50.00% (3/6)', '—'] }]);
    expect(patternRows([])).toEqual([]);
  });
  it('report labels: held-out only when heldOut is true; calibration only for the calibration key', () => {
    expect(reportLabel({ heldOut: true }, 'benchmark').text).toBe('held-out');
    expect(reportLabel({ heldOut: true }, 'evaluation', 'held_out').text).toBe('held-out');
    expect(reportLabel({ heldOut: false }, 'benchmark').text).toBe('not held-out');
    expect(reportLabel({}, 'evaluation', 'held_out').text).toBe('not held-out');
    expect(reportLabel({ heldOut: false }, 'evaluation', 'calibration').text).toMatch(/^calibration/);
    expect(thresholdClass({ verification: 'verified' })).not.toMatch(/red/);
    expect(thresholdClass({ verification: 'unverified' })).toMatch(/red/);
  });
  it('fairness subject and dimensions (A29)', () => {
    expect(fairnessSubject({ scope: 'payments', totals: { buyers: '10-19', sellers: '10-19' } })).toEqual({ label: 'buyers', count: '10-19', title: 'Buyers' });
    expect(fairnessSubject({ scope: 'marketplace', totals: { sellers: '5-9' } })).toEqual({ label: 'sellers', count: '5-9', title: 'Sellers' });
    expect(fairnessSubject({ totals: { sellers: '1' } }).label).toBe('sellers');
    expect(fairnessSubject({ scope: 'payments', totals: { sellers: '7' } }).count).toBe('7');
    expect(fairnessSubject({ subjectLabel: 'buyers', totals: { buyers: '3' } }).title).toBe('Buyers');
    expect(fairnessSubject(null).label).toBe('sellers');
    const defaults = ['language', 'country', 'account_age'];
    expect(fairnessDims({ dimensions: { country: {}, card_type: {} } }, 'country', defaults)).toEqual({ dims: ['country', 'card_type'], shown: 'country' });
    expect(fairnessDims({ dimensions: { card_type: {} } }, 'country', defaults)).toEqual({ dims: ['card_type'], shown: 'card_type' });
    expect(fairnessDims(null, 'country', defaults)).toEqual({ dims: defaults, shown: 'country' });
  });
  it('pages: no dangerouslySetInnerHTML, no p-6 wrapper, requests through paymentsRequest, tooltips escaped', () => {
    for (const f of FILES) {
      const t = read(f);
      expect(t.length, f).toBeGreaterThan(100);
      expect(t, f).not.toMatch(/dangerouslySetInnerHTML/);
      expect(t, f).not.toMatch(/className="p-6/);
      expect(t, f).not.toMatch(/fetch\(/);
    }
    expect(read('components/payments/intelligence/CampaignGraph.jsx')).toMatch(/escapeHtml/);
    expect(read('pages/payments/Campaigns.jsx')).toMatch(/paymentsRequest/);
    expect(read('pages/payments/PaymentsBenchmark.jsx')).toMatch(/paymentsRequest/);
    expect(read('pages/payments/PaymentsBenchmark.jsx')).toMatch(/held-out/i);
    expect(read('pages/payments/PaymentsBenchmark.jsx')).toMatch(/not yet run/i);
    expect(read('App.jsx')).toMatch(/\/payments\/campaigns/);
    expect(read('App.jsx')).toMatch(/\/payments\/benchmark/);
    expect(read('components/Layout.jsx')).toMatch(/\/payments\/benchmark/);
    expect(read('components/trust-safety/governance/FairnessCard.jsx')).toMatch(/card_type: 'Card type'/);
  });
});
