-- Generated from control_plane_migrations/017_release2_reliability.sql; do not edit directly.
-- App migration version 017; Amplify tracks this filename and checksum.

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 0;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 1;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS next_attempt_at DOUBLE PRECISION;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS failure_reason TEXT DEFAULT '';

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS failure_class TEXT DEFAULT '';

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS lease_expires_at DOUBLE PRECISION;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS started_at DOUBLE PRECISION;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS progress_pct DOUBLE PRECISION;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS status_message TEXT DEFAULT '';

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS dead_lettered INTEGER NOT NULL DEFAULT 0;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS trace_id TEXT DEFAULT '';

ALTER TABLE task_events ADD COLUMN IF NOT EXISTS trace_id TEXT DEFAULT '';

ALTER TABLE audit ADD COLUMN IF NOT EXISTS trace_id TEXT DEFAULT '';

ALTER TABLE devices ADD COLUMN IF NOT EXISTS agent_version TEXT DEFAULT '';

ALTER TABLE devices ADD COLUMN IF NOT EXISTS agent_commit TEXT DEFAULT '';

ALTER TABLE devices ADD COLUMN IF NOT EXISTS reported_policy_hash TEXT DEFAULT '';

ALTER TABLE devices ADD COLUMN IF NOT EXISTS update_ring TEXT NOT NULL DEFAULT 'general';

ALTER TABLE devices ADD COLUMN IF NOT EXISTS update_state TEXT DEFAULT 'idle';

ALTER TABLE devices ADD COLUMN IF NOT EXISTS poll_state_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE devices ADD COLUMN IF NOT EXISTS spool_stats_json TEXT NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS task_dead_letters (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  tenant TEXT NOT NULL DEFAULT 'default',
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT DEFAULT '',
  failure_class TEXT DEFAULT '',
  last_error TEXT DEFAULT '',
  trace_id TEXT DEFAULT '',
  created_at DOUBLE PRECISION NOT NULL,
  replayed_task_id TEXT,
  replayed_at DOUBLE PRECISION
);

CREATE TABLE IF NOT EXISTS update_rollouts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tenant TEXT NOT NULL DEFAULT 'default',
  target_version TEXT NOT NULL DEFAULT '',
  target_commit TEXT NOT NULL DEFAULT '',
  manifest_url TEXT DEFAULT '',
  current_ring TEXT NOT NULL DEFAULT 'canary',
  rings_json TEXT NOT NULL DEFAULT '["canary","early","general"]',
  status TEXT NOT NULL DEFAULT 'active',
  max_failure_rate DOUBLE PRECISION NOT NULL DEFAULT 0.25,
  dispatched_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT DEFAULT 'admin',
  created_at DOUBLE PRECISION NOT NULL,
  updated_at DOUBLE PRECISION NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_device_status_created ON tasks(device_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_tasks_device_tool_status_updated ON tasks(device_id, tool, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_trace_id ON tasks(trace_id);

CREATE INDEX IF NOT EXISTS idx_task_submissions_created ON task_submissions(created_at);

CREATE INDEX IF NOT EXISTS idx_task_events_created ON task_events(created_at);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_approvals_status_expires ON approvals(status, expires_at);

CREATE INDEX IF NOT EXISTS idx_audit_trace_id ON audit(trace_id);

CREATE INDEX IF NOT EXISTS idx_task_dead_letters_tenant ON task_dead_letters(tenant, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_update_rollouts_tenant ON update_rollouts(tenant, created_at DESC);
