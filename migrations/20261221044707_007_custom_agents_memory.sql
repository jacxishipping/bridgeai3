-- Generated from control_plane_migrations/007_custom_agents_memory.sql; do not edit directly.
-- App migration version 007; Amplify tracks this filename and checksum.

ALTER TABLE custom_agents ADD COLUMN memory TEXT DEFAULT '';
