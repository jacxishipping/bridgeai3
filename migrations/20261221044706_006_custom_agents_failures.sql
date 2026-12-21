-- Generated from control_plane_migrations/006_custom_agents_failures.sql; do not edit directly.
-- App migration version 006; Amplify tracks this filename and checksum.

ALTER TABLE custom_agents ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;

ALTER TABLE custom_agents ADD COLUMN last_skip_reason TEXT DEFAULT '';
