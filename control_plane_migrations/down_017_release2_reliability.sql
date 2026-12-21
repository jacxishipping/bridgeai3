-- Down migration for 017_release2_reliability.sql
DROP INDEX IF EXISTS idx_update_rollouts_tenant;
DROP INDEX IF EXISTS idx_task_dead_letters_tenant;
DROP INDEX IF EXISTS idx_audit_trace_id;
DROP INDEX IF EXISTS idx_approvals_status_expires;
DROP INDEX IF EXISTS idx_sessions_expires;
DROP INDEX IF EXISTS idx_task_events_created;
DROP INDEX IF EXISTS idx_task_submissions_created;
DROP INDEX IF EXISTS idx_tasks_trace_id;
DROP INDEX IF EXISTS idx_tasks_device_tool_status_updated;
DROP INDEX IF EXISTS idx_tasks_device_status_created;
DROP TABLE IF EXISTS update_rollouts;
DROP TABLE IF EXISTS task_dead_letters;
-- @only: postgres
ALTER TABLE devices DROP COLUMN IF EXISTS spool_stats_json;
-- @only: postgres
ALTER TABLE devices DROP COLUMN IF EXISTS poll_state_json;
-- @only: postgres
ALTER TABLE devices DROP COLUMN IF EXISTS update_state;
-- @only: postgres
ALTER TABLE devices DROP COLUMN IF EXISTS update_ring;
-- @only: postgres
ALTER TABLE devices DROP COLUMN IF EXISTS reported_policy_hash;
-- @only: postgres
ALTER TABLE devices DROP COLUMN IF EXISTS agent_commit;
-- @only: postgres
ALTER TABLE devices DROP COLUMN IF EXISTS agent_version;
-- @only: postgres
ALTER TABLE audit DROP COLUMN IF EXISTS trace_id;
-- @only: postgres
ALTER TABLE task_events DROP COLUMN IF EXISTS trace_id;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS trace_id;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS dead_lettered;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS status_message;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS progress_pct;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS started_at;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS lease_expires_at;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS failure_class;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS failure_reason;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS next_attempt_at;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS max_attempts;
-- @only: postgres
ALTER TABLE tasks DROP COLUMN IF EXISTS attempt;
-- @only: sqlite
ALTER TABLE devices DROP COLUMN spool_stats_json;
-- @only: sqlite
ALTER TABLE devices DROP COLUMN poll_state_json;
-- @only: sqlite
ALTER TABLE devices DROP COLUMN update_state;
-- @only: sqlite
ALTER TABLE devices DROP COLUMN update_ring;
-- @only: sqlite
ALTER TABLE devices DROP COLUMN reported_policy_hash;
-- @only: sqlite
ALTER TABLE devices DROP COLUMN agent_commit;
-- @only: sqlite
ALTER TABLE devices DROP COLUMN agent_version;
-- @only: sqlite
ALTER TABLE audit DROP COLUMN trace_id;
-- @only: sqlite
ALTER TABLE task_events DROP COLUMN trace_id;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN trace_id;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN dead_lettered;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN status_message;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN progress_pct;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN started_at;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN lease_expires_at;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN failure_class;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN failure_reason;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN next_attempt_at;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN max_attempts;
-- @only: sqlite
ALTER TABLE tasks DROP COLUMN attempt;
