-- Generated from control_plane_migrations/018_workflow_runtime_options.sql; do not edit directly.
-- App migration version 018; Amplify tracks this filename and checksum.

ALTER TABLE workflows ADD COLUMN stop_on_failure BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE workflows ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 1;
