-- Global pruning of old login failures and expired sessions (pruneAuthTables) scans by time.
CREATE INDEX login_failures_created_idx ON login_failures (created_at);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
