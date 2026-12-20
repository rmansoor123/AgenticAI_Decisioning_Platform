// backend/services/payments/governance/coverage-payments.js — payments policies and controls mapped to the framework catalogue
// (plan P4 ruling 21; R6). Tuple: [frameworkKey, itemId, 'covers' | 'partial', note]. PCI DSS and card-network identifiers are
// unverified unless the catalogue says otherwise (no source for either is in the repository); NIST AI RMF ids are the
// catalogue's verified ones (frameworks.js).
const C = 'pci_dss', N = 'card_network_rules', R = 'nist_ai_rmf';
const map = (kind, id, items) => ({ subject: { kind, id }, items });

export const PAYMENTS_CONTROLS = Object.freeze([
  { controlId: 'CTL-PAY-NO-PAN', name: 'No PAN anywhere: card tokens, keyed fingerprints and digit-free keyed hashes; PAN guard at ingestion', module: 'agents/core/payment-risk/pan-guard.js' },
  { controlId: 'CTL-PAY-SCORER', name: 'Deterministic, versioned checkout scoring (features.json, weights files)', module: 'agents/core/payment-risk/scorer.js' },
  { controlId: 'CTL-PAY-LABEL-WALL', name: 'Ground truth never visible to detection (label wall test)', module: 'services/payments/simulator/ground-truth-store.js' },
  { controlId: 'CTL-PAY-DISPUTES', name: 'Representment packets cite stored facts only; analyst approval with per-reviewer tokens', module: 'agents/core/payment-risk/representment.js' },
  { controlId: 'CTL-PAY-LEDGER', name: 'Balanced, idempotent loss postings through the existing ledger', module: 'services/payments/disputes/ledger-adapter.js' },
  { controlId: 'CTL-PAY-CAMPAIGNS', name: 'Cross-account campaign detection on keyed infrastructure (Redis counters, Neo4j graph)', module: 'services/payments/campaigns/service.js' },
  { controlId: 'CTL-PAY-MODEL-DRIFT', name: 'pay-risk-v1 shadow scoring with PSI drift monitoring', module: 'services/payments/model/model-scorer.js' }
]);

export const PAYMENTS_COVERAGE = Object.freeze([
  map('policy', 'TS-PAY-3DS', [[N, 'EMV-3DS-LIABILITY', 'partial', 'a challenge on grey checkouts; liability carrier recorded on every record']]),
  map('policy', 'TS-PAY-DECLINE', [[N, 'VISA-VAMP', 'partial', 'declining critical checkouts limits fraud that becomes disputes'], [N, 'MC-ECP', 'partial', 'fewer fraud chargebacks']]),
  map('policy', 'TS-PAY-VELOCITY-HOLD', [[N, 'VISA-VAMP', 'partial', 'card-testing and BIN-attack velocity holds']]),
  map('policy', 'TS-PAY-REVIEW', [[N, 'MC-ECP', 'partial', 'manual review before fulfilment on high checkouts']]),
  map('policy', 'TS-PAY-MODEL', [[R, 'MEASURE 2.4', 'partial', 'model drift (PSI) monitored in production'], [R, 'MEASURE 2.5', 'partial', 'held-out evaluation on fresh seeds and whole held-out campaigns'], [R, 'MANAGE 2.4', 'partial', 'shadow until a human promotes it; the kill switch forces shadow']]),
  map('control', 'CTL-PAY-NO-PAN', [[C, '3', 'partial', 'no PAN is generated or stored; tokens and keyed hashes only'], [C, '7', 'partial', 'card views are admin-only and masked']]),
  map('control', 'CTL-PAY-SCORER', [[C, '6', 'partial', 'versioned, tested scoring code']]),
  map('control', 'CTL-PAY-LABEL-WALL', [[R, 'MEASURE 2.5', 'partial', 'evaluation labels never reach detection']]),
  map('control', 'CTL-PAY-DISPUTES', [[N, 'MC-ECP', 'partial', 'representment with cited evidence'], [C, '8', 'partial', 'every money action needs a per-reviewer token']]),
  map('control', 'CTL-PAY-LEDGER', [[C, '10', 'partial', 'every posting audited and balanced'], [C, '12', 'partial', 'analyst-only write-offs and refunds']]),
  map('control', 'CTL-PAY-CAMPAIGNS', [[N, 'VISA-VAMP', 'partial', 'card-testing and ring detection across accounts']]),
  map('control', 'CTL-PAY-MODEL-DRIFT', [[R, 'MEASURE 2.4', 'covers', 'PSI per feature and score shift on an admin route']])
]);

export const PAYMENTS_NOTES = Object.freeze([
  'PCI DSS and card-network identifiers are unverified unless the catalogue marks them verified (no source in the repository); network items are program names, not rule numbers.',
  'Every TS-PAY policy is in shadow unless a human promoted it; coverage describes capability, not enforcement.',
  'Simulated payments data only: no real cardholder data is processed, so PCI DSS mappings describe design intent.'
]);
