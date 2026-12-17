// backend/services/payments/disputes/reasons.js — the committed reason-code table (plan P3 Task 2), validated at load by the
// core (a bad file fails the import: disputes boot reports config_invalid:<code>, ingestion and prevention are unaffected).
import { readFileSync } from 'fs';
import { validateReasonTable } from '../../../agents/core/payment-risk/disputes.js';
import { NETWORKS } from '../../../agents/core/payment-risk/dispute-event.js';

export const REASONS = validateReasonTable(JSON.parse(readFileSync(new URL('../config/dispute-reasons-v1.json', import.meta.url), 'utf8')), { networks: NETWORKS });
export const REASONS_VERSION = REASONS.version;
export const reasonCategoryOf = (network, code) => (typeof network === 'string' && typeof code === 'string' && Object.hasOwn(REASONS.networks, network) && Object.hasOwn(REASONS.networks[network], code) ? REASONS.networks[network][code] : null);
export const isKnownReason = (network, code) => reasonCategoryOf(network, code) !== null;
export const responseDaysOf = (category) => (Object.hasOwn(REASONS.responseDays, category) ? REASONS.responseDays[category] : null);
export const reasonCodesFor = (network, category) => Object.entries(REASONS.networks[network] || {}).filter(([, c]) => c === category).map(([code]) => code).sort();
