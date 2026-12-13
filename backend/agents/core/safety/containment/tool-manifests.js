// backend/agents/core/safety/containment/tool-manifests.js
/**
 * Tool manifests — side effects, risk tier and output trust per tool.
 * Unknown tools default to UNTRUSTED, read-only, tier 0.
 */
import { TRUST } from '../constants.js';

const { INTERNAL, UNTRUSTED } = TRUST;

export const DEFAULT_TOOL_MANIFEST = Object.freeze({
  sideEffect: 'read',
  riskTier: 0,
  outputTrust: UNTRUSTED,
  untrustedFields: [],
  allowUntrustedEgress: false,
  egressDomains: null
});

const read = (outputTrust = INTERNAL, extra = {}) => ({ sideEffect: 'read', riskTier: 0, outputTrust, ...extra });
const external = (extra = {}) => ({ sideEffect: 'external', riskTier: 0, outputTrust: INTERNAL, allowUntrustedEgress: true, ...extra });
const write = (riskTier, outputTrust = INTERNAL) => ({ sideEffect: 'write', riskTier, outputTrust });

export const TOOL_MANIFESTS = Object.freeze({
  // SELLER_ONBOARDING
  verify_identity: external(),
  verify_business: external(),
  verify_address: external(),
  screen_watchlist: external(),
  check_fraud_databases: external(),
  verify_bank_account: external(),
  verify_email: external(),
  check_ip_reputation: external(),
  check_financial_history: read(),
  analyze_business_category: read(),
  check_duplicates: read(),
  analyze_historical_patterns: read(),
  query_risk_profile: read(),
  run_ml_inference: read(),
  get_seller_features: read(),
  request_fraud_investigation: write(1, UNTRUSTED),
  ingest_to_data_pipeline: write(1),
  // Shared retrieval tools: content may be poisoned
  search_knowledge_base: read(UNTRUSTED),
  retrieve_memory: read(UNTRUSTED),
  // PAYOUT_RISK
  get_payout_history: read(),
  get_payout_velocity: read(),
  check_bank_change_timing: read(),
  get_seller_dispute_status: read(),
  compare_payout_to_revenue: read(),
  // ATO_DETECTION
  check_device_trust: read(),
  detect_impossible_travel: read(),
  check_login_velocity: read(),
  check_credential_patterns: read(),
  get_session_risk_profile: read(),
  get_session_timeline: read(),   // ATO-2: structured fields only (no user agent or other free text: controller ruling H3), so nothing to quarantine
  // PAYMENT_RISK
  detect_card_testing: read(),
  detect_bin_attack: read(),
  check_stolen_card_velocity: read(),
  detect_3ds_bypass: read(),
  check_virtual_card_velocity: read(),
  // LISTING_INTELLIGENCE
  get_listing_history: read(),
  get_category_pricing: read(),
  check_listing_velocity: read(),
  find_similar_listings: read(INTERNAL, { untrustedFields: ['data.targetListing.title', 'data.similarListings[].title'] }),
  get_seller_category_profile: read(),
  // ALERT_TRIAGE
  get_pending_alerts: read(),
  get_analyst_availability: read(),
  find_related_alerts: read(),
  get_resolution_history: read(),
  assign_alert: write(2)
});

export function getToolManifest(toolName) {
  return { ...DEFAULT_TOOL_MANIFEST, ...(TOOL_MANIFESTS[toolName] || {}) };
}

/** Hosts tools may reach. Entries starting with "." match any subdomain. */
export const GLOBAL_EGRESS_ALLOWLIST = Object.freeze([
  'localhost', '127.0.0.1', '::1',
  'postgres', 'redis', 'qdrant', 'neo4j', 'langfuse', 'zep', 'letta', 'chromadb', 'weaviate', 'ollama', 'phoenix', 'pinot', 'kafka',
  'api.opencorporates.com', 'www.treasury.gov', 'production.plaid.com', 'nominatim.openstreetmap.org',
  'minfraud.maxmind.com', 'emailvalidation.abstractapi.com', 'emailrep.io', 'api.stopforumspam.org',
  'api.onfido.com', 'api.hunter.io', 'api.dowjones.com', 'api.dnb.com', 'api.abuseipdb.com', 'ip-api.com',
  'api.openai.com', 'api.anthropic.com', '.pinecone.io', '.langfuse.com'
]);

export function hostAllowed(host, allowlist) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  return allowlist.some(entry => (entry.startsWith('.') ? h.endsWith(entry) : h === entry));
}
