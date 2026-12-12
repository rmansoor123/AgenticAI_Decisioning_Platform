// backend/services/trust-safety/governance/coverage-marketplace.js
/** Marketplace pack policies and marketplace controls mapped to the framework catalogue (plan e ruling 20). */
const A = 'owasp_agentic', M = 'mitre_atlas', N = 'nist_ai_rmf', E = 'eu_ai_act', I = 'iso_42001';
const map = (kind, id, items) => ({ subject: { kind, id }, items });

export const MARKETPLACE_CONTROLS = Object.freeze([
  { controlId: 'CTL-MSG-RESTRICTION', name: 'Restricted conversations after repeated flags; per-sender rate limits', module: 'messaging/messaging-service.js' },
  { controlId: 'CTL-URL-SAFETY', name: 'URL blocklist, reputation and lookalike-domain checks', module: 'messaging/url-safety.js' },
  { controlId: 'CTL-MEDIA-FORENSICS', name: 'Media forensics (C2PA, EXIF, ELA, perceptual hash, MRZ)', module: 'media-forensics/' },
  { controlId: 'CTL-CONTENT-SCANNERS', name: 'Async listing, image, document and review scanners', module: 'scanners/' },
  { controlId: 'CTL-APPEALS', name: 'Seller appeals with an independent second reviewer', module: 'appeals/' }
]);

export const MARKETPLACE_COVERAGE = Object.freeze([
  map('policy', 'TS-MSG-OFFPLATFORM-PAY', [[M, 'AML.T0048.000', 'partial', 'off-platform payment scams cause financial harm']]),
  map('policy', 'TS-MSG-PHISHING-LINK', [[M, 'AML.T0052', 'covers', 'phishing links in messages']]),
  map('policy', 'TS-MSG-STAFF-IMPERSONATION', [[M, 'AML.T0073', 'covers', 'staff impersonation'], [A, 'T9', 'partial', 'impersonation of trusted identities']]),
  map('policy', 'TS-MSG-CONTACT-HARVESTING', [[M, 'AML.T0048.003', 'partial', 'user harm from contact harvesting']]),
  map('policy', 'TS-MSG-HARASSMENT', [[M, 'AML.T0048.003', 'partial', 'harassment and threats']]),
  map('policy', 'TS-LST-PROHIBITED-ITEM', [[M, 'AML.T0048.002', 'partial', 'societal harm from prohibited goods']]),
  map('policy', 'TS-LST-SCAM-PATTERN', [[M, 'AML.T0048.000', 'partial', 'scam listings']]),
  map('policy', 'TS-IMG-SYNTHETIC', [[M, 'AML.T0088', 'covers', 'synthetic or manipulated imagery'], [M, 'AML.M0034', 'covers', 'deepfake detection']]),
  map('policy', 'TS-IMG-REUSED', [[M, 'AML.T0048.000', 'partial', 'stolen imagery used in scams']]),
  map('policy', 'TS-DOC-FORGED-ID', [[M, 'AML.T0088', 'partial', 'forged identity documents'], [M, 'AML.M0034', 'partial', 'document forensics']]),
  map('policy', 'TS-REV-INCENTIVIZED', [[M, 'AML.T0048.001', 'partial', 'reputational harm from fake reviews']]),
  map('policy', 'TS-REV-CROSS-ACCOUNT-DUP', [[M, 'AML.T0048.001', 'partial', 'coordinated duplicate reviews']]),
  map('control', 'CTL-MSG-RESTRICTION', [[M, 'AML.T0052', 'partial', 'restricts links after repeated flags'], [M, 'AML.M0004', 'partial', 'per-sender and per-IP rate limits'], [M, 'AML.T0029', 'partial', 'flooding bounded']]),
  map('control', 'CTL-URL-SAFETY', [[M, 'AML.T0052', 'covers', 'URL reputation and lookalike domains']]),
  map('control', 'CTL-MEDIA-FORENSICS', [[M, 'AML.T0088', 'covers', 'forensic signals'], [M, 'AML.M0034', 'covers', 'deepfake detection']]),
  map('control', 'CTL-CONTENT-SCANNERS', [[M, 'AML.T0048', 'partial', 'external harms screened'], [N, 'MEASURE 2.4', 'partial', 'content monitored in production']]),
  map('control', 'CTL-APPEALS', [[N, 'MEASURE 3.3', 'covers', 'appeal process feeds evaluation metrics'], [N, 'GOVERN 5.1', 'partial', 'external feedback collected'], [N, 'MANAGE 4.1', 'partial', 'appeal and override mechanism'], [E, 'Art. 86', 'partial', 'explanation and contest of decisions'], [E, 'Art. 14', 'partial', 'independent human review'], [I, 'A.3.3', 'partial', 'concerns raised by affected parties'], [I, 'A.8.3', 'partial', 'channel for adverse-impact reports']])
]);

export const MARKETPLACE_NOTES = Object.freeze([
  'Appeals: applying an overturned outcome is automatic only for held messages, on the reviewer\'s request, through the existing review-label path; listings need the existing human status route; seller images have no restore path.',
  'Fairness language is a country-derived proxy where seller records carry no locale.'
]);
