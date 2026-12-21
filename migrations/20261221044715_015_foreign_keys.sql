-- Generated from control_plane_migrations/015_foreign_keys.sql; do not edit directly.
-- App migration version 015; Amplify tracks this filename and checksum.

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS handoff_id TEXT;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS parent_task_id TEXT;

CREATE INDEX IF NOT EXISTS idx_tasks_handoff_id ON tasks(handoff_id);

CREATE INDEX IF NOT EXISTS idx_tasks_parent_task ON tasks(parent_task_id);

CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices(token_hash);

CREATE UNIQUE INDEX IF NOT EXISTS idx_policies_version ON policies(version);

ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS created_at DOUBLE PRECISION NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW());

DELETE FROM task_events WHERE task_id NOT IN (SELECT id FROM tasks);

DELETE FROM telemetry WHERE device_id NOT IN (SELECT id FROM devices);

DELETE FROM approvals WHERE task_id IS NOT NULL AND task_id NOT IN (SELECT id FROM tasks);

DELETE FROM sessions WHERE username NOT IN (SELECT username FROM users);

ALTER TABLE tasks ADD CONSTRAINT chk_tasks_status CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'timed_out', 'needs_approval'));

ALTER TABLE tasks ADD CONSTRAINT chk_tasks_tier CHECK (tier IS NULL OR (tier >= 1 AND tier <= 4));

ALTER TABLE users ADD CONSTRAINT chk_users_role CHECK (role IN ('viewer', 'operator', 'admin'));

ALTER TABLE devices ADD CONSTRAINT chk_devices_status CHECK (status IN ('online', 'offline', 'revoked'));

ALTER TABLE approvals ADD CONSTRAINT chk_approvals_status CHECK (status IN ('pending', 'approved', 'denied', 'expired'));

ALTER TABLE approvals ADD CONSTRAINT fk_approvals_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE task_events ADD CONSTRAINT fk_task_events_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE;

ALTER TABLE telemetry ADD CONSTRAINT fk_telemetry_device FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE;

ALTER TABLE sessions ADD CONSTRAINT fk_sessions_user FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE;
