-- 023 (Postgres): ATO prevention — kill_chain_states, step_up_challenges, ato_actions, ato_payout_holds. Idempotent (PG >= 14).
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
