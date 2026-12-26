-- Fraud Detection Platform — PostgreSQL Schema
-- Auto-runs on first docker-compose up via /docker-entrypoint-initdb.d/

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Also create the langfuse database (Langfuse needs its own DB)
SELECT 'CREATE DATABASE langfuse OWNER fraud_user'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'langfuse')\gexec

-- Create the zep database (Zep temporal memory service)
SELECT 'CREATE DATABASE zep OWNER fraud_user'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'zep')\gexec

-- ============================================================
-- Agent Memory Tables
-- ============================================================

CREATE TABLE IF NOT EXISTS agent_short_term_memory (
    memory_id TEXT PRIMARY KEY,
    agent_id TEXT,
    session_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_stm_agent_session ON agent_short_term_memory(agent_id, session_id);
CREATE INDEX IF NOT EXISTS idx_stm_expires ON agent_short_term_memory(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_long_term_memory (
    memory_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ltm_agent ON agent_long_term_memory(agent_id);
CREATE INDEX IF NOT EXISTS idx_ltm_data_gin ON agent_long_term_memory USING GIN (data);

CREATE TABLE IF NOT EXISTS agent_shared_memory (
    memory_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_shared_data_gin ON agent_shared_memory USING GIN (data);

CREATE TABLE IF NOT EXISTS agent_episodes (
    episode_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_episodes_agent ON agent_episodes(agent_id);

-- ============================================================
-- Knowledge Base (with full-text search + vector support)
-- ============================================================

CREATE TABLE IF NOT EXISTS knowledge_entries (
    knowledge_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    content_text TEXT GENERATED ALWAYS AS (data->>'content') STORED,
    search_vector tsvector GENERATED ALWAYS AS (
        to_tsvector('english', COALESCE(data->>'title', '') || ' ' || COALESCE(data->>'content', ''))
    ) STORED,
    embedding vector(384),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_knowledge_search ON knowledge_entries USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS idx_knowledge_embedding ON knowledge_entries USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

-- ============================================================
-- Agent Reasoning & Workflow
-- ============================================================

CREATE TABLE IF NOT EXISTS reasoning_checkpoints (
    checkpoint_id TEXT PRIMARY KEY,
    session_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON reasoning_checkpoints(session_id);

CREATE TABLE IF NOT EXISTS workflow_checkpoints (
    checkpoint_id TEXT PRIMARY KEY,
    execution_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_workflow_execution ON workflow_checkpoints(execution_id);

-- ============================================================
-- Observability Tables
-- ============================================================

CREATE TABLE IF NOT EXISTS agent_decisions (
    decision_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_decisions_agent_time ON agent_decisions(agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_traces (
    trace_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_traces_agent ON agent_traces(agent_id);

CREATE TABLE IF NOT EXISTS agent_metrics (
    metric_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_metrics_agent_time ON agent_metrics(agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_evaluations (
    eval_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_evaluations_agent ON agent_evaluations(agent_id);

CREATE TABLE IF NOT EXISTS agent_calibration (
    calibration_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_costs (
    cost_id TEXT PRIMARY KEY,
    agent_id TEXT,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_costs_agent_time ON agent_costs(agent_id, created_at DESC);

-- ============================================================
-- Business / Lifecycle Tables
-- ============================================================

CREATE TABLE IF NOT EXISTS sellers (
    seller_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sellers_data_status ON sellers ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_sellers_data_country ON sellers ((data->>'country'));

CREATE TABLE IF NOT EXISTS transactions (
    transaction_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_tx_seller ON transactions ((data->>'sellerId'));

CREATE TABLE IF NOT EXISTS listings (
    listing_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS payouts (
    payout_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ato_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS shipments (
    shipment_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS account_setups (
    setup_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS item_setups (
    item_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS pricing_records (
    pricing_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS profile_updates (
    update_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS returns (
    return_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

-- ============================================================
-- Platform Tables
-- ============================================================

CREATE TABLE IF NOT EXISTS ml_models (
    model_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS rules (
    rule_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS experiments (
    experiment_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS datasets (
    dataset_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS alerts (
    alert_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS investigations (
    investigation_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS pipeline_runs (
    run_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS seller_images (
    image_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS seller_risk_profiles (
    seller_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS risk_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_risk_events_seller ON risk_events ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_risk_events_domain ON risk_events ((data->>'domain'));

CREATE TABLE IF NOT EXISTS cases (
    case_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cases_status ON cases ((data->>'status'));

CREATE TABLE IF NOT EXISTS agent_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS agent_feedback (
    feedback_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS agent_eval_history (
    history_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS prediction_history (
    prediction_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS rule_performance (
    id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS experiment_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS data_profiles (
    profile_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS model_training_runs (
    run_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS dead_letter_queue (
    id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS metrics_history (
    id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS safety_checklist (
    item_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_checklist_group ON safety_checklist ((data->>'groupOrder'));

-- AI Trust & Safety (phase a)
CREATE TABLE IF NOT EXISTS safety_policies (
    policy_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_verdicts (
    verdict_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_verdicts_checkpoint ON safety_verdicts ((data->>'checkpoint'));
CREATE INDEX IF NOT EXISTS idx_safety_verdicts_action ON safety_verdicts ((data->>'action'));
CREATE TABLE IF NOT EXISTS safety_controls (
    control_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS containment_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_containment_events_agent ON containment_events ((data->>'agentId'));
CREATE TABLE IF NOT EXISTS capability_manifests (
    agent_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_exemplars_meta (
    exemplar_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_exemplars_policy ON safety_exemplars_meta ((data->>'policyId'));
CREATE TABLE IF NOT EXISTS safety_eval_runs (
    run_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS conversations (
    conversation_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_conversations_seller ON conversations ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_conversations_buyer ON conversations ((data->>'buyerId'));
CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages ((data->>'conversationId'));
CREATE INDEX IF NOT EXISTS idx_messages_verdict ON messages ((data->>'verdictId'));
CREATE INDEX IF NOT EXISTS idx_messages_state_reason ON messages ((data->>'deliveryState'), (data->>'holdReason'));
CREATE TABLE IF NOT EXISTS safety_labels (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_labels_policy ON safety_labels ((data->>'policyId'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_verdict ON safety_labels ((data->>'verdictId'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_case ON safety_labels ((data->>'caseId'));

-- AI Trust & Safety phase b2b (migration 018): scan outbox + review_checks + scan lookup indexes
CREATE TABLE IF NOT EXISTS safety_scans (
    scan_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS review_checks (
    check_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_scans_target ON safety_scans ((data->>'targetId'), (data->>'checkpoint'));
CREATE INDEX IF NOT EXISTS idx_safety_scans_status ON safety_scans ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_safety_scans_seller ON safety_scans ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_listings_category ON listings ((data->>'category'));
CREATE INDEX IF NOT EXISTS idx_review_checks_seller ON review_checks ((data->>'sellerId'));

-- AI Trust & Safety phase c2 (migration 019): white-box lab reports
CREATE TABLE IF NOT EXISTS safety_lab_reports (
    report_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_lab_reports_kind ON safety_lab_reports ((data->>'kind'));

-- AI Trust & Safety phase d (migration 020): benchmark runs, red-team runs, trajectory monitor
CREATE TABLE IF NOT EXISTS benchmark_runs (
    run_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS redteam_runs (
    run_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS trajectory_observations (
    observation_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS trajectory_baselines (
    agent_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS trajectory_alerts (
    alert_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_benchmark_runs_benchmark ON benchmark_runs ((data->>'benchmark'), (data->>'config'));
CREATE INDEX IF NOT EXISTS idx_redteam_runs_kind ON redteam_runs ((data->>'kind'));
CREATE INDEX IF NOT EXISTS idx_trajectory_observations_agent ON trajectory_observations ((data->>'agentId'), (data->>'observedAt'));
CREATE INDEX IF NOT EXISTS idx_trajectory_alerts_agent ON trajectory_alerts ((data->>'agentId'));

-- AI Trust & Safety phase e (migration 021): audit log (append-only, hash-chained), appeals, fairness audits, reviewers
CREATE TABLE IF NOT EXISTS safety_audit_log (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_appeals (
    appeal_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_fairness_audits (
    audit_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_reviewers (
    reviewer_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (((data->>'seq')::bigint));
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log ((data->>'prevHash'));
CREATE INDEX IF NOT EXISTS idx_safety_audit_log_type ON safety_audit_log ((data->>'type'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_status ON safety_appeals ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_target ON safety_appeals ((data->>'targetKey'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_seller ON safety_appeals ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_safety_fairness_audits_window ON safety_fairness_audits ((data->>'windowEnd'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers ((data->>'tokenSha256'));
CREATE INDEX IF NOT EXISTS idx_cases_entity ON cases ((data->>'entityId'));
CREATE OR REPLACE FUNCTION safety_audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'safety_audit_log is append-only (% rejected)', TG_OP;
END;
$$;
CREATE OR REPLACE TRIGGER safety_audit_log_append_only BEFORE UPDATE OR DELETE ON safety_audit_log FOR EACH ROW EXECUTE FUNCTION safety_audit_log_append_only();
CREATE OR REPLACE TRIGGER safety_audit_log_no_truncate BEFORE TRUNCATE ON safety_audit_log FOR EACH STATEMENT EXECUTE FUNCTION safety_audit_log_append_only();

-- ATO identity (migration 022): identities, devices, sessions, auth events, change journal (append-only), IP reputation, ground truth
CREATE TABLE IF NOT EXISTS seller_identities (
    seller_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_devices (
    device_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS account_change_journal (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ip_reputation (
    ip TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ato_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_seller_identities_run ON seller_identities ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_devices_seller ON auth_devices ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_auth_devices_run ON auth_devices ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_sessions_seller_created ON auth_sessions ((data->>'sellerId'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_auth_sessions_run ON auth_sessions ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_ip_ts ON auth_events ((data->>'ip'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_device_ts ON auth_events ((data->>'deviceId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_type_ts ON auth_events ((data->>'type'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_ts ON auth_events ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_run ON auth_events ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_account_change_journal_seller_ts ON account_change_journal ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_account_change_journal_run ON account_change_journal ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ip_reputation_runs ON ip_reputation USING gin ((data->'runIds'));
CREATE INDEX IF NOT EXISTS idx_ato_ground_truth_run ON ato_ground_truth ((data->>'runId'));
CREATE OR REPLACE FUNCTION account_change_journal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.data->>'simulated' = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'account_change_journal is append-only (% rejected)', TG_OP;
END;
$$;
CREATE OR REPLACE TRIGGER account_change_journal_guard BEFORE UPDATE OR DELETE ON account_change_journal FOR EACH ROW EXECUTE FUNCTION account_change_journal_guard();
CREATE OR REPLACE TRIGGER account_change_journal_no_truncate BEFORE TRUNCATE ON account_change_journal FOR EACH STATEMENT EXECUTE FUNCTION account_change_journal_guard();

-- ATO prevention (migration 023): kill chains, step-up challenges, action records, payout holds
CREATE TABLE IF NOT EXISTS kill_chain_states (
    chain_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS step_up_challenges (
    challenge_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ato_actions (
    action_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ato_payout_holds (
    hold_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kill_chain_states_seller ON kill_chain_states ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_kill_chain_states_last ON kill_chain_states ((data->>'lastEventTs'));
CREATE INDEX IF NOT EXISTS idx_kill_chain_states_run ON kill_chain_states ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_step_up_challenges_session ON step_up_challenges ((data->>'sessionId'));
CREATE INDEX IF NOT EXISTS idx_step_up_challenges_status_exp ON step_up_challenges ((data->>'status'), (data->>'expiresAt'));
CREATE INDEX IF NOT EXISTS idx_step_up_challenges_run ON step_up_challenges ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_ts ON ato_actions ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_policy_ts ON ato_actions ((data->>'policyId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_run ON ato_actions ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_seller ON ato_payout_holds ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_status_exp ON ato_payout_holds ((data->>'status'), (data->>'expiresAt'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_run ON ato_payout_holds ((data->>'runId'));

-- ATO recovery + notifications (migration 024): seller notifications; recovery case, case-hold, funds-lost and label indexes
CREATE TABLE IF NOT EXISTS seller_notifications (
    notification_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller_created ON seller_notifications ((data->>'sellerId'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_created ON seller_notifications ((data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_case ON seller_notifications ((data->>'caseId'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_status ON seller_notifications ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_run ON seller_notifications ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_case ON ato_payout_holds ((data->>'caseId'));
CREATE INDEX IF NOT EXISTS idx_cases_checkpoint_created ON cases ((data->>'checkpoint'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_cases_seller_checkpoint ON cases ((data->>'sellerId'), (data->>'checkpoint'));
CREATE INDEX IF NOT EXISTS idx_cases_run ON cases ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_risk_events_run ON risk_events ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_run ON safety_labels ((data->>'runId'));

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ATO campaigns (migration 025): accounts sharing infrastructure (keyed hashes only)
CREATE TABLE IF NOT EXISTS ato_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_status_last ON ato_campaigns ((data->>'status'), (data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_last ON ato_campaigns ((data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_run ON ato_campaigns ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_runids ON ato_campaigns USING GIN ((data->'runIds') jsonb_path_ops);

-- Payments P1 (migration 026): cards, checkouts, scores, ground truth (keyed hashes only; no PAN)
CREATE TABLE IF NOT EXISTS pay_cards (
    card_token TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_cards_fp ON pay_cards ((data->>'fingerprint'));
CREATE INDEX IF NOT EXISTS idx_pay_cards_run ON pay_cards ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_checkouts (
    checkout_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_card_ts ON pay_checkouts ((data->>'cardFingerprint'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_device_ts ON pay_checkouts ((data->>'deviceKey'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ip_ts ON pay_checkouts ((data->>'ipKey'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_bin_ts ON pay_checkouts ((data->>'bin'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ship_ts ON pay_checkouts ((data->>'shippingHash'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_buyer_ts ON pay_checkouts ((data->>'buyerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ts ON pay_checkouts ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_run ON pay_checkouts ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_scores (
    checkout_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_scores_ts ON pay_scores ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_scores_band_ts ON pay_scores ((data->>'band'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_scores_run ON pay_scores ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_ground_truth_run ON pay_ground_truth ((data->>'runId'));

-- Payments P2 (migration 027): checkout actions and velocity holds (shadow-first; no PAN, keyed hashes only)
CREATE TABLE IF NOT EXISTS pay_actions (
    action_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_actions_checkout ON pay_actions ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_ts ON pay_actions ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_policy_ts ON pay_actions ((data->>'policyId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_run ON pay_actions ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_holds (
    hold_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_holds_target_exp ON pay_holds ((data->>'targetRef'), (data->>'expiresAt'));
CREATE INDEX IF NOT EXISTS idx_pay_holds_held ON pay_holds ((data->>'heldAt'));
CREATE INDEX IF NOT EXISTS idx_pay_holds_run ON pay_holds ((data->>'runId'));

-- Payments P3 (migration 028): disputes, evidence, losses and the ledger table (no PAN, keyed hashes only)
CREATE TABLE IF NOT EXISTS pay_disputes (
    dispute_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_disputes_checkout ON pay_disputes ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_state ON pay_disputes ((data->>'state'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_opened ON pay_disputes ((data->>'openedAt'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_followups ON pay_disputes ((data->>'followUpsDone'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_run ON pay_disputes ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_dispute_evidence (
    evidence_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_dispute ON pay_dispute_evidence ((data->>'disputeId'));
CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_run ON pay_dispute_evidence ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_losses (
    loss_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_losses_ts ON pay_losses ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_checkout ON pay_losses ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_source ON pay_losses ((data->>'source'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_run ON pay_losses ((data->>'runId'));
CREATE TABLE IF NOT EXISTS financial_ledger (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_financial_ledger_reference ON financial_ledger ((data->>'reference'));
CREATE INDEX IF NOT EXISTS idx_financial_ledger_group ON financial_ledger ((data->>'ledgerEntryGroup'));

-- Payments P4 (migration 029): detected campaigns (keyed infrastructure keys only)
CREATE TABLE IF NOT EXISTS pay_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_status_last ON pay_campaigns ((data->>'status'), (data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_last ON pay_campaigns ((data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_run ON pay_campaigns ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_runids ON pay_campaigns USING GIN ((data->'runIds') jsonb_path_ops);

-- Know Your Agent K1 (migration 030): operators, agents, keys, principal credentials, mandates, the signed-request log, ground truth
CREATE TABLE IF NOT EXISTS kya_operators (
    operator_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_operators_status ON kya_operators ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_operators_run ON kya_operators ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_agents (
    agent_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_agents_operator ON kya_agents ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_agents_status ON kya_agents ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_agents_run ON kya_agents ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_keys (
    key_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_keys_ref ON kya_keys ((data->>'keyRef'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_operator ON kya_keys ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_agent ON kya_keys ((data->>'agentId'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_status ON kya_keys ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_run ON kya_keys ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_principal_credentials (
    credential_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_principal ON kya_principal_credentials ((data->>'principalHash'));
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_status ON kya_principal_credentials ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_run ON kya_principal_credentials ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_mandates (
    mandate_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_mandates_agent ON kya_mandates ((data->>'agentId'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_credential ON kya_mandates ((data->>'credentialId'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_status ON kya_mandates ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_run ON kya_mandates ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_requests (
    request_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_requests_ts ON kya_requests ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_verdict_ts ON kya_requests ((data->>'verdict'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_agent_ts ON kya_requests ((data->>'agentId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_run ON kya_requests ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_ground_truth_run ON kya_ground_truth ((data->>'runId'));

-- Know Your Agent K2 (migration 031): checkout verifications, policy actions, pages, the agent reference on Payments checkouts
CREATE TABLE IF NOT EXISTS kya_verifications (
    verification_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_verifications_checkout ON kya_verifications ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_request ON kya_verifications ((data->>'requestId'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_ts ON kya_verifications ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_result_ts ON kya_verifications ((data->>'result'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_operator_ts ON kya_verifications ((data->>'operatorId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_agent_ts ON kya_verifications ((data->>'agentId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_run ON kya_verifications ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_actions (
    action_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_actions_verification ON kya_actions ((data->>'verificationId'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_policy_ts ON kya_actions ((data->>'policyId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_subject_ts ON kya_actions ((data->>'subjectId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_ts ON kya_actions ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_run ON kya_actions ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_pages (
    page_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_pages_run ON kya_pages ((data->>'runId'));
DO $$ BEGIN
  IF to_regclass('pay_checkouts') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_pay_checkouts_agent_ref ON pay_checkouts ((data->>'agentRequestRef')) WHERE (data->>'agentRequestRef') IS NOT NULL;
  END IF;
END $$;

-- Know Your Agent K3 (migration 032): agent behaviour, agent farms, operator reputation events
CREATE TABLE IF NOT EXISTS kya_behaviour (
    behaviour_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_ts ON kya_behaviour ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_operator ON kya_behaviour ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_run ON kya_behaviour ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_request ON kya_behaviour ((data->>'requestId'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_operator_created ON kya_behaviour ((data->>'operatorId'), created_at);
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_operator_ts ON kya_behaviour ((data->>'operatorId'), (data->>'ts'));
CREATE TABLE IF NOT EXISTS kya_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_campaigns_operator ON kya_campaigns ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_campaigns_status ON kya_campaigns ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_campaigns_run_ids ON kya_campaigns USING GIN ((data->'runIds'));
CREATE TABLE IF NOT EXISTS kya_reputation_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_reputation_events_ts ON kya_reputation_events ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_reputation_events_operator ON kya_reputation_events ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_reputation_events_run ON kya_reputation_events ((data->>'runId'));

-- Know Your Agent K4 (migration 033): liability cases, and the lookups K4 makes in existing tables
CREATE TABLE IF NOT EXISTS kya_liability (
    liability_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kya_liability_dispute ON kya_liability ((data->>'disputeId'));
CREATE INDEX IF NOT EXISTS idx_kya_liability_status ON kya_liability ((data->>'status'), created_at);
CREATE INDEX IF NOT EXISTS idx_kya_liability_operator ON kya_liability ((data->>'operatorId'), created_at);
CREATE INDEX IF NOT EXISTS idx_kya_liability_run ON kya_liability ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_reservation ON kya_requests ((data->>'reservationId'), created_at) WHERE (data->>'reservationId') IS NOT NULL;
DO $$ BEGIN
  IF to_regclass('financial_ledger') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_financial_ledger_seller ON financial_ledger ((data->>'sellerId'), created_at);
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('pay_disputes') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_pay_disputes_agent_purchase ON pay_disputes ((data->>'agentPurchase'), created_at) WHERE (data->>'agentPurchase') IS NOT NULL;
  END IF;
END $$;

-- Seller risk S2 (migration 034): keyed fingerprints of seller details
CREATE TABLE IF NOT EXISTS seller_fingerprints (
    seller_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL,
    last_seen_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    simulated BOOLEAN NOT NULL,
    PRIMARY KEY (seller_id, kind, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_seller_fingerprints_value ON seller_fingerprints (kind, fingerprint, simulated);

-- Seller verification (migration 035): checks by outside services
CREATE TABLE IF NOT EXISTS seller_verifications (
    id TEXT PRIMARY KEY,
    seller_id TEXT NOT NULL,
    check_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_ref TEXT,
    link_box TEXT,
    state TEXT NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    started_day TEXT NOT NULL,
    day_slot INTEGER NOT NULL,
    answered_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    bound JSONB NOT NULL,
    result JSONB,
    live BOOLEAN NOT NULL,
    code TEXT,
    cleanup TEXT,
    claim_id TEXT,
    claimed_until TIMESTAMPTZ,
    told_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_open ON seller_verifications (seller_id, check_name) WHERE state <> 'finished';
CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_day ON seller_verifications (started_day, day_slot);
CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_ref ON seller_verifications (provider, provider_ref);
CREATE INDEX IF NOT EXISTS idx_seller_verifications_seller ON seller_verifications (seller_id, started_at);

-- Buyer risk B1 (migration 036): buyer trust checks
CREATE TABLE IF NOT EXISTS buyer_checks (
    check_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);

-- 037: buyer risk B2, indexes for the facts about buyers and returns
CREATE INDEX IF NOT EXISTS idx_transactions_buyer ON transactions ((data->>'buyerId'), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_order ON transactions ((data->>'orderId'));
CREATE INDEX IF NOT EXISTS idx_transactions_original ON transactions ((data->>'originalTransactionId'));
CREATE INDEX IF NOT EXISTS idx_shipments_order ON shipments ((data->>'orderId'));
CREATE INDEX IF NOT EXISTS idx_shipments_transaction ON shipments ((data->>'transactionId'));
CREATE INDEX IF NOT EXISTS idx_returns_order ON returns ((data->>'orderId'));
CREATE INDEX IF NOT EXISTS idx_returns_transaction ON returns ((data->>'transactionId'));
CREATE INDEX IF NOT EXISTS idx_returns_buyer ON returns ((data->>'buyerId'), created_at DESC);
