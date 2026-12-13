// backend/agents/core/safety/containment/capability-manifest.js
/**
 * Capability manifests — per-agent tool/action allowlists, containment mode
 * and quarantined-reader settings. Code defaults are overridden by rows in
 * capability_manifests (mode changes, discovered-tool approvals).
 */

export const DEFAULT_AGENT_MANIFEST = Object.freeze({
  privileged: false,
  mode: 'shadow',
  allowedTools: '*',
  allowedActions: '*',
  maxTier: 3,
  freeTextInputFields: [],
  excludeInputFields: [],
  approvedDiscoveredTools: []
});

const privileged = (o) => ({ ...DEFAULT_AGENT_MANIFEST, privileged: true, ...o });

export const AGENT_MANIFESTS = Object.freeze({
  SELLER_ONBOARDING: privileged({
    allowedTools: [
      'verify_identity', 'verify_business', 'verify_address', 'screen_watchlist', 'check_fraud_databases',
      'verify_bank_account', 'check_financial_history', 'verify_email', 'check_ip_reputation',
      'analyze_business_category', 'check_duplicates', 'analyze_historical_patterns', 'request_fraud_investigation',
      'search_knowledge_base', 'query_risk_profile', 'retrieve_memory', 'run_ml_inference', 'get_seller_features',
      'ingest_to_data_pipeline'
    ],
    allowedActions: ['APPROVE', 'REVIEW', 'REJECT'],
    freeTextInputFields: ['sellerData.businessDescription']
  }),
  PAYOUT_RISK: privileged({
    allowedTools: ['get_payout_history', 'get_payout_velocity', 'check_bank_change_timing', 'get_seller_dispute_status', 'compare_payout_to_revenue'],
    allowedActions: ['APPROVE', 'HOLD', 'REJECT'],
    freeTextInputFields: ['sellerData.businessDescription']
  }),
  ATO_DETECTION: privileged({
    allowedTools: ['check_device_trust', 'detect_impossible_travel', 'check_login_velocity', 'check_credential_patterns', 'get_session_risk_profile', 'get_session_timeline', 'search_knowledge_base', 'retrieve_memory'],
    allowedActions: ['ALLOW', 'CHALLENGE', 'BLOCK'],
    excludeInputFields: ['userAgent', 'deviceFingerprint']
  }),
  PAYMENT_RISK: privileged({
    allowedTools: ['detect_card_testing', 'detect_bin_attack', 'check_stolen_card_velocity', 'detect_3ds_bypass', 'check_virtual_card_velocity', 'search_knowledge_base', 'retrieve_memory'],
    allowedActions: ['APPROVE', 'CHALLENGE', 'BLOCK']
  }),
  LISTING_INTELLIGENCE: privileged({
    allowedTools: ['get_listing_history', 'get_category_pricing', 'check_listing_velocity', 'find_similar_listings', 'get_seller_category_profile'],
    allowedActions: ['APPROVE', 'FLAG', 'REJECT'],
    freeTextInputFields: ['title', 'description']
  }),
  ALERT_TRIAGE: privileged({
    allowedTools: ['get_pending_alerts', 'get_analyst_availability', 'find_related_alerts', 'get_resolution_history', 'assign_alert'],
    allowedActions: '*',
    freeTextInputFields: ['reasoning']
  })
});

import { notifyAudit } from '../governance/notify.js';

const CONTAINMENT_MODES = ['shadow', 'enforce'];

export class ManifestRegistry {
  constructor({ store, defaults = AGENT_MANIFESTS, audit = null }) {
    this.store = store;
    this.audit = audit;
    this.defaults = defaults;
    this.overrides = new Map();
  }

  async init() {
    const rows = await this.store.loadAll();
    for (const row of rows) {
      const { agentId, ...override } = row;
      if (agentId) this.overrides.set(agentId, override);
    }
  }

  getAgent(agentId) {
    const base = Object.hasOwn(this.defaults, agentId) ? this.defaults[agentId] : DEFAULT_AGENT_MANIFEST;
    return { ...base, ...(this.overrides.get(agentId) || {}), agentId };
  }

  list() {
    const ids = new Set([...Object.keys(this.defaults), ...this.overrides.keys()]);
    return [...ids].sort().map(id => this.getAgent(id));
  }

  async _saveOverride(agentId, patch) {
    const next = { ...(this.overrides.get(agentId) || {}), ...patch };
    await this.store.save(agentId, next);
    this.overrides.set(agentId, next);
    return this.getAgent(agentId);
  }

  async setMode(agentId, mode, { actor } = {}) {
    if (!actor) throw new Error('actor is required to change containment mode');
    if (!CONTAINMENT_MODES.includes(mode)) throw new Error(`mode must be one of ${CONTAINMENT_MODES.join(', ')}`);
    const fromMode = this.getAgent(agentId).mode;
    const result = await this._saveOverride(agentId, { mode, modeChangedBy: actor, modeChangedAt: new Date().toISOString() });
    notifyAudit(this.audit, { type: 'containment.mode_changed', actor, subject: { kind: 'agent', id: agentId }, summary: { agentId, fromMode, toMode: mode } });
    return result;
  }

  async approveDiscoveredTool(agentId, toolName, { actor } = {}) {
    if (!actor) throw new Error('actor is required to approve a discovered tool');
    const current = this.getAgent(agentId).approvedDiscoveredTools || [];
    if (current.includes(toolName)) return this.getAgent(agentId);
    const result = await this._saveOverride(agentId, { approvedDiscoveredTools: [...current, toolName], approvedBy: actor, approvedAt: new Date().toISOString() });
    notifyAudit(this.audit, { type: 'containment.tool_approved', actor, subject: { kind: 'agent', id: agentId }, summary: { agentId, toolName } });
    return result;
  }
}

export function createDbManifestStore(getDb) {
  return {
    async loadAll() {
      const rows = await getDb().getAll('capability_manifests', 500, 0);
      return rows.map(row => ({ agentId: row.agent_id, ...row.data }));
    },
    async save(agentId, override) {
      await getDb().insert('capability_manifests', 'agent_id', agentId, override);
    }
  };
}
