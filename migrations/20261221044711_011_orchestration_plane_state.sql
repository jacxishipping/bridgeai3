-- Generated from control_plane_migrations/011_orchestration_plane_state.sql; do not edit directly.
-- App migration version 011; Amplify tracks this filename and checksum.

INSERT INTO settings (key, value) VALUES ('plane.emergency_stop', '0') ON CONFLICT DO NOTHING;
