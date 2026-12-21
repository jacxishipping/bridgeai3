-- Generated from control_plane_migrations/016_approvals_task_index.sql; do not edit directly.
-- App migration version 016; Amplify tracks this filename and checksum.

CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);
