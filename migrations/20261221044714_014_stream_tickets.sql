-- Generated from control_plane_migrations/014_stream_tickets.sql; do not edit directly.
-- App migration version 014; Amplify tracks this filename and checksum.

CREATE TABLE IF NOT EXISTS stream_tickets (
  ticket_hash TEXT PRIMARY KEY, actor TEXT NOT NULL,
  tenant TEXT NOT NULL DEFAULT 'default', device_id TEXT NOT NULL,
  session_id TEXT NOT NULL, expires_at DOUBLE PRECISION NOT NULL,
  used INTEGER NOT NULL DEFAULT 0, created_at DOUBLE PRECISION NOT NULL);

CREATE INDEX IF NOT EXISTS idx_stream_tickets_expires ON stream_tickets(expires_at);
