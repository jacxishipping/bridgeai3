-- Generated from control_plane_migrations/013_tenant_isolation.sql; do not edit directly.
-- App migration version 013; Amplify tracks this filename and checksum.

ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant TEXT NOT NULL DEFAULT 'default';

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tenant TEXT NOT NULL DEFAULT 'default';

ALTER TABLE approvals ADD COLUMN IF NOT EXISTS tenant TEXT NOT NULL DEFAULT 'default';

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS epoch INTEGER NOT NULL DEFAULT 0;
