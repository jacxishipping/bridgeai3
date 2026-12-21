-- Persist execution options so paused workflows resume with their original policy.
-- @requires-table: workflows
ALTER TABLE workflows ADD COLUMN stop_on_failure BOOLEAN NOT NULL DEFAULT TRUE;
-- @requires-table: workflows
ALTER TABLE workflows ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 1;
