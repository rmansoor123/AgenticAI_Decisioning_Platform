// backend/services/business/seller-onboarding/simulated-scan.js — what the simulated ID scan reads from every card. The form copies it into
// the seller, so the comparison of sellers (services/seller-risk/links/kinds.js) has to know it. The document number is random per scan.
export const SIMULATED_SCAN = Object.freeze({ address: '123 Main Street, New York, NY 10001' });
