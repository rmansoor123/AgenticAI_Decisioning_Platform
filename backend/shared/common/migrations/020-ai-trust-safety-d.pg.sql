-- 020 (Postgres): AI Trust & Safety phase d — benchmark_runs, redteam_runs, trajectory_observations/baselines/alerts.
-- Mirrors backend/shared/common/migrations/020-ai-trust-safety-d.js and init-postgres.sql.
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
