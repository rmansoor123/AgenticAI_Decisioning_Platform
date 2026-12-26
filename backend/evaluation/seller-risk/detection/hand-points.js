// backend/evaluation/seller-risk/detection/hand-points.js — points set by judgement, written down BEFORE any point was estimated (plan S3
// Task 2). For comparison, and in place of an estimate where a finding was seen too rarely. 10 points = ten times as likely among fraudsters.
export const HAND_POINTS = Object.freeze({
  identity_malformed: 3, identity_mismatch: 6, identity_not_verified: 8, identity_confirmed: -3,
  business_mismatch: 5, business_not_verified: 8, business_register_inactive: 8, business_confirmed: -2,
  address_mismatch: 3, address_not_verified: 4, address_confirmed: -1,
  sanctions_list_match: 6, sanctions_confirmed: 0,
  fraud_lists_list_match: 10, fraud_lists_confirmed: -1,
  bank_malformed: 2, bank_mismatch: 8, bank_not_verified: 5, bank_confirmed: -3,
  credit_mismatch: 5, credit_not_verified: 3, credit_confirmed: -2,
  email_malformed: 2, email_disposable: 6, email_undeliverable: 5, email_suspicious: 5, email_confirmed: -1,
  ip_anonymous_network: 4, ip_hosting_network: 5, ip_abuse_reports: 6, ip_confirmed: -1,
  linked_to_blocked: 15, near_blocked: 6, strong_links_several: 6, shared_contact: 3, crowd: 3,
});
